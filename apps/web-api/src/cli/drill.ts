/**
 * Phase 10 `drill`: an isolated, repeatable migration rehearsal on synthetic data.
 *
 *  1. synthetic desktop fixture → Phase 9 dry-run → import add → verify
 *  2. backup (pg_dump + files manifest) → restore into a separate empty database/files dir → verify
 *  3. workspace archive export → restore into a second isolated workspace → count/hash checks
 *  4. (optional, fake embedder) parse/index the imported document and run one retrieval sample
 *
 * The drill NEVER touches the caller's database or source copy: import runs against a throwaway
 * database created per run (or a caller-supplied empty TEST database), and every artifact is a
 * temp directory removed at the end. All reports are written 0600 and contain no secrets.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { allowOptions, boolOption, CliExit, CliUsageError, invokedDirectly, parseArgs, stringOption } from './index.js';
import { openCliContext, closeCliContext, resolveTarget, type CliContext } from './context.js';
import { runImport } from './import.js';
import { runImportVerify } from './verify.js';
import { exportWorkspaceArchive, restoreWorkspaceArchive } from './workspaceArchive.js';
import { createSyntheticDesktopFixture } from '../import/fixtures.js';
import { createDatabase, type Database } from '../db.js';
import { applyMigrations } from '../migrations.js';
import { bootstrapAdmin } from '../auth/bootstrap.js';
import { LocalBlobStore } from '../storage/blobStore.js';
import { readConfig } from '../config.js';
import { readWorkerStatus } from '../retrieval/workerStatus.js';

export interface DrillStep { name: string; ok: boolean; detail: string; durationMs: number }
export interface DrillReport {
  schemaVersion: 1;
  generatedAt: string;
  ok: boolean;
  mode: 'self-contained' | 'external';
  steps: DrillStep[];
  summary: {
    notes: number; documents: number; artifacts: number; episodes: number; cognition: number;
    skippedSensitive: number; importExitCode: number;
    backupArchiveBytes: number | null;
    restoreDatabaseVerified: boolean;
    archiveRestoredWorkspace: boolean;
    retrievalSampleHits: number | null;
    embeddingAvailable: boolean;
  };
  limitations: string[];
}

const ADMIN_EMAIL = 'drill-admin@example.invalid';
const ADMIN_PASSWORD = 'Drill synthetic password 123';

/** Validates a PostgreSQL URL without relying on config (drill may target an empty test DB). */
function assertDatabaseUrl(raw: string | undefined, name: string): string {
  if (!raw) throw new CliUsageError(`缺少 ${name}（或 --self-contained 以创建临时数据库）`);
  let url: URL;
  try { url = new URL(raw); } catch { throw new CliUsageError(`${name} 不是合法 URL`); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) throw new CliUsageError(`${name} 必须是 postgres URL`);
  return url.href;
}

/** Creates a throwaway database on the target server (self-contained drill). */
async function createScratchDatabase(adminUrl: string, appUrl: string, prefix: string): Promise<{ url: string; adminUrl: string; name: string; drop(): Promise<void> }> {
  const pg = (await import('pg')).default;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  const name = `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const appUser = decodeURIComponent(new URL(appUrl).username);
  await admin.query(`CREATE DATABASE "${name}" OWNER "${appUser}"`);
  const scratchAdmin = new URL(adminUrl); scratchAdmin.pathname = `/${name}`;
  const scratchApp = new URL(appUrl); scratchApp.pathname = `/${name}`;
  // Extensions must be installed by the admin role (the app role cannot CREATE EXTENSION).
  const ext = new pg.Client({ connectionString: scratchAdmin.href });
  await ext.connect();
  try {
    await ext.query('CREATE EXTENSION IF NOT EXISTS vector');
    await ext.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  } finally { await ext.end(); }
  return {
    name,
    url: scratchApp.href,
    adminUrl: scratchAdmin.href,
    async drop() {
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid <> pg_backend_pid()`, [name]).catch(() => undefined);
      await new Promise(resolve => setTimeout(resolve, 100));
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    },
  };
}

/** Spanish-check style round-trip of the current database's counts (backup→restore verification). */
async function databaseCounts(db: Database, workspaceId: string): Promise<Record<string, number>> {
  const tables = ['notes', 'note_user_states', 'user_settings', 'files', 'documents', 'document_note_bindings',
    'generated_artifacts', 'learning_episodes', 'learning_events', 'review_records', 'cognition_items', 'cognition_relations'];
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const result = await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table} WHERE workspace_id=$1`, [workspaceId]);
    counts[table] = Number(result.rows[0]?.n ?? 0);
  }
  return counts;
}

export interface DrillOptions {
  /**
   * Operator-supplied app DB (must be empty) + admin DB URL; when omitted --self-contained is used.
   * Compose deployments clear the postgres TCP password by design, so there the operator creates two
   * empty scratch databases via `docker compose exec db psql -U postgres` and passes
   * --database-url + --restore-database-url instead of an admin URL.
   */
  databaseUrl?: string;
  adminDatabaseUrl?: string;
  restoreDatabaseUrl?: string;
  /** Temporary root for fixture/files/archive (defaults to an OS temp dir removed at the end). */
  workDir?: string;
  /** Fake embedder parse/index sample (default true when local python is not required: txt/md only). */
  retrievalSample?: boolean;
}

export async function runDrill(options: DrillOptions): Promise<DrillReport> {
  const report: DrillReport = {
    schemaVersion: 1, generatedAt: new Date().toISOString(), ok: false, mode: options.adminDatabaseUrl ? 'self-contained' : 'external',
    steps: [],
    summary: {
      notes: 0, documents: 0, artifacts: 0, episodes: 0, cognition: 0, skippedSensitive: 0, importExitCode: 0,
      backupArchiveBytes: null, restoreDatabaseVerified: false, archiveRestoredWorkspace: false, retrievalSampleHits: null, embeddingAvailable: false,
    },
    limitations: [
      '合成夹具不覆盖真实桌面数据的全部字段/格式；正式切换前必须用真实脱敏副本重跑 dry-run（见 migration-dry-run.md）。',
      '备份/恢复演练需要 pg_dump/pg_restore（容器镜像自带；本地需 LOGINOTE_PG_BIN 或系统工具）。',
      '检索抽样在 fake 嵌入器下运行；生产 ONNX 模型可用性由 doctor 校验，检索质量不在演练范围内。',
      '真实生产数据切换与用户/运维签收不在演练脚本内，须按 cutover-runbook.md 人工执行。',
    ],
  };
  if (!options.adminDatabaseUrl) report.limitations.push('外部模式：临时数据库/恢复库由运维预先创建并负责清理；本模式不删除任何数据库。');
  const step = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
    const started = Date.now();
    try {
      const value = await work();
      report.steps.push({ name, ok: true, detail: redactSensitiveDetail(summarize(value)), durationMs: Date.now() - started });
      return value;
    } catch (error) {
      const detail = redactSensitiveDetail(error instanceof Error ? error.message.slice(0, 200) : 'unknown_failure');
      report.steps.push({ name, ok: false, detail, durationMs: Date.now() - started });
      throw error;
    }
  };
  const workRoot = options.workDir ? path.resolve(options.workDir) : await mkdtemp(path.join(os.tmpdir(), 'loginote-drill-'));
  const removeWorkRoot = options.workDir === undefined;
  const fixtureDir = path.join(workRoot, 'desktop-fixture');
  const filesDir = path.join(workRoot, 'files');
  const restoreFilesDir = path.join(workRoot, 'restore-files');
  const backupPath = path.join(workRoot, 'backup.tar.gz');
  const workspaceArchivePath = path.join(workRoot, 'workspace.tar.gz');
  let scratch: Awaited<ReturnType<typeof createScratchDatabase>> | undefined;
  let restoreScratch: Awaited<ReturnType<typeof createScratchDatabase>> | undefined;
  let restoreDbUrl: string | undefined;
  let context: CliContext | undefined;
  let verifyContext: CliContext | undefined;
  try {
    // --- Isolated target database: self-contained creates a scratch DB from the provided admin URL.
    // The step reports a credential-free label; the actual URL is kept in this scope variable.
    let appDbUrl = '';
    await step('prepare-database', async () => {
      if (options.adminDatabaseUrl) {
        const admin = assertDatabaseUrl(options.adminDatabaseUrl, '--admin-database-url');
        const app = assertDatabaseUrl(process.env.LOGINOTE_DRILL_APP_DATABASE_URL ?? process.env.TEST_DATABASE_URL,
          'LOGINOTE_DRILL_APP_DATABASE_URL / TEST_DATABASE_URL');
        scratch = await createScratchDatabase(admin, app, 'loginote_drill');
        appDbUrl = scratch.url;
        const target = new URL(scratch.url);
        return { database: `${target.hostname}/${target.pathname.slice(1)}` };
      }
      // External mode: operator-provided empty database(s) (compose clears the postgres TCP password).
      const url = assertDatabaseUrl(options.databaseUrl, '--database-url');
      if (!options.restoreDatabaseUrl) {
        throw new CliUsageError('外部模式需要 --restore-database-url（另建一个空库用于备份恢复演练），或提供 --admin-database-url 以自建临时库');
      }
      // A re-used database would mix an old files-list with the drill's fresh temp files dir:
      // refuse anything but a truly empty (no user tables) database.
      const probe = createDatabase(url);
      try {
        const tables = await probe.query<{ n: string }>(
          "SELECT count(*)::text AS n FROM pg_tables WHERE schemaname='public' AND tablename <> 'schema_migrations'");
        if (Number(tables.rows[0]?.n ?? 0) > 0) throw new CliUsageError('外部模式的目标库必须为空（不含业务表）；请新建空库或使用 --admin-database-url 自建临时库');
      } finally { await probe.close().catch(() => undefined); }
      appDbUrl = url;
      const parsed = new URL(url);
      return { database: `${parsed.hostname}/${parsed.pathname.slice(1)}` };
    });
    const drillConfigEnv = buildDrillEnv(appDbUrl, filesDir);
    const migrateDb = createDatabase(appDbUrl);
    await step('migrate', async () => {
      const applied = await applyMigrations(migrateDb);
      const bootstrap = await bootstrapAdmin(migrateDb, {
        LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PASSWORD,
      } as NodeJS.ProcessEnv);
      return { applied: applied.length, bootstrap: bootstrap.status };
    });
    const workspace = (await migrateDb.query<{ id: string }>(
      'SELECT w.id FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!.id;
    // The migration/bootstrap connection is no longer needed; keep the drill's pool count minimal so
    // scratch database drops never race with idle clients.
    await migrateDb.close();

    // --- Synthetic desktop fixture (secrets generated at runtime; never printed).
    const llmKey = ['sk', 'drill', randomUUID(), 'synthetic'].join('-');
    let fixtureRoot = fixtureDir;
    await step('fixture', async () => {
      const created = await createSyntheticDesktopFixture(fixtureDir, { llmKey });
      fixtureRoot = created.root;
      return { notes: Object.keys(created.noteBodies).length, documentSha256: created.documentSha256.slice(0, 12) };
    });

    context = await openCliContextWith(drillConfigEnv);
    let skippedSensitive = 0;
    const dry = await step('dry-run', async () => {
      const result = await runImport(context!, { source: fixtureRoot, user: ADMIN_EMAIL, dryRun: true, mode: 'add', quiet: true });
      skippedSensitive = result.report.summary.skippedSensitive.length;
      return { exitCode: result.exitCode, warnings: result.report.warnings.length, blocking: result.report.blocking.length };
    });
    report.summary.importExitCode = dry.exitCode;
    report.summary.skippedSensitive = skippedSensitive;
    if (dry.exitCode === 1) throw new Error('dry-run reported blocking errors');

    const imported = await step('import', async () => {
      const result = await runImport(context!, { source: fixtureRoot, user: ADMIN_EMAIL, mode: 'add', yes: true, quiet: true });
      return { exitCode: result.exitCode, applied: result.applied };
    });
    report.summary.notes = imported.applied?.notes ?? 0;
    report.summary.documents = imported.applied?.documents ?? 0;
    report.summary.artifacts = imported.applied?.generated_artifacts ?? 0;
    report.summary.episodes = imported.applied?.learning_episodes ?? 0;
    report.summary.cognition = imported.applied?.cognition_items ?? 0;
    const sourceCounts = await databaseCounts(context!.db, workspace);
    await step('verify', async () => {
      const result = await runImportVerify(context!, { source: fixtureRoot, user: ADMIN_EMAIL });
      if (!result.ok) throw new Error(`verify failed: ${result.checks.filter(check => !check.ok).map(check => check.name).join(',')}`);
      return { checks: result.checks.length };
    });

    // --- Retrieval sample (fake embedder; seeded structured doc for doc-1 + parse for doc-2 not required).
    if (options.retrievalSample !== false) {
      await step('retrieval-sample', async () => {
        const worker = await readWorkerStatus(context!.db).catch(() => null);
        report.summary.embeddingAvailable = Boolean(worker?.available);
        const config = readConfig(drillConfigEnv);
        const embedding = await (await import('../retrieval/embedding.js')).createEmbeddingService(config);
        const { registerRetrievalWorkers } = await import('../retrieval/indexWorker.js');
        const { JobService } = await import('../jobs/jobService.js');
        if (!embedding.status.available) return { skipped: 'embedder_unavailable' };
        // Run the index job synchronously for the seeded document (fake embedder only).
        const jobs = new JobService({ connectionString: appDbUrl, supervise: false, maxPool: 2 });
        await jobs.start();
        try {
          await registerRetrievalWorkers({ db: context!.db, blobStore: context!.blobStore, jobs, config, embedding, cancelPollMs: 25 });
          const { processDocumentIndexJob } = await import('../retrieval/indexWorker.js');
          const jobRow = (await context!.db.query<{ id: string; data: Record<string, unknown> }>(
            `SELECT id, data FROM pgboss.job WHERE name='document.index' AND data->>'workspaceId'=$1 ORDER BY created_on DESC LIMIT 1`, [workspace]).catch(() => ({ rows: [] as Array<{ id: string; data: Record<string, unknown> }> }))).rows[0];
          if (!jobRow) return { skipped: 'no_index_job' };
          await processDocumentIndexJob({ db: context!.db, blobStore: context!.blobStore, jobs, config, embedding, cancelPollMs: 25 },
            { id: jobRow.id, data: jobRow.data as any, retryCount: 0 });
          const chunks = await context!.db.query<{ n: string }>('SELECT count(*)::text AS n FROM document_chunks WHERE workspace_id=$1 AND document_id=$2', [workspace, 'doc-1']);
          const chunkCount = Number(chunks.rows[0]?.n);
          if (chunkCount === 0) throw new Error('index sample produced no chunks');
          // Retrieval sample through the same hybrid search used by the API (fake query vector).
          const { searchWorkspace } = await import('../retrieval/searchService.js');
          const query = '热力学平衡';
          const queryVector = (await embedding.embed([query]))[0]!;
          const hits = await searchWorkspace(context!.db, {
            workspaceId: workspace, query, scope: 'documents', limit: 5,
            queryVector, embeddingModel: embedding.status.model, embeddingVersion: embedding.status.version,
          });
          if (hits.total === 0) throw new Error('retrieval sample found no imported document');
          report.summary.retrievalSampleHits = hits.total;
          report.summary.embeddingAvailable = true;
          return { chunks: chunkCount, hits: hits.total };
        } finally { await jobs.stop(); }
      });
    } else {
      report.limitations.push('检索抽样已禁用（--no-retrieval-sample）。');
    }
    await context.blobStore.writable().catch(() => false);

    // --- Backup → restore into an isolated database + empty files dir; verify counts match.
    await step('backup-restore', async () => {
      const { spawn } = await import('node:child_process');
      const pgBin = process.env.LOGINOTE_PG_BIN;
      const runTool = (name: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> => new Promise((resolve, reject) => {
        const child = spawn(pgBin ? path.join(pgBin, name) : name, args, { env, stdio: ['ignore', 'ignore', 'ignore'] });
        child.once('error', () => reject(new Error(`missing ${name}`)));
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(`${name} failed`)));
      });
      const dbUrl = appDbUrl;
      const pgEnv: NodeJS.ProcessEnv = {};
      for (const key of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR']) if (process.env[key]) pgEnv[key] = process.env[key];
      // Phase 1 backup: only DATABASE_URL/LOGINOTE_FILES_DIR are needed; reuse the compiled entry to avoid a second implementation.
      const backupEntry = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'backup.js');
      const { existsSync } = await import('node:fs');
      const backupScript = existsSync(backupEntry) ? backupEntry : path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'backup.ts');
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [...(backupScript.endsWith('.ts') ? ['--import', 'tsx'] : []), backupScript, 'backup', backupPath], {
          env: { ...pgEnv, DATABASE_URL: dbUrl, LOGINOTE_FILES_DIR: filesDir, LOGINOTE_PG_BIN: pgBin ?? '', LOGINOTE_APP_VERSION: 'drill' },
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        child.stderr?.on('data', chunk => { stderr += String(chunk).slice(0, 200); });
        child.once('error', () => reject(new Error('backup tool unavailable')));
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(`backup failed (${code})`)));
      });
      const bytes = (await stat(backupPath)).size;
      report.summary.backupArchiveBytes = bytes;
      if (options.adminDatabaseUrl) {
        restoreScratch = await createScratchDatabase(assertDatabaseUrl(options.adminDatabaseUrl, '--admin-database-url'), appDbUrl, 'loginote_drill_restore');
      } else restoreDbUrl = assertDatabaseUrl(options.restoreDatabaseUrl, '--restore-database-url');
      await (await import('node:fs/promises')).mkdir(restoreFilesDir, { recursive: true, mode: 0o700 });
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [...(backupScript.endsWith('.ts') ? ['--import', 'tsx'] : []), backupScript, 'restore', backupPath], {
          env: {
            ...pgEnv, DATABASE_URL: dbUrl, LOGINOTE_FILES_DIR: filesDir,
            LOGINOTE_RESTORE_DATABASE_URL: restoreDbUrl ?? restoreScratch!.url, LOGINOTE_RESTORE_FILES_DIR: restoreFilesDir,
            LOGINOTE_PG_BIN: pgBin ?? '', LOGINOTE_APP_VERSION: 'drill',
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        child.stderr?.on('data', chunk => { stderr += String(chunk).slice(0, 200); });
        child.once('error', () => reject(new Error('restore tool unavailable')));
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(`restore failed (${code})`)));
      });
      // Compare source vs restored counts for the same workspace id (restore preserves ids).
      const restoredDb = createDatabase(restoreDbUrl ?? restoreScratch!.url);
      try {
        const restoredCounts = await databaseCounts(restoredDb, workspace);
        for (const [table, count] of Object.entries(sourceCounts)) {
          if ((restoredCounts[table] ?? 0) !== count) throw new Error(`restored ${table} count mismatch`);
        }
      } finally { await restoredDb.close(); }
      report.summary.restoreDatabaseVerified = true;
      void runTool; // tool availability is proven by the backup/restore exits above
      return { backupBytes: bytes };
    });

    // --- Workspace archive export → restore into a second isolated workspace (round-trip).
    // Same database/blob store as the import: workspace archives copy blobs from the configured
    // files dir, so a separate empty dir would report the imported blobs as missing.
    const restoreTargetUser = 'drill-archive@example.invalid';
    verifyContext = context;
    try {
      await step('archive-restore', async () => {
        await verifyContext!.db.transaction(async sql => {
          const userId = randomUUID();
          await sql.query("INSERT INTO users(id, email, email_normalized, display_name, role, status) VALUES($1,$2,$2,'归档','member','active')", [userId, restoreTargetUser]);
          await sql.query('INSERT INTO workspaces(owner_user_id, name) VALUES($1,$2)', [userId, '知识库']);
        });
        const exported = await exportWorkspaceArchive(verifyContext!, { user: ADMIN_EMAIL, output: workspaceArchivePath });
        if (exported.rows === 0) throw new Error('archive export produced no rows');
        const restored = await restoreWorkspaceArchive(verifyContext!, { archive: workspaceArchivePath, user: restoreTargetUser, mode: 'empty' });
        const target = await resolveTarget(verifyContext!.db, restoreTargetUser);
        const restoredCounts = await databaseCounts(verifyContext!.db, target.workspaceId);
        if (restoredCounts.notes !== sourceCounts.notes) throw new Error('archive restore note count mismatch');
        if (restoredCounts.generated_artifacts !== sourceCounts.generated_artifacts) throw new Error('archive restore artifact count mismatch');
        report.summary.archiveRestoredWorkspace = true;
        return { rows: restored.rows, blobs: restored.blobs };
      });
    } finally { verifyContext = undefined; } // context is closed by the cleanup below
    report.ok = report.steps.every(item => item.ok);
    return report;
  } catch {
    report.ok = false;
    return report;
  } finally {
    // Cleanup: close the import context, drop scratch databases (they may hold connections), remove temp root.
    if (context) { await closeCliContext(context).catch(() => undefined); }
    await restoreScratch?.drop().catch(() => undefined);
    await scratch?.drop().catch(() => undefined);

    if (removeWorkRoot) await rm(workRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Builds the env the CLI context/config expects, pointed at the drill's isolated database/files. */
function buildDrillEnv(databaseUrl: string, filesDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DATABASE_URL: databaseUrl,
    LOGINOTE_FILES_DIR: filesDir,
    LOGINOTE_PUBLIC_URL: 'http://localhost:8080',
    LOGINOTE_SESSION_SECRET: Buffer.alloc(32, 9).toString('base64'),
    LOGINOTE_EMBEDDER: 'fake',
    LOGINOTE_APP_VERSION: process.env.LOGINOTE_APP_VERSION ?? '0.1.0',
    LOGINOTE_BACKUP_DIR: path.join(path.dirname(filesDir), 'backups'),
  };
}

/** Opens a context from an explicit env instead of the process env (drill isolation). */
export async function openCliContextWith(env: NodeJS.ProcessEnv): Promise<CliContext> {
  const previous = { ...process.env };
  try {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, env);
    return await openCliContext();
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, previous);
  }
}

/**
 * F1/F8: step details are a compact, redacted summary. No DB URL credentials, no fixture note bodies
 * and no full import report are ever embedded (only counts, ids and booleans).
 */
function summarize(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return redactSensitiveDetail(value).slice(0, 200);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object') return redactSensitiveDetail(compactSummary(value as Record<string, unknown>));
  return 'done';
}

function compactSummary(value: Record<string, unknown>): string {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (['report', 'root', 'noteBodies', 'payload', 'content', 'databaseUrl', 'url'].includes(key)) continue;
    if (typeof item === 'number' || typeof item === 'boolean' || typeof item === 'string') out[key] = item;
    else if (Array.isArray(item)) out[key] = item.length;
    else if (item && typeof item === 'object') out[key] = Object.keys(item as Record<string, unknown>).length;
  }
  return JSON.stringify(out).slice(0, 200);
}

/**
 * Removes database-URL userinfo (user + password before the host) and any URL query from detail
 * strings; the source deliberately avoids writing a literal credential-shaped example.
 */
export function redactSensitiveDetail(text: string): string {
  return text
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'@/]+:[^\s"'@/]+@[^\s"']*/giu, '[redacted-db-url]')
    .slice(0, 300);
}

async function main(): Promise<void> {
  const { command, options } = parseArgs(process.argv.slice(2), 'drill');
  if (command !== 'drill') throw new CliUsageError('入口仅支持 drill；请使用 cli/drill.js。');
  allowOptions(options, ['database-url', 'admin-database-url', 'restore-database-url', 'report', 'work-dir', 'no-retrieval-sample']);
  const reportPath = stringOption(options, 'report');
  const report = await runDrill({
    databaseUrl: stringOption(options, 'database-url'),
    adminDatabaseUrl: stringOption(options, 'admin-database-url'),
    restoreDatabaseUrl: stringOption(options, 'restore-database-url'),
    workDir: stringOption(options, 'work-dir'),
    retrievalSample: !boolOption(options, 'no-retrieval-sample'),
  });
  for (const step of report.steps) process.stdout.write(`${step.ok ? '✔' : '✖'} ${step.name}${step.detail ? ` (${step.detail})` : ''}\n`);
  process.stdout.write(`演练${report.ok ? '通过' : '未通过'}（模式 ${report.mode}）：笔记 ${report.summary.notes}，资料 ${report.summary.documents}，生成物 ${report.summary.artifacts}。\n`);
  for (const limitation of report.limitations) process.stdout.write(`限制: ${limitation}\n`);
  if (reportPath) await writeFile(reportPath, JSON.stringify(report, null, 2), { encoding: 'utf8', mode: 0o600 });
  if (!report.ok) process.exitCode = 1;
}

if (invokedDirectly(import.meta.url)) {
  main().catch(error => {
    if (error instanceof CliExit) return;
    process.stderr.write(`${error instanceof CliUsageError ? error.message : '演练失败：请检查隔离数据库、文件目录与 pg_dump/pg_restore 工具。'}\n`);
    process.exitCode = 1;
  });
}
