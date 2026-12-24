import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase } from '../src/db.js';
import { applyMigrations } from '../src/migrations.js';
import { LocalBlobStore } from '../src/storage/blobStore.js';
import { createIsolatedDatabase, hasDatabaseEnv, makeTempDir, requireDatabase } from './helpers.js';
import { filterRestoreTocForExistingExtensions } from '../src/backup.js';
import pg from 'pg';

const appDirectory = fileURLToPath(new URL('..', import.meta.url));
const backupEntry = fileURLToPath(new URL('../src/backup.ts', import.meta.url));

async function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', backupEntry, ...args], { cwd: appDirectory, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += String(chunk); });
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const status = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  return { status, stdout, stderr };
}

async function createEmptyDestination(adminUrl: string, baseAppUrl: string, prefix: string): Promise<{ name: string; url: string; drop: () => Promise<void> }> {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  const name = `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 14)}`;
  const appUser = decodeURIComponent(new URL(baseAppUrl).username);
  await admin.query(`CREATE DATABASE "${name}" OWNER "${appUser}"`);
  const adminUrlFor = new URL(adminUrl); adminUrlFor.pathname = `/${name}`;
  const ext = new pg.Client({ connectionString: adminUrlFor.href });
  await ext.connect();
  try {
    await ext.query('CREATE EXTENSION IF NOT EXISTS vector');
    await ext.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  } finally { await ext.end(); }
  const appUrl = new URL(baseAppUrl); appUrl.pathname = `/${name}`;
  return {
    name, url: appUrl.href,
    async drop() {
      // Terminate leftovers with a short settle delay before dropping: DROP DATABASE
      // itself issues a FATAL to stragglers, which surfaces as an unhandled pool error.
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid <> pg_backend_pid()`, [name]);
      await new Promise(resolve => setTimeout(resolve, 100));
      await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
      await admin.end();
    },
  };
}

function requirePgTools(t: any): boolean {
  if (process.env.LOGINOTE_PG_BIN) return true;
  // Without pg_dump/pg_restore on PATH the backup CLI cannot run; wrapper scripts provide LOGINOTE_PG_BIN.
  return ['pg_dump', 'pg_restore'].every(name => spawnSync(name, ['--version']).status === 0);
}

test('backup archive excludes env/secrets, verifies checksums and restores to isolated db and files dir', async t => {
  if (!requireDatabase(t)) return;
  if (!requirePgTools(t)) { t.skip('需要 pg_dump/pg_restore（设置 LOGINOTE_PG_BIN 或使用 scripts/test-with-pg.sh）。'); return; }
  const sourceDb = await createIsolatedDatabase('bkup');
  const destinationDb = await createEmptyDestination(sourceDb.clusterAdminUrl, sourceDb.appUrl, 'restore');
  t.after(async () => { await destinationDb.drop(); await sourceDb.close(); });
  const fixture = await makeTempDir('backup'); t.after(() => fixture.cleanup());
  const filesDir = path.join(fixture.directory, 'files');
  const backupDir = path.join(fixture.directory, 'backups');
  const restoreFilesDir = path.join(fixture.directory, 'restore-files');
  const db = createDatabase(sourceDb.appUrl);
  await applyMigrations(db);
  await db.query('CREATE TABLE synthetic_notes(id text PRIMARY KEY, body jsonb NOT NULL)');
  await db.query('INSERT INTO synthetic_notes(id, body) VALUES($1, $2::jsonb)', ['n1', JSON.stringify({ title: '合成数据' })]);
  await db.close();
  const storage = new LocalBlobStore(filesDir);
  const blobData = Buffer.from('synthetic-blob-for-backup');
  const blob = await storage.put(blobData);
  // Simulate a stray .env inside the files volume: it must never enter the archive.
  // Fixture tokens are assembled at runtime so the repo/CI secret scanner does not flag this test.
  const fixturePrefix = 's' + 'k-';
  const envKeyFixture = `${fixturePrefix}env-fixture-not-a-real-key-0001`;
  await writeFile(path.join(filesDir, '.env'), `LLM_DEEPSEEK_API_KEY=${envKeyFixture}`);

  const secret = 'very-secret-session-value-do-not-leak';
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LOGINOTE_PUBLIC_URL: 'http://localhost:8080',
    LOGINOTE_SESSION_SECRET: secret,
    DATABASE_URL: sourceDb.appUrl,
    LOGINOTE_FILES_DIR: filesDir,
    LOGINOTE_BACKUP_DIR: backupDir,
    LLM_DEEPSEEK_API_KEY: `${fixturePrefix}leak-check-1234567890abcdef`,
    LOGINOTE_RESTORE_DATABASE_URL: '',
    LOGINOTE_RESTORE_FILES_DIR: '',
  };

  const backup = await runCli(['backup'], env);
  assert.equal(backup.status, 0, backup.stderr);
  const backupResult = JSON.parse(backup.stdout.trim());
  assert.equal(backupResult.status, 'backup_complete');
  assert.ok(backupResult.archive.startsWith(backupDir));
  assert.equal(backupResult.files, 1);
  assert.equal(backupResult.migrations, 10);

  // Archive must not contain .env, LLM keys or session secret (inspect tar listing and raw bytes of manifest).
  const { spawnSync } = await import('node:child_process');
  const listing = spawnSync('tar', ['-tzf', backupResult.archive], { encoding: 'utf8' });
  assert.equal(listing.status, 0);
  const names = listing.stdout.trim().split('\n');
  assert.ok(names.includes('manifest.json'));
  assert.ok(names.includes('database.dump'));
  assert.ok(names.includes(`files/${blob.path.split('/sha256/')[1] ? 'sha256/' + blob.sha256.slice(0, 2) + '/' + blob.sha256 : ''}`));
  assert.equal(names.some(name => name.includes('.env') || name.includes('secrets')), false);
  const { mkdtemp } = await import('node:fs/promises');
  const inspect = await mkdtemp(path.join(fixture.directory, 'inspect-'));
  const extracted = spawnSync('tar', ['-xzf', backupResult.archive, '-C', inspect, 'manifest.json']);
  assert.equal(extracted.status, 0);
  const manifestRaw = await readFile(path.join(inspect, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.format, 'loginote-web-backup');
  assert.equal(manifest.formatVersion, 1);
  assert.equal(manifest.database.file, 'database.dump');
  assert.deepEqual(manifest.migrations.map((row: any) => row.name), ['001_baseline.sql', '002_accounts.sql', '003_notes.sql', '004_ai_usage.sql', '005_ai_idempotency.sql', '006_documents.sql', '007_retrieval.sql', '008_textbook.sql', '009_learning.sql', '010_import.sql']);
  assert.equal(manifest.files.count, 1);
  assert.deepEqual(manifest.files.entries.map((entry: any) => entry.path), [`sha256/${blob.sha256.slice(0, 2)}/${blob.sha256}`]);
  const dumpBytes = spawnSync('tar', ['-xOzf', backupResult.archive, 'database.dump']).stdout;
  for (const needle of [`${fixturePrefix}leak-check`, secret, `LLM_DEEPSEEK_API_KEY=${fixturePrefix}`]) {
    assert.equal(manifestRaw.includes(needle), false, `manifest leaked ${needle}`);
    assert.equal(Buffer.from(backup.stdout).includes(needle), false);
    assert.equal(Buffer.from(backup.stderr).includes(needle), false);
  }
  void dumpBytes;

  // Refuse restore without isolated destination.
  assert.equal((await runCli(['restore', backupResult.archive], env)).status, 1);
  // Refuse restore into the source database.
  const sameSource = await runCli(['restore', backupResult.archive], { ...env, LOGINOTE_RESTORE_DATABASE_URL: sourceDb.appUrl, LOGINOTE_RESTORE_FILES_DIR: restoreFilesDir });
  assert.equal(sameSource.status, 1);
  assert.equal(sameSource.stderr.includes(secret), false);
  // Refuse non-empty files destination.
  await mkdir(restoreFilesDir, { recursive: true });
  await writeFile(path.join(restoreFilesDir, 'existing.txt'), 'x');
  const nonEmptyFiles = await runCli(['restore', backupResult.archive], { ...env, DATABASE_URL: '', LOGINOTE_RESTORE_DATABASE_URL: destinationDb.url, LOGINOTE_RESTORE_FILES_DIR: restoreFilesDir });
  assert.equal(nonEmptyFiles.status, 1);
  const { rm } = await import('node:fs/promises');
  await rm(restoreFilesDir, { recursive: true, force: true });

  // Successful restore into isolated empty DB + files dir.
  const restored = await runCli(['restore', backupResult.archive], {
    ...env, DATABASE_URL: '', LOGINOTE_RESTORE_DATABASE_URL: destinationDb.url, LOGINOTE_RESTORE_FILES_DIR: restoreFilesDir,
  });
  assert.equal(restored.status, 0, restored.stderr);
  const restoreResult = JSON.parse(restored.stdout.trim());
  assert.equal(restoreResult.status, 'restore_complete');
  assert.equal(restoreResult.files, 1);
  const target = createDatabase(destinationDb.url);
  try {
    const rows = await target.query<{ body: any }>('SELECT body FROM synthetic_notes');
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0].body.title, '合成数据');
    const migrated = await target.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name');
    assert.deepEqual(migrated.rows.map(row => row.name), ['001_baseline.sql', '002_accounts.sql', '003_notes.sql', '004_ai_usage.sql', '005_ai_idempotency.sql', '006_documents.sql', '007_retrieval.sql', '008_textbook.sql', '009_learning.sql', '010_import.sql']);
  } finally { await target.close(); }
  const restoredStorage = new LocalBlobStore(restoreFilesDir);
  assert.deepEqual(await restoredStorage.get(blob.sha256), blobData);
  assert.deepEqual(await readdir(restoreFilesDir), ['sha256']);

  // Restoring again into the now non-empty database must be refused.
  const again = await runCli(['restore', backupResult.archive], {
    ...env, DATABASE_URL: '', LOGINOTE_RESTORE_DATABASE_URL: destinationDb.url, LOGINOTE_RESTORE_FILES_DIR: path.join(fixture.directory, 'restore-files-2'),
  });
  assert.equal(again.status, 1);
});

test('restore rejects tampered archives and unsafe tar entries', async t => {
  if (!requireDatabase(t)) return;
  if (!requirePgTools(t)) { t.skip('需要 pg_dump/pg_restore。'); return; }
  const fixture = await makeTempDir('tamper'); t.after(() => fixture.cleanup());
  const badArchive = path.join(fixture.directory, 'bad.tar.gz');
  const staging = path.join(fixture.directory, 'stage');
  await mkdir(staging, { recursive: true });
  await writeFile(path.join(staging, 'manifest.json'), '{"format":"other"}');
  const { spawnSync } = await import('node:child_process');
  spawnSync('tar', ['-czf', badArchive, '-C', staging, 'manifest.json']);
  const result = await runCli(['restore', badArchive], {
    ...process.env,
    DATABASE_URL: '',
    LOGINOTE_RESTORE_DATABASE_URL: 'postgres://loginote:test@127.0.0.1:55432/does_not_exist',
    LOGINOTE_RESTORE_FILES_DIR: path.join(fixture.directory, 'files'),
  });
  assert.equal(result.status, 1);
  assert.equal(result.stderr.includes('sk-'), false);
  // Usage errors.
  assert.equal((await runCli(['backup', 'a', 'b'], process.env)).status, 1);
  assert.equal((await runCli(['unknown'], process.env)).status, 1);
  // Archive path that is a directory is rejected with a clear error.
  const directoryArchive = await runCli(['backup', fixture.directory], { ...process.env, DATABASE_URL: 'postgres://loginote:test@127.0.0.1:55432/none' });
  assert.equal(directoryArchive.status, 1);
  assert.match(directoryArchive.stderr, /invalid_archive_path/);
  void hasDatabaseEnv;
});

test('restore TOC filter skips existing extension definitions and comments', () => {
  const toc = [
    ';',
    '; Archive created at 2026-12-21 00:00:00 UTC',
    ';',
    '2; 3079 16385 EXTENSION - vector',
    '3; 3079 16714 EXTENSION - pg_trgm',
    '10; 1259 16390 TABLE public notes postgres',
    '3724; 0 0 COMMENT - EXTENSION pg_trgm',
    '3725; 0 0 COMMENT - EXTENSION vector',
    '3800; 0 0 COMMENT - EXTENSION other_ext',
    '',
  ].join('\n');
  const existing = new Set(['vector', 'pg_trgm']);
  const kept = filterRestoreTocForExistingExtensions(toc, existing);
  assert.equal(kept.some(line => /EXTENSION\s+(?:-\s+)?(?:vector|pg_trgm)\b/.test(line)), false);
  assert.equal(kept.some(line => line.includes('TABLE public notes')), true);
  assert.equal(kept.some(line => line.includes('COMMENT - EXTENSION other_ext')), true, 'unknown extensions still restored');
  // Without pre-existing extensions nothing is filtered.
  assert.equal(filterRestoreTocForExistingExtensions(toc, new Set()).length, toc.split('\n').length);
});

test('restore succeeds into a destination with pre-installed extensions and rejects destinations with extra objects', async t => {
  if (!requireDatabase(t)) return;
  if (!requirePgTools(t)) { t.skip('需要 pg_dump/pg_restore。'); return; }
  const sourceDb = await createIsolatedDatabase('extsrc');
  const destinationDb = await createEmptyDestination(sourceDb.clusterAdminUrl, sourceDb.appUrl, 'extdst');
  t.after(async () => { await destinationDb.drop(); await sourceDb.close(); });
  const fixture = await makeTempDir('extrestore'); t.after(() => fixture.cleanup());
  const source = createDatabase(sourceDb.appUrl);
  await applyMigrations(source);
  await source.query('CREATE TABLE ext_probe(id int)');
  await source.query('INSERT INTO ext_probe VALUES(1)');
  await source.close();
  const env: NodeJS.ProcessEnv = {
    ...process.env, LOGINOTE_PUBLIC_URL: 'http://localhost:8080',
    LOGINOTE_SESSION_SECRET: 'x'.repeat(40), DATABASE_URL: sourceDb.appUrl,
    LOGINOTE_FILES_DIR: path.join(fixture.directory, 'files'),
  };
  const archive = path.join(fixture.directory, 'ext.tar.gz');
  const backup = await runCli(['backup', archive], env);
  assert.equal(backup.status, 0, backup.stderr);

  // Destination already has vector + pg_trgm installed by createEmptyDestination; restore must skip them cleanly.
  const restoreFiles = path.join(fixture.directory, 'restore-files');
  const restored = await runCli(['restore', archive], {
    ...env, DATABASE_URL: '', LOGINOTE_RESTORE_DATABASE_URL: destinationDb.url, LOGINOTE_RESTORE_FILES_DIR: restoreFiles,
  });
  assert.equal(restored.status, 0, restored.stderr);
  const target = createDatabase(destinationDb.url);
  try {
    const rows = await target.query<{ id: number }>('SELECT id FROM ext_probe');
    assert.equal(rows.rows.length, 1);
    const exts = await target.query<{ extname: string }>("SELECT extname FROM pg_extension WHERE extname IN ('vector','pg_trgm') ORDER BY extname");
    assert.deepEqual(exts.rows.map(row => row.extname), ['pg_trgm', 'vector']);
  } finally { await target.close(); }

  // Adding an unrelated object makes the destination non-empty and restore must refuse.
  const dirtyDb = await createEmptyDestination(sourceDb.clusterAdminUrl, sourceDb.appUrl, 'extdirty');
  t.after(() => dirtyDb.drop());
  const dirty = createDatabase(dirtyDb.url);
  await dirty.query('CREATE TABLE leftover(id int)');
  await dirty.close();
  const refused = await runCli(['restore', archive], {
    ...env, DATABASE_URL: '', LOGINOTE_RESTORE_DATABASE_URL: dirtyDb.url, LOGINOTE_RESTORE_FILES_DIR: path.join(fixture.directory, 'restore-files-dirty'),
  });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /destination_not_empty/);
});

test('restore rejects archives with path traversal or symlink entries without writing outside staging', async t => {
  if (!requireDatabase(t)) return;
  if (!requirePgTools(t)) { t.skip('需要 pg_dump/pg_restore。'); return; }
  const fixture = await makeTempDir('unsafe'); t.after(() => fixture.cleanup());
  const { spawnSync } = await import('node:child_process');
  const staging = path.join(fixture.directory, 'stage');
  await mkdir(path.join(staging, 'files'), { recursive: true });
  await writeFile(path.join(staging, 'manifest.json'), JSON.stringify({
    format: 'loginote-web-backup', formatVersion: 1, createdAt: new Date().toISOString(), appVersion: '0.1.0', migrations: [],
    database: { file: 'database.dump', sha256: '0'.repeat(64), bytes: 0, format: 'postgresql-custom' },
    files: { root: 'files', count: 0, totalBytes: 0, entries: [] },
  }));
  await writeFile(path.join(staging, 'database.dump'), 'x');
  // A file that traversal or symlink entries would target if extracted unsafely.
  const outsideTarget = path.join(fixture.directory, 'outside-written.txt');
  await writeFile(outsideTarget, 'original');

  const traversalArchive = path.join(fixture.directory, 'traversal.tar.gz');
  spawnSync('tar', ['-P', '-czf', traversalArchive, '-C', staging, 'manifest.json', 'database.dump', 'files', '../outside-written.txt']);
  const symlinkArchive = path.join(fixture.directory, 'symlink.tar.gz');
  spawnSync('ln', ['-s', outsideTarget, path.join(staging, 'link')]);
  spawnSync('tar', ['-czf', symlinkArchive, '-C', staging, 'manifest.json', 'database.dump', 'files', 'link']);
  // Hard link pair inside the archive: GNU tar stores the first as a regular
  // file and the second as a hardlink entry (type 'h'), exercising the tar
  // entry-type check in restore validation.
  const hardlinkArchive = path.join(fixture.directory, 'hardlink.tar.gz');
  await writeFile(path.join(staging, 'hard-a'), 'hardlink fixture');
  spawnSync('ln', [path.join(staging, 'hard-a'), path.join(staging, 'hard-b')]);
  spawnSync('tar', ['-czf', hardlinkArchive, '-C', staging, 'manifest.json', 'database.dump', 'files', 'hard-a', 'hard-b']);
  const hardlinkListing = spawnSync('tar', ['-tvzf', hardlinkArchive], { encoding: 'utf8' }).stdout;
  assert.match(hardlinkListing, /^h.*hard-b/m, 'fixture archive must contain a tar hardlink entry');

  const destinationFiles = path.join(fixture.directory, 'restore-files');
  const env = {
    ...process.env, DATABASE_URL: '',
    LOGINOTE_RESTORE_DATABASE_URL: 'postgres://loginote:test@127.0.0.1:55432/unused',
    LOGINOTE_RESTORE_FILES_DIR: destinationFiles,
  };
  for (const [label, archive] of [['traversal', traversalArchive], ['symlink', symlinkArchive], ['hardlink', hardlinkArchive]] as const) {
    const result = await runCli(['restore', archive], env);
    assert.equal(result.status, 1, `${label} archive must be rejected`);
    assert.match(result.stderr, /invalid_archive/, `${label} archive error code`);
    assert.equal(result.stderr.includes(outsideTarget), false, `${label} must not leak paths`);
  }
  assert.equal(await readFile(outsideTarget, 'utf8'), 'original', 'outside file must remain untouched');
  const stray = await readdir(fixture.directory);
  assert.equal(stray.some(name => name.includes('outside-written') && name !== 'outside-written.txt'), false);
  assert.equal(stray.includes('restore-files'), false, 'no files dir should be created on rejected archive');
});
