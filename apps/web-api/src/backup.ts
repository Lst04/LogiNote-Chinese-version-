import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase } from './db.js';
import { ApiError, requireValue } from './errors.js';
import { appliedMigrations, readMigrationFiles } from './migrations.js';
import { assertEmptyDestinationDatabase, pgConnection } from './pgConnection.js';
import { validateDatabaseUrl } from './config.js';

export const BACKUP_FORMAT = 'loginote-web-backup';
export const BACKUP_FORMAT_VERSION = 1;
const BLOB_RELATIVE_PATTERN = /^sha256\/[0-9a-f]{2}\/[0-9a-f]{64}$/;

interface FileEntry { path: string; sha256: string; size: number }
interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  formatVersion: number;
  createdAt: string;
  appVersion: string;
  migrations: Array<{ name: string; checksum: string }>;
  database: { file: string; sha256: string; bytes: number; format: 'postgresql-custom' };
  files: { root: string; count: number; totalBytes: number; entries: FileEntry[] };
}

function pgExecutable(name: string): string {
  const configured = process.env.LOGINOTE_PG_BIN;
  if (!configured) return name;
  return path.join(configured, `${name}${process.platform === 'win32' ? '.exe' : ''}`);
}

/** Minimal libpq environment for child tools: never inherits application secrets or LLM keys. */
function pgEnvironment(connection: ReturnType<typeof pgConnection>): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR']) if (process.env[key]) environment[key] = process.env[key];
  return {
    ...environment,
    PGHOST: connection.host, PGPORT: connection.port, PGDATABASE: connection.database,
    PGUSER: connection.user, PGPASSWORD: connection.password,
    PGOPTIONS: connection.options, PGSSLMODE: connection.sslmode, PGCONNECT_TIMEOUT: '10',
  };
}

function run(command: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string; capture?: boolean } = {}): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    const debug = process.env.LOGINOTE_BACKUP_DEBUG === '1';
    const child = spawn(command, args, {
      env: options.env, cwd: options.cwd, windowsHide: true,
      stdio: ['ignore', options.capture ? 'pipe' : 'ignore', debug ? 'inherit' : 'ignore'],
    });
    let stdout = '';
    if (options.capture && child.stdout) child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.once('error', () => reject(new ApiError(500, 'tool_unavailable', '所需系统工具不可用。')));
    // stderr may include connection strings or SQL; never forward it to logs unless debugging locally.
    if (!debug) child.stderr?.resume();
    // Wait for 'close' so captured stdout is fully drained before parsing.
    child.once('close', code => code === 0 ? resolve({ stdout }) : reject(new ApiError(500, 'tool_failed', 'PostgreSQL/归档工具执行失败。')));
  });
}

async function fileSha256(file: string): Promise<string> {
  const data = await readFile(file);
  return createHash('sha256').update(data).digest('hex');
}

async function listBlobFiles(root: string): Promise<FileEntry[]> {
  const entries: FileEntry[] = [];
  const base = path.join(root, 'sha256');
  let shards: string[] = [];
  try { shards = await readdir(base); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return entries;
    throw error;
  }
  for (const shard of shards.sort()) {
    if (!/^[0-9a-f]{2}$/.test(shard)) continue;
    const shardDir = path.join(base, shard);
    for (const name of (await readdir(shardDir)).sort()) {
      const relative = `sha256/${shard}/${name}`;
      if (!BLOB_RELATIVE_PATTERN.test(relative)) continue;
      const full = path.join(shardDir, name);
      const info = await lstat(full);
      if (!info.isFile() || info.isSymbolicLink()) continue;
      entries.push({ path: relative, sha256: await fileSha256(full), size: info.size });
    }
  }
  return entries;
}

async function createBackup(archiveArg: string | undefined, env: NodeJS.ProcessEnv): Promise<void> {
  const rawDatabase = env.DATABASE_URL;
  const database = pgConnection(validateDatabaseUrl(rawDatabase, 'DATABASE_URL').href);
  const filesDir = path.resolve(env.LOGINOTE_FILES_DIR || '.data/files');
  const backupDirectory = path.resolve(env.LOGINOTE_BACKUP_DIR || './backups');
  let archive: string;
  if (archiveArg) {
    const resolved = path.resolve(archiveArg);
    const parent = path.dirname(resolved);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    archive = resolved;
  } else {
    await mkdir(backupDirectory, { recursive: true, mode: 0o700 });
    archive = path.join(backupDirectory, `loginote-backup-${new Date().toISOString().replaceAll(':', '-')}.tar.gz`);
  }
  try {
    const existing = await stat(archive);
    if (existing.isDirectory()) throw new ApiError(400, 'invalid_archive_path', '备份归档路径是一个目录，请指定完整文件名。');
    if (existing.isFile()) throw new ApiError(409, 'archive_exists', '备份归档已存在，请指定新的文件名。');
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const staging = await mkdtemp(path.join(os.tmpdir(), 'loginote-backup-'));
  try {
    const dumpFile = path.join(staging, 'database.dump');
    await run(pgExecutable('pg_dump'), ['--format=custom', '--no-owner', '--no-privileges', `--file=${dumpFile}`], { env: pgEnvironment(database) });
    const db = createDatabase(database.url.href);
    let migrations: BackupManifest['migrations'];
    try {
      migrations = (await appliedMigrations(db)).map(({ name, checksum }) => ({ name, checksum }));
    } finally { await db.close(); }
    const entries = await listBlobFiles(filesDir);
    const filesRoot = path.join(staging, 'files');
    for (const entry of entries) {
      const target = path.join(filesRoot, entry.path);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await cp(path.join(filesDir, entry.path), target);
    }
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      createdAt: new Date().toISOString(),
      appVersion: env.LOGINOTE_APP_VERSION || '0.1.0',
      migrations,
      database: { file: 'database.dump', sha256: await fileSha256(dumpFile), bytes: (await stat(dumpFile)).size, format: 'postgresql-custom' },
      files: {
        root: 'files', count: entries.length,
        totalBytes: entries.reduce((sum, entry) => sum + entry.size, 0), entries,
      },
    };
    await mkdir(filesRoot, { recursive: true, mode: 0o700 });
    await writeFile(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    await run('tar', ['-czf', archive, '-C', staging, 'manifest.json', 'database.dump', 'files'], { env: { PATH: env.PATH || process.env.PATH || '' } });
    const archiveInfo = await stat(archive);
    process.stdout.write(`${JSON.stringify({
      status: 'backup_complete', archive, bytes: archiveInfo.size, sha256: await fileSha256(archive),
      migrations: migrations.length, files: entries.length, formatVersion: BACKUP_FORMAT_VERSION,
    })}\n`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function validateArchiveEntries(listing: string): void {
  const entries = listing.split('\n').map(line => line.trim()).filter(Boolean);
  requireValue(entries.length > 0, 400, 'invalid_archive', '备份归档为空。');
  for (const raw of entries) {
    const entry = raw.replace(/^\.\//, '').replace(/\/+$/, '');
    requireValue(entry.length > 0, 400, 'invalid_archive', '备份归档包含非法路径。');
    const segments = entry.split('/');
    requireValue(!entry.startsWith('/') && !entry.includes('\\') && segments.every(segment => segment !== '..' && segment !== ''), 400, 'invalid_archive', '备份归档包含非法路径。');
  }
}

async function walkFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  async function visit(directory: string): Promise<void> {
    for (const name of await readdir(directory)) {
      const full = path.join(directory, name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) throw new ApiError(400, 'invalid_archive', '备份归档包含符号链接。');
      if (info.isDirectory()) await visit(full);
      else if (info.isFile()) files.push(path.relative(root, full).split(path.sep).join('/'));
      else throw new ApiError(400, 'invalid_archive', '备份归档包含不支持的文件类型。');
    }
  }
  await visit(root);
  return files.sort();
}

function parseManifest(raw: string): BackupManifest {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new ApiError(400, 'invalid_archive', '备份清单不是有效的 JSON。'); }
  const manifest = value as BackupManifest;
  requireValue(manifest && typeof manifest === 'object' && manifest.format === BACKUP_FORMAT, 400, 'invalid_archive', '备份归档格式不受支持。');
  requireValue(manifest.formatVersion === BACKUP_FORMAT_VERSION, 400, 'invalid_archive', '备份归档版本不受支持。');
  requireValue(manifest.database?.file === 'database.dump' && typeof manifest.database.sha256 === 'string' && manifest.database.format === 'postgresql-custom', 400, 'invalid_archive', '备份归档缺少数据库转储信息。');
  requireValue(manifest.files?.root === 'files' && Array.isArray(manifest.files.entries), 400, 'invalid_archive', '备份归档缺少文件清单。');
  requireValue(Array.isArray(manifest.migrations), 400, 'invalid_archive', '备份归档缺少迁移清单。');
  for (const entry of manifest.files.entries) {
    requireValue(typeof entry?.path === 'string' && BLOB_RELATIVE_PATTERN.test(entry.path) && typeof entry.sha256 === 'string' && Number.isSafeInteger(entry.size), 400, 'invalid_archive', '备份文件清单无效。');
  }
  return manifest;
}

/**
 * Drops CREATE EXTENSION / COMMENT ON EXTENSION TOC entries for extensions that
 * already exist in the destination database (installed by deploy/db/init), so a
 * non-superuser application role can restore without owning the extension.
 * pg_restore --list lines look like:
 *   "3; 3079 16714 EXTENSION - pg_trgm" and "3724; 0 0 COMMENT - EXTENSION pg_trgm".
 */
export function filterRestoreTocForExistingExtensions(toc: string, existingExtensions: ReadonlySet<string>): string[] {
  const kept: string[] = [];
  for (const line of toc.split('\n')) {
    const match = line.match(/^\d+;\s+\d+\s+\d+\s+(?:COMMENT -\s+)?EXTENSION\s+(?:-\s+)?(\S+)/);
    if (match && existingExtensions.has(match[1])) continue;
    kept.push(line);
  }
  return kept;
}

async function restoreBackup(archiveArg: string | undefined, env: NodeJS.ProcessEnv): Promise<void> {
  requireValue(!!archiveArg, 400, 'usage', '用法：restore <archive.tar.gz>');
  const archive = path.resolve(archiveArg!);
  const rawDestination = env.LOGINOTE_RESTORE_DATABASE_URL;
  requireValue(!!rawDestination, 400, 'configuration', '请设置独立空库的 LOGINOTE_RESTORE_DATABASE_URL。');
  const destination = pgConnection(rawDestination!);
  const rawFilesDestination = env.LOGINOTE_RESTORE_FILES_DIR;
  requireValue(!!rawFilesDestination, 400, 'configuration', '请设置独立空目录的 LOGINOTE_RESTORE_FILES_DIR。');
  const filesDestination = path.resolve(rawFilesDestination!);
  if (env.DATABASE_URL) {
    const source = pgConnection(validateDatabaseUrl(env.DATABASE_URL, 'DATABASE_URL').href);
    requireValue(source.identity !== destination.identity, 400, 'unsafe_destination', '恢复目标不能是当前运行数据库。');
  }
  const archiveInfo = await stat(archive).catch(() => { throw new ApiError(400, 'invalid_archive', '备份归档不存在。'); });
  requireValue(archiveInfo.isFile(), 400, 'invalid_archive', '备份归档不存在。');
  const destinationInfo = await lstat(filesDestination).catch(() => undefined);
  if (destinationInfo) {
    requireValue(destinationInfo.isDirectory() && !destinationInfo.isSymbolicLink(), 400, 'unsafe_destination', '恢复文件目录必须为空目录。');
    requireValue((await readdir(filesDestination)).length === 0, 409, 'destination_not_empty', '恢复文件目录必须为空目录。');
  }
  const staging = await mkdtemp(path.join(os.tmpdir(), 'loginote-restore-'));
  const restoreList = path.join(staging, 'restore.list');
  try {
    const listing = await run('tar', ['-tzf', archive], { capture: true });
    validateArchiveEntries(listing.stdout);
    const verbose = await run('tar', ['-tvzf', archive], { capture: true });
    for (const line of verbose.stdout.split('\n').filter(Boolean)) {
      requireValue(/^[-d]/.test(line), 400, 'invalid_archive', '备份归档包含不支持的文件类型。');
    }
    const extracted = path.join(staging, 'extracted');
    await mkdir(extracted, { recursive: true, mode: 0o700 });
    await run('tar', ['-xzf', archive, '-C', extracted, '--no-same-owner', '--no-same-permissions']);
    const manifest = parseManifest(await readFile(path.join(extracted, 'manifest.json'), 'utf8'));
    const dumpPath = path.join(extracted, 'database.dump');
    requireValue(await fileSha256(dumpPath) === manifest.database.sha256, 400, 'invalid_archive', '备份归档数据库转储校验失败。');

    // Version compatibility: every archived migration must exist with the same checksum.
    const available = new Map((await readMigrationFiles()).map(file => [file.name, file.checksum]));
    for (const migration of manifest.migrations) {
      requireValue(available.get(migration.name) === migration.checksum, 409, 'incompatible_archive', '备份归档的迁移版本与当前程序不兼容。');
    }

    // Files: verify listed checksums, reject unexpected files, then validate blob names.
    const filesRoot = path.join(extracted, 'files');
    const actualFiles = await walkFiles(filesRoot);
    const listed = new Map(manifest.files.entries.map(entry => [`${entry.path}`, entry]));
    for (const file of actualFiles) {
      requireValue(listed.has(file), 400, 'invalid_archive', '备份归档包含未列入清单的文件。');
    }
    for (const entry of manifest.files.entries) {
      const full = path.join(filesRoot, entry.path);
      const info = await lstat(full).catch(() => undefined);
      requireValue(!!info && info.isFile() && !info.isSymbolicLink() && info.size === entry.size, 400, 'invalid_archive', '备份归档文件与清单不一致。');
      const digest = await fileSha256(full);
      requireValue(digest === entry.sha256 && path.basename(entry.path) === digest, 400, 'invalid_archive', '备份归档文件校验失败。');
    }

    const db = createDatabase(destination.url.href);
    try {
      await assertEmptyDestinationDatabase(db);
    } finally { await db.close(); }

    // Skip CREATE EXTENSION entries that already exist in the destination so the
    // non-superuser application role can restore into a superuser-initialized DB.
    const toc = await run(pgExecutable('pg_restore'), ['--list', dumpPath], { env: pgEnvironment(destination), capture: true });
    const existingExtensions = new Set<string>();
    const destDb = createDatabase(destination.url.href);
    try {
      const rows = await destDb.query<{ extname: string }>('SELECT extname FROM pg_extension');
      for (const row of rows.rows) existingExtensions.add(row.extname);
    } finally { await destDb.close(); }
    const keptLines = filterRestoreTocForExistingExtensions(toc.stdout, existingExtensions);
    await writeFile(restoreList, `${keptLines.join('\n')}\n`, { mode: 0o600 });
    await run(pgExecutable('pg_restore'), ['--single-transaction', '--exit-on-error', '--no-owner', '--no-privileges', `--use-list=${restoreList}`, `--dbname=${destination.database}`, dumpPath], { env: pgEnvironment(destination) });

    await mkdir(filesDestination, { recursive: true, mode: 0o700 });
    for (const entry of manifest.files.entries) {
      const target = path.join(filesDestination, entry.path);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await cp(path.join(filesRoot, entry.path), target);
    }
    process.stdout.write(`${JSON.stringify({
      status: 'restore_complete', archive, database: destination.identity, files: manifest.files.entries.length,
      migrations: manifest.migrations.length, filesRestoredTo: filesDestination,
    })}\n`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function main() {
  const [action, archiveArg, ...extra] = process.argv.slice(2);
  requireValue(extra.length === 0, 400, 'usage', '参数过多。');
  if (action === 'backup') { await createBackup(archiveArg, process.env); return; }
  requireValue(action === 'restore', 400, 'usage', '用法：backup [archive] | restore <archive>');
  await restoreBackup(archiveArg, process.env);
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try { return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (invokedDirectly()) {
  main().catch((error: unknown) => {
    const message = error instanceof ApiError ? error.message : '备份/恢复失败：请检查隔离目标、配置、归档与 PostgreSQL 工具。';
    process.stderr.write(`${JSON.stringify({ event: 'backup_failed', code: error instanceof ApiError ? error.code : 'backup_failed', message })}\n`);
    process.exitCode = 1;
  });
}
