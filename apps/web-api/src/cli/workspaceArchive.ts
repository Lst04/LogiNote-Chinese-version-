/**
 * Phase 9 workspace archive: logical per-workspace export (JSON tables + blob copies) and
 * validated restore. Archives never include env files, model keys, LLM usage/cost rows or
 * server secrets; only workspace-scoped user data plus the import-run ledger is exported.
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, lstat, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { openCliContext, closeCliContext, resolveTarget, type CliContext } from './context.js';
import { allowOptions, CliExit, CliUsageError, boolOption, invokedDirectly, parseArgs, requireString, stringOption } from './index.js';
import { ApiError } from '../errors.js';

export const ARCHIVE_FORMAT = 'loginote-workspace-archive';
export const ARCHIVE_FORMAT_VERSION = 1;
const MAX_ARCHIVE_ENTRIES = 200_000;

interface TableExport {
  table: string;
  /** Columns copied verbatim into the archive (a whitelist; ids and versions are preserved). */
  columns: string[];
  /** Deterministic ordering so manifests/hashes are reproducible. */
  orderBy: string;
  optional?: boolean;
}

/**
 * Workspace-scoped tables. Derived indexes (document_chunks/note_chunks) are represented only
 * as counts (rebuildable), never as authoritative rows. User/workspace ownership columns are
 * rewritten to the restore target, so they are not part of the exported payload.
 */
const TABLE_EXPORTS: readonly TableExport[] = [
  { table: 'notes', columns: ['id', 'title', 'content', 'note_type', 'parent_id', 'created_at', 'updated_at', 'version', 'deleted_at', 'schema_version', 'data', 'legacy'], orderBy: 'id' },
  { table: 'note_user_states', columns: ['note_id', 'data', 'version', 'updated_at'], orderBy: 'note_id' },
  { table: 'user_settings', columns: ['kind', 'value', 'version', 'updated_at'], orderBy: 'kind' },
  { table: 'files', columns: ['id', 'sha256', 'size_bytes', 'mime_type', 'storage_key', 'original_filename', 'deleted_at', 'created_at'], orderBy: 'id' },
  { table: 'documents', columns: ['id', 'file_id', 'title', 'original_filename', 'file_type', 'mime_type', 'size_bytes', 'category', 'status', 'error', 'version', 'created_at', 'updated_at', 'deleted_at'], orderBy: 'id' },
  { table: 'document_note_bindings', columns: ['document_id', 'note_id', 'created_at'], orderBy: 'document_id, note_id' },
  { table: 'generated_artifacts', columns: ['id', 'kind', 'schema_version', 'note_id', 'document_id', 'source_version', 'source_label', 'payload', 'blob_sha256', 'created_at', 'updated_at'], orderBy: 'id' },
  { table: 'learning_episodes', columns: ['id', 'episode_type', 'occurred_at', 'payload', 'created_at'], orderBy: 'id' },
  { table: 'learning_events', columns: ['id', 'kind', 'occurred_at', 'payload', 'created_at'], orderBy: 'id' },
  { table: 'review_records', columns: ['id', 'note_id', 'review_kind', 'occurred_at', 'payload', 'created_at'], orderBy: 'id' },
  { table: 'cognition_items', columns: ['id', 'revision', 'payload', 'created_at', 'updated_at', 'deleted_at'], orderBy: 'id' },
  { table: 'cognition_relations', columns: ['id', 'revision', 'source_id', 'target_id', 'payload', 'created_at', 'updated_at', 'deleted_at'], orderBy: 'id' },
  { table: 'import_runs', columns: ['id', 'source_fingerprint', 'mode', 'status', 'report', 'created_at', 'finished_at'], orderBy: 'created_at, id', optional: true },
];

interface ArchiveManifest {
  format: typeof ARCHIVE_FORMAT;
  formatVersion: number;
  createdAt: string;
  appVersion: string;
  workspace: { id: string; name: string };
  migrations: Array<{ name: string; checksum: string }>;
  tables: Array<{ table: string; count: number; sha256: string }>;
  /** Derived rows are not exported; recorded so restore/verify can compare rebuild expectations. */
  derived: { document_chunks: number; note_chunks: number; rebuildable: true };
  blobs: Array<{ sha256: string; size: number; relative: string }>;
}

export interface ExportResult { archivePath: string; manifest: ArchiveManifest; tables: number; rows: number; blobs: number }
export interface RestoreResult { tables: number; rows: number; blobs: number; workspaceId: string }

/**
 * Exports a workspace archive (tar.gz) containing manifest.json, tables/<table>.json and blobs/.
 * Refuses non-owned workspaces; never reads environment files or provider keys.
 */
export async function exportWorkspaceArchive(context: CliContext, input: { user: string; workspace?: string; output: string }): Promise<ExportResult> {
  const target = await resolveTarget(context.db, input.user, input.workspace);
  const workspaceRow = (await context.db.query<{ id: string; name: string }>('SELECT id, name FROM workspaces WHERE id=$1', [target.workspaceId])).rows[0];
  if (!workspaceRow) throw new ApiError(404, 'not_found', '目标工作区不存在。');
  const migrations = (await context.db.query<{ name: string; checksum: string }>('SELECT name, checksum FROM schema_migrations ORDER BY name')).rows;
  const output = path.resolve(input.output);
  if (!output.endsWith('.tar.gz')) throw new CliUsageError('--output 需以 .tar.gz 结尾。');
  // Stage inside the files volume: large tables/blobs stream to disk without buffering whole files in memory.
  const stagingRoot = path.join(context.config.filesDir, 'tmp', `export-${createHash('sha256').update(`${Date.now()}${process.pid}`).digest('hex').slice(0, 16)}`);
  await mkdir(path.join(stagingRoot, 'tables'), { recursive: true, mode: 0o700 });
  await mkdir(path.join(stagingRoot, 'blobs'), { recursive: true, mode: 0o700 });
  try {
    const tables: ArchiveManifest['tables'] = [];
    let totalRows = 0;
    const referencedBlobs = new Set<string>();
    for (const entry of TABLE_EXPORTS) {
      const columnList = entry.columns.map(column => quoteIdent(column)).join(',');
      const where = entry.table === 'note_user_states' || entry.table === 'user_settings'
        ? 'workspace_id=$1 AND user_id=(SELECT owner_user_id FROM workspaces WHERE id=$1)'
        : 'workspace_id=$1';
      let rows: Array<Record<string, unknown>>;
      try {
        rows = (await context.db.query<Record<string, unknown>>(
          `SELECT ${columnList} FROM ${quoteIdent(entry.table)} WHERE ${where} ORDER BY ${entry.orderBy}`, [target.workspaceId])).rows;
      } catch (error) {
        if (entry.optional) continue;
        throw error;
      }
      const encoded = JSON.stringify(rows);
      await writeFile(path.join(stagingRoot, 'tables', `${entry.table}.json`), encoded, { encoding: 'utf8', mode: 0o600 });
      tables.push({ table: entry.table, count: rows.length, sha256: createHash('sha256').update(encoded, 'utf8').digest('hex') });
      totalRows += rows.length;
      for (const row of rows) {
        for (const column of ['sha256', 'blob_sha256']) {
          const value = row[column];
          if (typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)) referencedBlobs.add(value);
        }
      }
    }
    // Database-level derived row counts (not exported; rebuilt by document.index/note.index jobs).
    const derived = (await context.db.query<{ document_chunks: string; note_chunks: string }>(
      `SELECT (SELECT count(*) FROM document_chunks WHERE workspace_id=$1)::text AS document_chunks,
              (SELECT count(*) FROM note_chunks WHERE workspace_id=$1)::text AS note_chunks`, [target.workspaceId])).rows[0];
    const blobs: ArchiveManifest['blobs'] = [];
    for (const sha256 of [...referencedBlobs].sort()) {
      const stat = await context.blobStore.stat(sha256);
      if (!stat) throw new ApiError(500, 'storage_invalid', '归档引用的 Blob 缺失，拒绝生成不完整归档。');
      // Stream-copy through a verified read stream so the archive never contains corrupt bytes.
      const relative = `blobs/${sha256.slice(0, 2)}/${sha256}`;
      const targetPath = path.join(stagingRoot, relative);
      await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      await writeVerifiedBlob(context, sha256, targetPath);
      blobs.push({ sha256, size: stat.size, relative });
    }
    const manifest: ArchiveManifest = {
      format: ARCHIVE_FORMAT,
      formatVersion: ARCHIVE_FORMAT_VERSION,
      createdAt: new Date().toISOString(),
      appVersion: context.config.appVersion,
      workspace: { id: workspaceRow.id, name: workspaceRow.name },
      migrations,
      tables,
      derived: { document_chunks: Number(derived?.document_chunks ?? 0), note_chunks: Number(derived?.note_chunks ?? 0), rebuildable: true },
      blobs,
    };
    await writeFile(path.join(stagingRoot, 'manifest.json'), JSON.stringify(manifest, null, 2), { encoding: 'utf8', mode: 0o600 });
    await mkdir(path.dirname(output), { recursive: true });
    await createTarGz(stagingRoot, output);
    return { archivePath: output, manifest, tables: tables.length, rows: totalRows, blobs: blobs.length };
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }
}

async function writeVerifiedBlob(context: CliContext, sha256: string, targetPath: string): Promise<void> {
  const { createWriteStream } = await import('node:fs');
  const stream = await context.blobStore.createVerifiedReadStream(sha256);
  await new Promise<void>((resolve, reject) => {
    const out = createWriteStream(targetPath, { mode: 0o600 });
    stream.on('error', reject);
    out.on('error', reject);
    out.on('finish', () => resolve());
    stream.pipe(out);
  });
}

/** Identifiers come only from the static whitelist above; quoting (plus the guard) prevents injection. */
function quoteIdent(identifier: string | undefined): string {
  if (identifier === undefined || !/^[a-z_][a-z0-9_]*$/u.test(identifier)) throw new CliUsageError('归档表/列名无效。');
  return `"${identifier}"`;
}

async function createTarGz(directory: string, output: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('tar', ['-czf', output, '-C', directory, '.'], { stdio: ['ignore', 'ignore', 'ignore'] });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new ApiError(500, 'tool_failed', '归档创建失败。')));
  });
  // The archive contains user data (notes/documents/artifacts): never leave it group/world readable.
  await chmod(output, 0o600).catch(() => undefined);
}

/** Validates a tar member's link target (absolute/.. targets would escape the staging dir). */
function unsafeLinkTarget(target: string): boolean {
  if (!target || target.startsWith('/') || target.includes('\0')) return true;
  const normalized = target.replace(/\\/gu, '/').replace(/^\.\//u, '');
  return normalized.split('/').some(segment => segment === '..');
}

export interface TarEntry { path: string; type: string; linkTarget?: string }

/** Lists tar entries (verbose) without extracting; rejects traversal, absolute paths, unsafe links and devices. */
async function inspectTar(archivePath: string): Promise<TarEntry[]> {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', ['-tzvf', archivePath], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout!.on('data', chunk => { stdout += String(chunk); });
    child.once('error', reject);
    child.once('exit', code => {
      if (code !== 0) { reject(new CliUsageError('归档无法读取或不是 tar.gz。')); return; }
      const lines = stdout.split('\n').filter(Boolean);
      if (lines.length === 0) { reject(new CliUsageError('归档为空。')); return; }
      if (lines.length > MAX_ARCHIVE_ENTRIES) { reject(new CliUsageError('归档条目过多。')); return; }
      const entries: TarEntry[] = [];
      for (const line of lines) {
        // GNU tar verbose: "<mode> <owner>/<group> <size> <YYYY-MM-DD> <HH:MM> <name>[ -> <target>]".
        // Parsing is anchored on the date/time pair so owners containing spaces cannot shift fields.
        const match = /^(\S+)\s+.+?\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(.*)$/u.exec(line);
        if (!match) { reject(new CliUsageError('归档条目无法解析。')); return; }
        const mode = match[1]!;
        const payload = match[3]!;
        const name = payload.split(' -> ')[0]!.replace(/^\.\//u, '').replace(/\/+$/u, '');
        const linkTarget = payload.includes(' -> ') ? payload.split(' -> ')[1]! : undefined;
        const type = mode.startsWith('l') ? 'symlink' : mode.startsWith('h') ? 'hardlink' : mode.startsWith('d') ? 'dir' : mode.startsWith('-') ? 'file' : 'other';
        if (type === 'other') { reject(new CliUsageError('归档包含不支持的文件类型。')); return; }
        if (!name) { if (type === 'dir') continue; reject(new CliUsageError('归档包含非法路径。')); return; }
        if (name.startsWith('/') || name.split('/').some((segment: string) => segment === '..')
          || /[\u0000-\u001f]/u.test(name)) { reject(new CliUsageError('归档包含不安全路径。')); return; }
        if (linkTarget !== undefined && unsafeLinkTarget(linkTarget)) { reject(new CliUsageError('归档包含不安全链接。')); return; }
        entries.push({ path: name, type, ...(linkTarget !== undefined ? { linkTarget } : {}) });
      }
      if (!entries.some(entry => entry.path === 'manifest.json' && entry.type === 'file')) { reject(new CliUsageError('归档缺少 manifest.json')); return; }
      resolve(entries);
    });
  });
}

/**
 * Restores a workspace archive into an empty target workspace (or explicit replace). Manifest
 * and per-table hashes are verified before any write; ownership columns are rewritten to the
 * target account so an archive can be restored into another user's empty workspace.
 */
export async function restoreWorkspaceArchive(context: CliContext, input: { archive: string; user: string; workspace?: string; mode: 'empty' | 'replace' }): Promise<RestoreResult> {
  const archivePath = await realpath(path.resolve(input.archive)).catch(() => { throw new CliUsageError('归档文件不存在'); });
  const archiveInfo = await lstat(archivePath);
  if (!archiveInfo.isFile() || archiveInfo.isSymbolicLink()) throw new CliUsageError('归档必须是普通文件');
  const entries = await inspectTar(archivePath);
  if (entries.some(entry => entry.type === 'symlink' || entry.type === 'hardlink')) throw new CliUsageError('归档包含链接，拒绝恢复');
  const staging = path.join(context.config.filesDir, 'tmp', `restore-${createHash('sha256').update(`${Date.now()}${Math.random()}${process.pid}`).digest('hex').slice(0, 16)}`);
  await mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    await extractTar(archivePath, staging);
    // Only manifest.json/tables/*.json/blobs/** are read; stray entries are ignored after validation.
    const manifest = JSON.parse(await readFile(path.join(staging, 'manifest.json'), 'utf8')) as ArchiveManifest;
    if (manifest.format !== ARCHIVE_FORMAT || manifest.formatVersion !== ARCHIVE_FORMAT_VERSION) throw new CliUsageError('归档格式不受支持');
    if (!Array.isArray(manifest.tables) || !Array.isArray(manifest.blobs)) throw new CliUsageError('归档清单不完整');
    // Migration compatibility: the archive must have been produced by a schema no newer than this binary.
    const currentMigrations = (await context.db.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name')).rows.map(row => row.name);
    const archiveMigrations = Array.isArray(manifest.migrations) ? manifest.migrations.map(entry => entry.name) : [];
    if (archiveMigrations.length === 0) throw new CliUsageError('归档缺少迁移清单');
    const unknownMigration = archiveMigrations.find(name => !currentMigrations.includes(name));
    if (unknownMigration) throw new CliUsageError('归档迁移版本与当前程序不兼容');
    // Table hashes and counts are verified before any blob/row write.
    for (const table of manifest.tables) {
      const entry = TABLE_EXPORTS.find(candidate => candidate.table === table.table);
      if (!entry) throw new CliUsageError('归档包含不受支持的表');
      const text = await readFile(path.join(staging, 'tables', `${table.table}.json`), 'utf8').catch(() => null);
      if (text === null) throw new CliUsageError('归档表文件缺失');
      const hash = createHash('sha256').update(text, 'utf8').digest('hex');
      if (hash !== table.sha256) throw new CliUsageError('归档表校验失败');
      const rows = JSON.parse(text) as Array<Record<string, unknown>>;
      if (rows.length !== table.count) throw new CliUsageError('归档表行数不一致');
      for (const row of rows) {
        const columns = Object.keys(row);
        if (columns.some(column => !entry.columns.includes(column))) throw new CliUsageError('归档行包含未声明列');
      }
    }
    // Blobs: verify checksums and sizes before restoring anything.
    for (const blob of manifest.blobs) {
      if (!/^[0-9a-f]{64}$/u.test(blob.sha256) || !blob.relative.startsWith('blobs/') || blob.relative.split('/').includes('..')) throw new CliUsageError('归档清单包含无效文件条目');
      const data = await readFile(path.join(staging, blob.relative)).catch(() => null);
      if (!data) throw new CliUsageError('归档 Blob 文件缺失');
      if (createHash('sha256').update(data).digest('hex') !== blob.sha256 || data.length !== blob.size) throw new CliUsageError('归档文件校验失败');
      await context.blobStore.put(data);
    }
    const target = await resolveTarget(context.db, input.user, input.workspace);
    // The whole restore is one transaction: a failure leaves the target workspace untouched
    // (no half-restored notes/settings), and the emptiness check is atomic with the writes.
    const restoredRows = await context.db.transaction(async sql => {
      await sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`loginote:archive-restore:${target.workspaceId}`]);
      if (input.mode === 'replace') {
        // Explicit replace: clear only this workspace's rows (derived indexes are rebuilt by jobs).
        for (const table of ['note_chunks', 'document_chunks', 'document_note_bindings', 'generated_artifacts', 'documents', 'note_user_states', 'notes', 'files',
          'learning_episodes', 'learning_events', 'review_records', 'cognition_items', 'cognition_relations', 'user_settings', 'import_runs']) {
          await sql.query(`DELETE FROM ${quoteIdent(table)} WHERE workspace_id=$1`, [target.workspaceId]);
        }
      } else {
        const hasData = await sql.query<{ has: boolean }>(
          `SELECT (EXISTS(SELECT 1 FROM notes WHERE workspace_id=$1) OR EXISTS(SELECT 1 FROM files WHERE workspace_id=$1)
            OR EXISTS(SELECT 1 FROM generated_artifacts WHERE workspace_id=$1)) AS has`, [target.workspaceId]);
        if (hasData.rows[0]?.has) throw new CliUsageError('目标工作区非空；请显式使用 --mode replace');
      }
      let rowsRestored = 0;
      const ids = { fileIdByArchived: new Map<string, string>(), artifactIdByArchived: new Map<string, string>(), runIdByArchived: new Map<string, string>() };
      for (const table of manifest.tables) {
        const entry = TABLE_EXPORTS.find(candidate => candidate.table === table.table)!;
        const rows = JSON.parse(await readFile(path.join(staging, 'tables', `${table.table}.json`), 'utf8')) as Array<Record<string, unknown>>;
        const ownerColumns = ownershipColumns(table.table);
        for (const row of rows) {
          const copy: Record<string, unknown> = { ...row, workspace_id: target.workspaceId, ...ownerColumns(target) };
          await insertArchiveRow(sql, table.table, entry.columns, copy, ids);
          rowsRestored += 1;
        }
      }
      return rowsRestored;
    });
    return { tables: manifest.tables.length, rows: restoredRows, blobs: manifest.blobs.length, workspaceId: target.workspaceId };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Ownership columns rewritten to the restore target (never trusted from the archive). */
function ownershipColumns(table: string): (target: { userId: string; workspaceId: string }) => Record<string, unknown> {
  if (['note_user_states', 'user_settings', 'import_runs'].includes(table)) return target => ({ user_id: target.userId });
  if (['learning_episodes', 'learning_events', 'review_records'].includes(table)) return target => ({ user_id: target.userId });
  if (table === 'files') return target => ({ created_by: target.userId });
  return () => ({});
}

async function extractTar(archivePath: string, destination: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('tar', ['-xzf', archivePath, '-C', destination, '--no-same-owner', '--no-same-permissions'], { stdio: ['ignore', 'ignore', 'ignore'] });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new CliUsageError('归档解压失败')));
  });
}

/**
 * Inserts a whitelisted table row with its archived ids/versions. Row ids are preserved where
 * possible; global primary keys (files.id/artifacts.id are not workspace-scoped) may already
 * exist in another workspace of the same database, so those tables fall back to a fresh uuid
 * (for files/artifacts a content-defined id, keeping document→file links intact).
 */
async function insertArchiveRow(
  sql: { query<R = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: R[] }> },
  table: string, exportedColumns: string[], row: Record<string, unknown>,
  ids: { fileIdByArchived: Map<string, string>; artifactIdByArchived: Map<string, string>; runIdByArchived: Map<string, string> },
): Promise<void> {
  const columns = [...exportedColumns, 'workspace_id', ...ownershipColumnNames(table)];
  const copy: Record<string, unknown> = { ...row };
  if (table === 'files') {
    const archivedId = String(row.id ?? '');
    let id = ids.fileIdByArchived.get(archivedId);
    if (!id) {
      const existing = await sql.query<{ id: string }>('SELECT id FROM files WHERE id=$1', [archivedId]);
      id = existing.rows[0]?.id ? randomUUID() : archivedId;
      ids.fileIdByArchived.set(archivedId, id);
    }
    copy.id = id;
  }
  if (table === 'generated_artifacts') {
    const archivedId = String(row.id ?? '');
    let id = ids.artifactIdByArchived.get(archivedId);
    if (!id) {
      const existing = await sql.query<{ id: string }>('SELECT id FROM generated_artifacts WHERE id=$1', [archivedId]);
      id = existing.rows[0]?.id ? randomUUID() : archivedId;
      ids.artifactIdByArchived.set(archivedId, id);
    }
    copy.id = id;
  }
  if (table === 'import_runs') {
    // Run ids are global; a replay restores the ledger under a fresh id (report/fingerprint/mode preserved).
    const archivedId = String(row.id ?? '');
    let id = ids.runIdByArchived.get(archivedId);
    if (!id) {
      const existing = await sql.query<{ id: string }>('SELECT id FROM import_runs WHERE id=$1', [archivedId]);
      id = existing.rows[0]?.id ? randomUUID() : archivedId;
      ids.runIdByArchived.set(archivedId, id);
    }
    copy.id = id;
  }
  if (table === 'documents' && typeof copy.file_id === 'string') {
    copy.file_id = ids.fileIdByArchived.get(copy.file_id) ?? copy.file_id;
  }
  const values = columns.map(column => serializeValue(copy[column]));
  const placeholders = columns.map((_, index) => `$${index + 1}`).join(',');
  const conflict = table === 'document_note_bindings' ? ' ON CONFLICT DO NOTHING' : '';
  await sql.query(
    `INSERT INTO ${quoteIdent(table)}(${columns.map(quoteIdent).join(',')}) VALUES(${placeholders})${conflict}`, values);
}

function ownershipColumnNames(table: string): string[] {
  if (['note_user_states', 'user_settings', 'import_runs', 'learning_episodes', 'learning_events', 'review_records'].includes(table)) return ['user_id'];
  if (table === 'files') return ['created_by'];
  return [];
}

function serializeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && !(value instanceof Date)) return JSON.stringify(value);
  return value;
}

async function main(): Promise<void> {
  const { command, options } = parseArgs(process.argv.slice(2), 'export');
  if (command !== 'export' && command !== 'restore') throw new CliUsageError('入口仅支持 export 或 restore。');
  allowOptions(options, ['user', 'workspace', 'output', 'archive', 'mode', 'yes']);
  const user = requireString(options, 'user');
  const context = await openCliContext();
  try {
    if (command === 'export') {
      const output = requireString(options, 'output');
      const result = await exportWorkspaceArchive(context, { user, workspace: stringOption(options, 'workspace'), output });
      process.stdout.write(`工作区归档已导出：${result.tables} 表 ${result.rows} 行、${result.blobs} 个 Blob（工作区 ${result.manifest.workspace.id.slice(0, 8)}…）。\n`);
      return;
    }
    const archive = requireString(options, 'archive');
    const mode = stringOption(options, 'mode') === 'replace' ? 'replace' : 'empty';
    if (mode === 'replace' && !boolOption(options, 'yes')) throw new CliUsageError('覆盖恢复需同时传入 --yes。');
    const result = await restoreWorkspaceArchive(context, { archive, user, workspace: stringOption(options, 'workspace'), mode });
    process.stdout.write(`工作区归档已恢复：${result.tables} 表 ${result.rows} 行、${result.blobs} 个 Blob。\n`);
  } finally { await closeCliContext(context); }
}

export { TABLE_EXPORTS as ARCHIVE_TABLE_EXPORTS };

if (invokedDirectly(import.meta.url)) {
  main().catch(error => {
    if (error instanceof CliExit) return;
    process.stderr.write(`${error instanceof CliUsageError || error instanceof ApiError ? error.message : '归档操作失败：请检查归档、目标账号与数据库。'}\n`);
    process.exitCode = 1;
  });
}
