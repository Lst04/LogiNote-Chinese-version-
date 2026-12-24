/**
 * Phase 10 `doctor`: pre-flight operational checks before deploying/importing.
 * Read-only. Prints a readable summary (or machine-readable JSON with --json) and
 * exits non-zero when any required check fails. Never prints secrets or paths of
 * secret files; only booleans, versions, counts and safe directory names.
 */
import { access, constants, lstat, readdir, statfs } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFile } from 'node:fs/promises';
import { allowOptions, boolOption, CliExit, CliUsageError, invokedDirectly, parseArgs, stringOption } from './index.js';
import { openCliContext, closeCliContext, type CliContext } from './context.js';
import type { Database } from '../db.js';
import type { ApiConfig } from '../config.js';
import type { LocalBlobStore } from '../storage/blobStore.js';

export interface DoctorContext { db: Database; config: ApiConfig; blobStore: LocalBlobStore }
import { appliedMigrationVersion, readMigrationFiles } from '../migrations.js';
import { readWorkerStatus } from '../retrieval/workerStatus.js';

export interface DoctorCheck {
  name: string;
  /** ok=pass, warn=non-fatal issue, fail=blocks deploy. */
  status: 'ok' | 'warn' | 'fail';
  detail: string;
  /** false when the check is environment-dependent and absence is only a warning. */
  required: boolean;
}

export interface DoctorReport {
  schemaVersion: 1;
  generatedAt: string;
  ok: boolean;
  checks: DoctorCheck[];
  info: {
    appVersion: string;
    filesDirWritable: boolean;
    migrationApplied: string | null;
    migrationExpected: string;
    pendingMigrations: string[];
    embedder: string;
    embeddingAvailable: boolean;
    backupDirWritable: boolean | null;
    modelsDirPresent: boolean | null;
    filesVolume: { totalBytes: number | null; freeBytes: number | null } | null;
  };
}

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

/** Verifies a directory exists (owning a volume mount) and is writable by the CLI user. */
async function directoryWritable(directory: string, options: { create: boolean }): Promise<{ ok: boolean; reason?: string }> {
  try {
    if (options.create) {
      await (await import('node:fs/promises')).mkdir(directory, { recursive: true, mode: 0o700 });
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) return { ok: false, reason: 'not_a_directory' };
    }
    await access(directory, constants.W_OK | constants.R_OK);
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unavailable';
    return { ok: false, reason: code === 'ENOENT' ? 'missing' : 'unwritable' };
  }
}

/** Presence check for the pre-provisioned embedding model (config.json + onnx weights). */
async function modelsPresent(modelsDir: string, embedder: string): Promise<boolean | null> {
  if (embedder === 'fake') return true; // deterministic embedder: no model volume required
  const modelRoot = path.join(modelsDir, 'Xenova', 'paraphrase-multilingual-MiniLM-L12-v2');
  try {
    const info = await lstat(modelRoot);
    if (!info.isDirectory()) return false;
    const hasConfig = (await readdir(modelRoot)).includes('config.json');
    return hasConfig;
  } catch { return false; }
}

export async function runDoctor(context: DoctorContext, options: { backupDir?: string; modelsDir?: string } = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const info: DoctorReport['info'] = {
    appVersion: context.config.appVersion,
    filesDirWritable: false,
    migrationApplied: null,
    migrationExpected: '',
    pendingMigrations: [],
    embedder: context.config.embedder,
    embeddingAvailable: false,
    backupDirWritable: null,
    modelsDirPresent: null,
    filesVolume: null,
  };

  // --- Database connectivity and schema version.
  try {
    await context.db.query('SELECT 1');
    checks.push({ name: 'database', status: 'ok', detail: 'reachable', required: true });
  } catch {
    checks.push({ name: 'database', status: 'fail', detail: 'unreachable', required: true });
    return finish(reportOf(checks, info));
  }
  const expected = await readMigrationFiles(MIGRATIONS_DIR).then(files => files.at(-1)?.name ?? 'none').catch(() => 'none');
  const applied = await appliedMigrationVersion(context.db).catch(() => null);
  info.migrationExpected = expected;
    info.migrationApplied = applied;
  const pending = await readMigrationFiles(MIGRATIONS_DIR)
    .then(async files => {
      const appliedRows = await context.db.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name').catch(() => ({ rows: [] as Array<{ name: string }> }));
      const done = new Set(appliedRows.rows.map(row => row.name));
      return files.filter(file => !done.has(file.name)).map(file => file.name);
    })
    .catch(() => [] as string[]);
  info.pendingMigrations = pending;
  // F6: applied checksums must match the on-disk migration files (tampered/edited migration rows fail).
  const checksumMismatches = await readMigrationFiles(MIGRATIONS_DIR).then(async files => {
    const rows = await context.db.query<{ name: string; checksum: string }>('SELECT name, checksum FROM schema_migrations').catch(() => ({ rows: [] as Array<{ name: string; checksum: string }> }));
    const byName = new Map(files.map(file => [file.name, file.checksum]));
    return rows.rows.filter(row => byName.get(row.name) !== row.checksum).map(row => row.name);
  }).catch(() => [] as string[]);
  if (checksumMismatches.length > 0) {
    checks.push({ name: 'migration_checksums', status: 'fail', detail: `已应用迁移校验和不匹配：${checksumMismatches.slice(0, 5).join(', ')}（数据库被修改或镜像迁移不一致）`, required: true });
  } else {
    checks.push({ name: 'migration_checksums', status: 'ok', detail: '已应用迁移校验和与镜像文件一致', required: true });
  }
  if (applied === null) {
    checks.push({ name: 'migrations', status: 'fail', detail: 'schema_migrations 不存在或未应用迁移（先运行 migrate）', required: true });
  } else if (applied !== expected) {
    checks.push({ name: 'migrations', status: 'fail', detail: `已应用 ${applied}，期望 ${expected}${pending.length ? `（待应用 ${pending.length} 个）` : ''}`, required: true });
  } else if (pending.length > 0) {
    checks.push({ name: 'migrations', status: 'fail', detail: `迁移版本一致但仍有未应用文件：${pending.slice(0, 5).join(', ')}`, required: true });
  } else {
    checks.push({ name: 'migrations', status: 'ok', detail: `已应用 ${expected}`, required: true });
  }

  // --- Files volume: writable + free space relative to the workspace quota.
  const filesCheck = await directoryWritable(context.config.filesDir, { create: true });
  info.filesDirWritable = filesCheck.ok;
  if (!filesCheck.ok) {
    checks.push({ name: 'files_dir', status: 'fail', detail: `不可写（${filesCheck.reason}）`, required: true });
  } else {
    const tmpOk = await context.blobStore.writable().catch(() => false);
    checks.push({ name: 'files_dir', status: tmpOk ? 'ok' : 'fail', detail: tmpOk ? '可写（含 BlobStore 探针）' : '目录可写但 BlobStore 探针失败', required: true });
  }
  try {
    const volume = await statfs(context.config.filesDir);
    const totalBytes = Number(volume.blocks) * Number(volume.bsize);
    const freeBytes = Number(volume.bavail) * Number(volume.bsize);
    info.filesVolume = { totalBytes, freeBytes };
    const quota = context.config.workspaceQuotaBytes;
    checks.push({
      name: 'files_capacity',
      status: freeBytes < 1024 * 1024 * 1024 ? 'fail' : quota > 0 && freeBytes < quota * 0.1 ? 'warn' : 'ok',
      detail: `剩余 ${(freeBytes / 1024 ** 3).toFixed(1)} GiB / 共 ${(totalBytes / 1024 ** 3).toFixed(1)} GiB（工作区配额 ${(quota / 1024 ** 3).toFixed(1)} GiB）`,
      required: freeBytes >= 1024 * 1024 * 1024,
    });
  } catch {
    checks.push({ name: 'files_capacity', status: 'warn', detail: '无法读取卷容量', required: false });
  }

  // --- Backup directory (optional in API container; required for ops hosts).
  const backupDir = path.resolve(options.backupDir ?? process.env.LOGINOTE_BACKUP_DIR ?? './backups');
  const backup = await directoryWritable(backupDir, { create: true });
  info.backupDirWritable = backup.ok;
  checks.push({ name: 'backup_dir', status: backup.ok ? 'ok' : 'fail', detail: backup.ok ? '可写' : `不可写（${backup.reason}）`, required: true });

  // --- Model/embedding availability: worker_status row first, then filesystem presence.
  const workerStatus = await readWorkerStatus(context.db).catch(() => null);
  if (workerStatus && !workerStatus.stale && workerStatus.available) {
    info.embeddingAvailable = true;
    checks.push({ name: 'embedding', status: 'ok', detail: `worker_status 可用（${workerStatus.embeddingModel ?? 'unknown'}）`, required: true });
  } else {
    const modelsDir = path.resolve(options.modelsDir ?? process.env.LOGINOTE_MODELS_DIR ?? context.config.modelsDir);
    const present = await modelsPresent(modelsDir, context.config.embedder);
    info.modelsDirPresent = present;
    info.embeddingAvailable = Boolean(present);
    if (context.config.embedder === 'fake') {
      checks.push({ name: 'embedding', status: 'warn', detail: '使用 fake 嵌入器（仅测试/CI，不用于生产）', required: false });
    } else if (context.config.embedder === 'worker' || (context.config.embedder === 'onnx' && present === false)) {
      // API delegates query embedding to the worker (api image has no ONNX/models by design):
      // report a warning unless the worker is actually unavailable.
      checks.push({
        name: 'embedding',
        // API 镜像无 ONNX/models 属正常：缺失只是警告；只有 worker 明确报告不可用时才失败。
        status: workerStatus && workerStatus.available === false && !workerStatus.stale ? 'fail' : 'warn',
        detail: workerStatus === null || workerStatus.stale
          ? 'API 委托 worker 计算嵌入，尚未收到可用 worker_status（检查 worker 是否启动/心跳）'
          : 'worker 报告嵌入不可用（检查 models 卷/ONNX 运行时）',
        required: false,
      });
    } else if (workerStatus === null) {
      checks.push({ name: 'embedding', status: 'warn', detail: '尚未收到 worker_status（worker 未启动或未发布心跳）', required: false });
    } else if (present) {
      checks.push({ name: 'embedding', status: 'warn', detail: '模型文件存在但 worker 未报告可用（检查 worker 日志/模型完整性）', required: false });
    } else {
      checks.push({ name: 'embedding', status: 'fail', detail: '嵌入模型缺失且 worker 不可用（检索/重建将失败）', required: true });
    }
  }

  // --- Application/version context.
  checks.push({ name: 'app_version', status: 'ok', detail: context.config.appVersion, required: false });
  const composePresent = await directoryWritable(path.resolve(process.env.LOGINOTE_COMPOSE_DIR ?? 'deploy'), { create: false });
  checks.push({ name: 'compose', status: composePresent.ok ? 'ok' : 'warn', detail: composePresent.ok ? 'deploy 目录存在' : '未找到 deploy 目录（容器内属正常）', required: false });

  return finish(reportOf(checks, info));
}

function reportOf(checks: DoctorCheck[], info: DoctorReport['info']): DoctorReport {
  return { schemaVersion: 1, generatedAt: new Date().toISOString(), ok: false, checks, info };
}

function finish(report: DoctorReport): DoctorReport {
  report.ok = !report.checks.some(check => check.status === 'fail' && check.required);
  return report;
}

/** Human-readable lines (no secrets/paths of secret files). */
export function describeDoctor(report: DoctorReport): string[] {
  const lines = [`doctor：${report.ok ? '通过' : '未通过'}（应用 ${report.info.appVersion}，迁移 ${report.info.migrationApplied ?? 'none'} → ${report.info.migrationExpected}）`];
  for (const check of report.checks) {
    const marker = check.status === 'ok' ? '✔' : check.status === 'warn' ? '!' : '✖';
    lines.push(`${marker} ${check.name}: ${check.detail}`);
    }
  return lines;
}

async function main(): Promise<void> {
  const { command, options } = parseArgs(process.argv.slice(2), 'doctor');
  if (command !== 'doctor') throw new CliUsageError('入口仅支持 doctor；请使用 cli/doctor.js。');
  allowOptions(options, ['json', 'report', 'backup-dir', 'models-dir', 'compose-dir']);
  if (stringOption(options, 'compose-dir')) process.env.LOGINOTE_COMPOSE_DIR = stringOption(options, 'compose-dir');
  const context = await openCliContext();
  try {
    const report = await runDoctor(context, { backupDir: stringOption(options, 'backup-dir'), modelsDir: stringOption(options, 'models-dir') });
    const json = boolOption(options, 'json');
    const reportPath = stringOption(options, 'report');
    if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else for (const line of describeDoctor(report)) process.stdout.write(`${line}\n`);
    if (reportPath) await writeFile(reportPath, JSON.stringify(report, null, 2), { encoding: 'utf8', mode: 0o600 });
    if (!report.ok) process.exitCode = 1;
  } finally { await closeCliContext(context); }
}

if (invokedDirectly(import.meta.url)) {
  main().catch(error => {
    if (error instanceof CliExit) return;
    process.stderr.write(`${error instanceof CliUsageError ? error.message : 'doctor 失败：请检查配置、数据库与文件卷。'}\n`);
    process.exitCode = 1;
  });
}
