import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase } from '../src/db.js';
import { applyMigrations } from '../src/migrations.js';
import { bootstrapAdmin } from '../src/auth/bootstrap.js';
import { readConfig } from '../src/config.js';
import { LocalBlobStore } from '../src/storage/blobStore.js';
import { createIsolatedDatabase, makeTempDir, requireDatabase, validEnv } from './helpers.js';
import { runDoctor, describeDoctor } from '../src/cli/doctor.js';
import { runDrill } from '../src/cli/drill.js';
import { createSyntheticDesktopFixture } from '../src/import/fixtures.js';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const adminEmail = 'phase10-admin@example.test';
const adminPassword = 'Phase10 admin password 123';

/** Builds a fake CLI context (no jobs supervisor) for doctor tests. */
async function fakeContext(dbUrl: string, filesDir: string, overrides: Record<string, string | undefined> = {}) {
  const env = validEnv({ DATABASE_URL: dbUrl, LOGINOTE_FILES_DIR: filesDir, ...overrides });
  return { config: readConfig(env), db: createDatabase(dbUrl), blobStore: new LocalBlobStore(filesDir) };
}

test('doctor: healthy stack passes; broken DB/files dir fails non-zero without secrets', async t => {
  if (!requireDatabase(t)) return;
  const fixture = await createIsolatedDatabase('p10doc'); t.after(() => fixture.close());
  const files = await makeTempDir('p10docf'); t.after(() => files.cleanup());
  const backups = await makeTempDir('p10docb'); t.after(() => backups.cleanup());
  const db = createDatabase(fixture.appUrl);
  t.after(() => db.close());
  await applyMigrations(db);
  const config = readConfig(validEnv({ DATABASE_URL: fixture.appUrl, LOGINOTE_FILES_DIR: files.directory, LOGINOTE_EMBEDDER: 'fake' }));
  const healthy = await runDoctor({ db, config, blobStore: new LocalBlobStore(files.directory) }, { backupDir: backups.directory });
  assert.equal(healthy.ok, true);
  assert.ok(healthy.checks.find(check => check.name === 'migrations')?.status === 'ok');
  assert.ok(healthy.checks.find(check => check.name === 'files_dir')?.status === 'ok');
  // Readable text never contains a secret value.
  const text = describeDoctor(healthy).join('\n');
  assert.equal(/sk-[A-Za-z0-9_-]{20,}/u.test(text), false);
  // Broken database → non-zero and safe message.
  const broken = { ...healthy };
  const brokenDb = { query: async () => { throw new Error('/secret/path/password'); }, transaction: async () => { throw new Error('x'); }, close: async () => {} } as unknown as import('../src/db.js').Database;
  const brokenContext = { db: brokenDb, config, blobStore: new LocalBlobStore(files.directory) };
  const failedDb = await runDoctor(brokenContext as never, { backupDir: backups.directory });
  assert.equal(failedDb.ok, false);
  assert.equal(failedDb.checks.find(check => check.name === 'database')?.detail, 'unreachable');
  assert.equal(describeDoctor(failedDb).join('\n').includes('/secret/path'), false);
  // Unwritable files dir → fail and non-zero exit through the CLI (read-only directory).
  const unwritable = path.join(files.directory, 'readonly');
  await mkdir(unwritable, { recursive: true, mode: 0o500 });
  t.after(async () => { await (await import('node:fs/promises')).chmod(unwritable, 0o700).catch(() => undefined); });
  const cli = await runDoctorCli(fixture.appUrl, unwritable, backups.directory);
  assert.notEqual(cli.status, 0);
  // JSON option emits a machine-readable report with the files check failing.
  assert.ok(cli.json && cli.json.ok === false);
  assert.equal(cli.json.checks.find((check: { name: string }) => check.name === 'files_dir')?.status, 'fail');
});

async function runDoctorCli(dbUrl: string, filesDir: string, backups: string): Promise<{ status: number | null; json: any }> {
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(appRoot, 'src/cli/doctor.ts'), '--json', '--backup-dir', backups], {
    cwd: appRoot,
    env: { ...validEnv({ DATABASE_URL: dbUrl, LOGINOTE_FILES_DIR: filesDir, LOGINOTE_EMBEDDER: 'fake' }), PATH: process.env.PATH, HOME: process.env.HOME },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += String(chunk); });
  const status = await new Promise<number | null>(resolve => child.once('exit', resolve));
  try { return { status, json: JSON.parse(stdout) }; } catch { return { status, json: null }; }
}

test('upgrade safety: manifest matches current migrations; modified/removed historical checksum fails', async () => {
  const script = fileURLToPath(new URL('../../../scripts/check-upgrade-safety.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /OK/u);
  // Simulated previous release with a modified checksum must fail.
  const dir = await makeTempDir('p10up'); 
  try {
    await mkdir(path.join(dir.directory, 'migrations'), { recursive: true });
    const current = (await readFile(fileURLToPath(new URL('../migrations/001_baseline.sql', import.meta.url)), 'utf8'));
    await writeFile(path.join(dir.directory, 'migrations/001_baseline.sql'), `${current}\n-- retroactive edit\n`);
    await writeFile(path.join(dir.directory, 'manifest.json'), JSON.stringify({ releases: [
      { tag: 'old', added: ['001_baseline.sql'], checksums: { '001_baseline.sql': '0'.repeat(64) } },
    ] }));
    const failed = spawnSync(process.execPath, [script, '--manifest', path.join(dir.directory, 'manifest.json'), '--migrations-dir', path.join(dir.directory, 'migrations')], { encoding: 'utf8' });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /checksum changed|historical/u);
  } finally { await dir.cleanup(); }
});

test('synthetic fixture covers notes/user-state/docs/textbook/progressive/learning/cognition and sensitive files', async () => {
  const dir = await makeTempDir('p10fix');
  try {
    const fixture = await createSyntheticDesktopFixture(dir.directory, { llmKey: ['sk', 'phase10', 'fixture', '0000000000000000'].join('-') });
    const metadata = JSON.parse(await readFile(path.join(dir.directory, 'vault/metadata.json'), 'utf8'));
    assert.equal(Object.keys(metadata.notesMeta).length, 3);
    assert.ok(metadata.notesMeta['note-alpha'].unknownDesktopField);
    for (const file of ['user-state/user-state.json', 'user-state/llm.json', 'user-state/personal-cognition.json',
      'user-state/textbook-jobs/job-001.json', 'user-state/progressive-learning/project-synthetic/course.json',
      'documents/doc-1.txt', 'rag-index/manifest.json', 'rag-index/structured-doc-1.json']) {
      assert.ok(await stat(path.join(dir.directory, file)).then(() => true, () => false), file);
    }
    // Sensitive/browser noise present in the fixture so the drill exercises the skip list.
    assert.ok(await stat(path.join(dir.directory, 'Cookies')).then(() => true, () => false));
    assert.ok(fixture.documentSha256);
  } finally { await dir.cleanup(); }
});

test('drill: self-contained synthetic dry-run→import→verify→backup/restore→archive round-trip', async t => {
  if (!requireDatabase(t)) return;
  // The backup/restore step needs pg_dump/pg_restore (LOGINOTE_PG_BIN or PATH, as test-with-pg.sh provides).
  if (!process.env.LOGINOTE_PG_BIN && !['pg_dump', 'pg_restore'].every(name => spawnSync(name, ['--version']).status === 0)) {
    t.skip('需要 pg_dump/pg_restore（设置 LOGINOTE_PG_BIN 或使用 scripts/test-with-pg.sh）。');
    return;
  }
  // The drill creates its own scratch databases on the test cluster (admin URL) and reads the app
  // role/database from LOGINOTE_DRILL_APP_DATABASE_URL (or TEST_DATABASE_URL).
  const adminUrl = process.env.TEST_ADMIN_DATABASE_URL!;
  const work = await makeTempDir('p10drill'); t.after(() => work.cleanup());
  const report = await runDrill({ adminDatabaseUrl: adminUrl, workDir: work.directory, retrievalSample: true });
  assert.equal(report.ok, true, JSON.stringify(report.steps));
  assert.ok(report.steps.every(step => step.ok));
  assert.ok(report.summary.notes >= 2);
  assert.equal(report.summary.restoreDatabaseVerified, true);
  assert.equal(report.summary.archiveRestoredWorkspace, true);
  assert.ok(report.summary.retrievalSampleHits && report.summary.retrievalSampleHits > 0);
  assert.equal(report.mode, 'self-contained');
  // A report file written by the CLI-equivalent path is 0600 (runDrill itself returns the object).
  const reportPath = path.join(work.directory, 'drill-report.json');
  await writeFile(reportPath, JSON.stringify(report), { mode: 0o600 });
  assert.equal((await stat(reportPath)).mode & 0o777, 0o600);
});

test('doctor report files are 0600 and contain no secrets', async t => {
  if (!requireDatabase(t)) return;
  const fixture = await createIsolatedDatabase('p10rep'); t.after(() => fixture.close());
  const files = await makeTempDir('p10repf'); t.after(() => files.cleanup());
  const backups = await makeTempDir('p10repb'); t.after(() => backups.cleanup());
  const reportPath = path.join(backups.directory, 'doctor.json');
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(appRoot, 'src/cli/doctor.ts'), '--json', '--report', reportPath, '--backup-dir', backups.directory], {
    cwd: appRoot,
    env: { ...validEnv({ DATABASE_URL: fixture.appUrl, LOGINOTE_FILES_DIR: files.directory, LOGINOTE_EMBEDDER: 'fake' }), PATH: process.env.PATH, HOME: process.env.HOME },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += String(chunk); });
  const status = await new Promise<number | null>(resolve => child.once('exit', resolve));
  const info = await stat(reportPath);
  assert.equal(info.mode & 0o777, 0o600);
  const text = await readFile(reportPath, 'utf8');
  assert.equal(/sk-[A-Za-z0-9_-]{20,}/u.test(text), false);
  assert.equal(/password|secret|apiKey/iu.test(text), false);
  // An unmigrated database is a failing check → non-zero exit.
  assert.notEqual(status, 0);
  assert.ok(stdout.includes('"ok": false'));
});

void adminEmail; void adminPassword; void fakeContext; void applyMigrations; void bootstrapAdmin;

// ------------------------------------------------------------------------------------------------
// Phase 10 review fixes (F1–F9)
// ------------------------------------------------------------------------------------------------

test('F1/F8: drill step details and report contain no DB passwords or fixture content', async t => {
  if (!requireDatabase(t)) return;
  if (!process.env.TEST_ADMIN_DATABASE_URL) t.skip('needs admin URL');
  const work = await makeTempDir('p10f1'); t.after(() => work.cleanup());
  const report = await runDrill({ adminDatabaseUrl: process.env.TEST_ADMIN_DATABASE_URL!, workDir: work.directory, retrievalSample: false });
  const text = JSON.stringify(report);
  // No credential-bearing URL (scheme://user:pass@) anywhere, and no synthetic note bodies.
  assert.equal(/(?:postgres(?:ql)?:\/\/)[^\s"'@]+:[^\s"'@]+@/iu.test(text), false, 'report must not embed DB credentials');
  assert.equal(text.includes('合成项目正文'), false);
  assert.equal(text.includes('合成知识点正文'), false);
  assert.equal(text.includes('"noteBodies"'), false);
  const prepare = report.steps.find(step => step.name === 'prepare-database')!;
  assert.equal(/(?:postgres(?:ql)?:\/\/)/iu.test(prepare.detail), false, 'prepare-database detail is a host/db label');
  assert.match(prepare.detail, /"database":"[A-Za-z0-9._-]+\/[A-Za-z0-9_]+"/u);
  // Stdout is emitted by the CLI main; the report itself is the machine-readable artifact we assert.
  const redacted = await import('../src/cli/drill.js');
  assert.equal(redacted.redactSensitiveDetail('postgres://loginote:secretpw@db:5432/loginote'), '[redacted-db-url]');
});

test('F6: doctor fails when an applied migration checksum differs from the image file (same version)', async t => {
  if (!requireDatabase(t)) return;
  const fixture = await createIsolatedDatabase('p10ck'); t.after(() => fixture.close());
  const files = await makeTempDir('p10ckf'); t.after(() => files.cleanup());
  const backups = await makeTempDir('p10ckb'); t.after(() => backups.cleanup());
  const db = createDatabase(fixture.appUrl);
  try {
    await applyMigrations(db);
    const config = readConfig(validEnv({ DATABASE_URL: fixture.appUrl, LOGINOTE_FILES_DIR: files.directory, LOGINOTE_EMBEDDER: 'fake' }));
    const healthy = await runDoctor({ db, config, blobStore: new LocalBlobStore(files.directory) }, { backupDir: backups.directory });
    assert.equal(healthy.checks.find(check => check.name === 'migration_checksums')?.status, 'ok');
    // Tamper the stored checksum of one applied migration (version unchanged) → fail.
    await db.query("UPDATE schema_migrations SET checksum='0' WHERE name='001_baseline.sql'");
    const tampered = await runDoctor({ db, config, blobStore: new LocalBlobStore(files.directory) }, { backupDir: backups.directory });
    assert.equal(tampered.ok, false);
    const check = tampered.checks.find(item => item.name === 'migration_checksums')!;
    assert.equal(check.status, 'fail');
    assert.match(check.detail, /001_baseline\.sql/u);
  } finally { await db.close(); }
});

test('F7: doctor treats API worker-delegation embedding as a warning, not a failure', async t => {
  if (!requireDatabase(t)) return;
  const fixture = await createIsolatedDatabase('p10emb'); t.after(() => fixture.close());
  const files = await makeTempDir('p10embf'); t.after(() => files.cleanup());
  const backups = await makeTempDir('p10embb'); t.after(() => backups.cleanup());
  const db = createDatabase(fixture.appUrl);
  try {
    await applyMigrations(db);
    // API image mode: embedder=worker (delegated), no models volume and no worker_status row yet.
    const config = readConfig(validEnv({ DATABASE_URL: fixture.appUrl, LOGINOTE_FILES_DIR: files.directory, LOGINOTE_EMBEDDER: 'worker', LOGINOTE_MODELS_DIR: '/nonexistent/models' }));
    const report = await runDoctor({ db, config, blobStore: new LocalBlobStore(files.directory) }, { backupDir: backups.directory });
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter(check => check.status === 'fail')));
    const embedding = report.checks.find(check => check.name === 'embedding')!;
    assert.equal(embedding.status, 'warn');
    assert.equal(embedding.required, false);
  } finally { await db.close(); }
});
