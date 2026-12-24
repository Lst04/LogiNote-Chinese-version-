import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { ApiError, requireValue } from '../errors.js';
import type { SafeLogger } from '../log.js';

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface JobView {
  id: string;
  kind: string;
  status: JobStatus;
  progress: number;
  error?: string;
  errorCode?: string;
  resultRef?: string;
  /** Textbook jobs: generated reference could not be written back because the note changed mid-generation. */
  writeBackPending?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface JobData {
  userId: string;
  workspaceId: string;
  kind: string;
  progress?: number;
  resultRef?: string;
  error?: string;
  cancelRequested?: boolean;
  writeBackPending?: boolean;
  errorCode?: string;
  updatedAt?: string;
  documentId?: string;
  fileId?: string;
  [key: string]: unknown;
}

const PGBOSS_SCHEMA = 'pgboss';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isJobId(value: string): boolean { return UUID_PATTERN.test(value); }

/** Maps pg-boss job state to the public API status. `retry` waits in queue → queued. */
export function mapJobState(state: string): JobStatus {
  switch (state) {
    case 'active': return 'running';
    case 'completed': return 'succeeded';
    case 'failed': return 'failed';
    case 'cancelled': return 'cancelled';
    default: return 'queued';
  }
}

interface PgBossJobRow {
  id: string;
  name: string;
  state: string;
  data: JobData | null;
  created_on: Date;
  started_on: Date | null;
  completed_on: Date | null;
}

const safeErrorText = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  const text = value.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
  return text.length > 0 ? text : undefined;
};

function toView(row: PgBossJobRow): JobView {
  const data = (row.data && typeof row.data === 'object' ? row.data : {}) as JobData;
  const status = mapJobState(row.state);
  const progress = typeof data.progress === 'number' && Number.isFinite(data.progress) ? Math.max(0, Math.min(100, Math.round(data.progress))) : (status === 'succeeded' ? 100 : 0);
  const error = status === 'failed' ? safeErrorText(data.error) ?? '任务执行失败。' : undefined;
  const resultRef = typeof data.resultRef === 'string' && data.resultRef.length > 0 && data.resultRef.length <= 500 ? data.resultRef : undefined;
  const createdAt = new Date(row.created_on).toISOString();
  const updatedAt = typeof data.updatedAt === 'string' && !Number.isNaN(Date.parse(data.updatedAt))
    ? new Date(data.updatedAt).toISOString()
    : new Date(row.completed_on ?? row.started_on ?? row.created_on).toISOString();
  const errorCode = status === 'failed' && typeof data.errorCode === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(data.errorCode) ? data.errorCode : undefined;
  return {
    id: row.id, kind: row.name, status, progress,
    ...(error ? { error } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(resultRef ? { resultRef } : {}),
    ...(status !== 'failed' && status !== 'cancelled' && data.writeBackPending === true ? { writeBackPending: true } : {}),
    createdAt, updatedAt,
  };
}

export interface JobServiceOptions {
  connectionString: string;
  log?: SafeLogger;
  /** When false, skip pg-boss background supervision/scheduling (tests / api process). */
  supervise?: boolean;
  maxPool?: number;
}

/**
 * JobService wraps pg-boss (schema `pgboss`) for long-running business jobs
 * introduced in later phases. Job metadata (userId/workspaceId/kind/progress/
 * resultRef/error/cancelRequested) lives in the pg-boss job `data`; ownership
 * is enforced on every query by matching `data->>'userId'`.
 */
export class JobService {
  readonly pool: pg.Pool;
  private readonly boss: PgBoss;
  private started = false;
  private startPromise: Promise<void> | undefined;
  private readonly queues = new Set<string>();
  private readonly log?: SafeLogger;

  constructor(private readonly options: JobServiceOptions) {
    this.log = options.log;
    this.pool = new pg.Pool({ connectionString: options.connectionString, max: options.maxPool ?? 3, connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000 });
    this.pool.on('error', () => { this.log?.({ event: 'jobs_pool_error' }); });
    this.boss = new PgBoss({
      connectionString: options.connectionString,
      schema: PGBOSS_SCHEMA,
      max: 3,
      supervise: options.supervise ?? true,
      schedule: false,
      migrate: true,
      createSchema: true,
      application_name: 'loginote-web-jobs',
      // Avoid noisy background spans/metrics in this self-hosted setup.
      openTelemetry: { enabled: false },
    });
    this.boss.on('error', () => { this.log?.({ event: 'jobs_error' }); });
  }

  /** Starts pg-boss (creates/updates the `pgboss` schema via its migrations) and marks jobs ready. Idempotent. */
  async start(): Promise<void> {
    if (this.started) return;
    if (!this.startPromise) {
      this.startPromise = this.boss.start().then(() => { this.started = true; }).catch(error => { this.startPromise = undefined; throw error; });
    }
    await this.startPromise;
  }

  /** Lazily ensures pg-boss is started before the first job operation. */
  private async ready(): Promise<void> {
    if (!this.started) await this.start();
  }

  async stop(): Promise<void> {
    try { if (this.started) await this.boss.stop({ graceful: false }); } catch { /* already stopped */ }
    this.started = false;
    this.startPromise = undefined;
    await this.pool.end().catch(() => undefined);
  }

  /** Creates the pg-boss queue table for a job kind (idempotent). */
  async ensureQueue(kind: string, options: { retryLimit?: number; expireInSeconds?: number; retryDelay?: number; retryBackoff?: boolean } = {}): Promise<void> {
    requireValue(/^[a-z][a-z0-9._-]{0,79}$/.test(kind), 400, 'invalid_request', '任务类型无效。');
    await this.ready();
    if (this.queues.has(kind)) return;
    try {
      await this.boss.createQueue(kind, {
        retryLimit: options.retryLimit ?? 0,
        retryDelay: options.retryDelay,
        retryBackoff: options.retryBackoff,
        expireInSeconds: options.expireInSeconds ?? 3600,
        retentionSeconds: 7 * 86_400,
        deleteAfterSeconds: 7 * 86_400,
      });
      // Ensure existing queues pick up updated retry/expiry settings on restart.
      await this.boss.updateQueue(kind, {
        retryLimit: options.retryLimit ?? 0,
        ...(options.retryDelay !== undefined ? { retryDelay: options.retryDelay } : {}),
        ...(options.retryBackoff !== undefined ? { retryBackoff: options.retryBackoff } : {}),
        expireInSeconds: options.expireInSeconds ?? 3600,
      }).catch(() => undefined);
    } catch (error) {
      // Concurrent createQueue on the same queue can race; verify the queue exists instead of failing.
      const existing = await this.boss.getQueue(kind).catch(() => null);
      if (!existing) throw error;
    }
    this.queues.add(kind);
  }

  /** Enqueues a job owned by (userId, workspaceId). Returns the job id. */
  async createJob(input: {
    userId: string; workspaceId: string; kind: string; payload?: Record<string, unknown>; singletonKey?: string;
    queueOptions?: { retryLimit?: number; retryDelay?: number; retryBackoff?: boolean; expireInSeconds?: number };
  }): Promise<{ id: string; status: JobStatus }> {
    await this.ensureQueue(input.kind, input.queueOptions);
    const data: JobData = { ...(input.payload ?? {}), userId: input.userId, workspaceId: input.workspaceId, kind: input.kind, progress: 0 };
    const id = await this.boss.send(input.kind, data, input.singletonKey ? { singletonKey: input.singletonKey } : undefined);
    if (!id) {
      // singletonKey dedupe returned no new job; resolve the existing job id by singleton key.
      const existing = await this.pool.query<{ id: string }>(
        'SELECT id FROM pgboss.job WHERE name=$1 AND data->>\'userId\'=$2 AND singleton_key=$3 ORDER BY created_on DESC LIMIT 1',
        [input.kind, input.userId, input.singletonKey]);
      if (existing.rows[0]) return { id: existing.rows[0].id, status: 'queued' };
      throw new ApiError(500, 'internal_error', '任务创建失败，请稍后重试。', true);
    }
    return { id, status: 'queued' };
  }

  /** Fetches a job only if it belongs to the caller (otherwise 404 job_not_found). */
  async getJob(userId: string, jobId: string): Promise<JobView> {
    if (!isJobId(jobId)) throw new ApiError(404, 'job_not_found', '任务不存在。');
    await this.ready();
    const result = await this.pool.query<PgBossJobRow>(
      "SELECT id, name, state, data, created_on, started_on, completed_on FROM pgboss.job WHERE id=$1 AND data->>'userId'=$2", [jobId, userId]);
    const row = result.rows[0];
    if (!row) throw new ApiError(404, 'job_not_found', '任务不存在。');
    return toView(row);
  }

  /**
   * Requests cancellation of a job owned by the caller. queued/retry jobs are
   * cancelled immediately; running jobs get a cooperative `cancelRequested`
   * flag in job data (the worker checks it at checkpoints). Succeeded/failed/
   * cancelled jobs are not cancellable (409).
   */
  async cancelJob(userId: string, jobId: string): Promise<{ status: 'cancel_requested' | 'cancelled' }> {
    if (!isJobId(jobId)) throw new ApiError(404, 'job_not_found', '任务不存在。');
    await this.ready();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const selected = await client.query<PgBossJobRow>(
        "SELECT id, name, state, data, created_on, started_on, completed_on FROM pgboss.job WHERE id=$1 AND data->>'userId'=$2 FOR UPDATE", [jobId, userId]);
      const row = selected.rows[0];
      if (!row) throw new ApiError(404, 'job_not_found', '任务不存在。');
      const status = mapJobState(row.state);
      if (status === 'cancelled' || status === 'succeeded' || status === 'failed') {
        throw new ApiError(409, 'invalid_account_state', '任务已结束，无法取消。');
      }
      const data: JobData = { ...((row.data && typeof row.data === 'object' ? row.data : {}) as JobData), cancelRequested: true };
      if (status === 'queued') {
        await client.query("UPDATE pgboss.job SET state='cancelled', completed_on=now(), data=$2::jsonb WHERE id=$1", [jobId, JSON.stringify(data)]);
        // Keep the document status in sync when a queued parse job is cancelled before a worker picks it up.
        if (row.name === 'document.parse' && typeof data.workspaceId === 'string' && typeof data.documentId === 'string') {
          await client.query(
            "UPDATE documents SET status='cancelled', error=NULL, updated_at=now() WHERE workspace_id=$1 AND id=$2 AND deleted_at IS NULL",
            [data.workspaceId, data.documentId]);
        }
        await client.query('COMMIT');
        return { status: 'cancelled' };
      }
      // Running: cooperative cancellation flag read by the worker at checkpoints.
      await client.query('UPDATE pgboss.job SET data=$2::jsonb WHERE id=$1', [jobId, JSON.stringify(data)]);
      await client.query('COMMIT');
      return { status: 'cancel_requested' };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* connection lost */ }
      throw error;
    } finally {
      client.release();
    }
  }

  /** Worker helper: checks the cooperative cancel flag on the current job record. */
  async isCancelRequested(jobId: string): Promise<boolean> {
    await this.ready();
    const result = await this.pool.query<{ requested: boolean | null }>(
      "SELECT (data->>'cancelRequested')::boolean AS requested FROM pgboss.job WHERE id=$1", [jobId]);
    return Boolean(result.rows[0]?.requested);
  }

  /** Worker helper: updates progress (monotonic non-decreasing 0..100) / resultRef / error on a job's data. */
  async updateProgress(jobId: string, update: { progress?: number; resultRef?: string; error?: string | null; writeBackPending?: boolean; errorCode?: string | null }): Promise<void> {
    await this.ready();
    const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
    const nextProgress = update.progress === undefined ? null : Math.max(0, Math.min(100, Math.round(update.progress)));
    if (update.resultRef !== undefined) patch.resultRef = update.resultRef;
    if (update.error !== undefined) patch.error = update.error;
    if (update.writeBackPending !== undefined) patch.writeBackPending = update.writeBackPending;
    if (update.errorCode !== undefined) patch.errorCode = update.errorCode;
    await this.pool.query(
      `UPDATE pgboss.job SET data = (data || $2::jsonb)
       || CASE WHEN $3::int IS NULL THEN '{}'::jsonb
               ELSE jsonb_build_object('progress', GREATEST(COALESCE(NULLIF(data->>'progress','')::int, 0), $3::int)) END
       WHERE id=$1`,
      [jobId, JSON.stringify(patch), nextProgress]);
  }

  /**
   * Worker helper for request/response queues: registers a handler that returns a
   * per-job output object stored in `pgboss.job.output` on completion.
   */
  async workWithOutput(kind: string, handler: (job: { id: string; data: JobData; retryCount: number }) => Promise<Record<string, unknown>>): Promise<void> {
    await this.ready();
    await this.ensureQueue(kind, { retryLimit: 0, expireInSeconds: 60 });
    await this.boss.work(kind, { pollingIntervalSeconds: 0.5, batchSize: 1, perJobResults: true }, async (jobs: any[]) => {
      const results: Array<{ id: string; status: 'completed' | 'failed'; output?: Record<string, unknown> }> = [];
      for (const job of jobs) {
        try {
          const output = await handler({ id: job.id, data: job.data as JobData, retryCount: typeof job.retryCount === 'number' ? job.retryCount : 0 });
          results.push({ id: job.id, status: 'completed', output });
        } catch {
          results.push({ id: job.id, status: 'failed' });
        }
      }
      return results;
    });
  }

  /** Sends a job and returns its id (direct pg-boss send for internal request/response queues). */
  async sendJob(kind: string, data: Record<string, unknown>, options: { expireInSeconds?: number } = {}): Promise<string> {
    await this.ready();
    await this.ensureQueue(kind, { retryLimit: 0, expireInSeconds: options.expireInSeconds ?? 60 });
    const id = await this.boss.send(kind, data, { expireInSeconds: options.expireInSeconds ?? 60 });
    if (!id) throw new ApiError(500, 'internal_error', '任务创建失败，请稍后重试。', true);
    return id;
  }

  /** Polls a job's stored output until completed; returns null on failure/timeout. */
  async waitForJobOutput(jobId: string, timeoutMs: number): Promise<{ output: Record<string, unknown> | null; state: string }> {
    await this.ready();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const row = await this.pool.query<{ state: string; output: Record<string, unknown> | null }>(
        'SELECT state, output FROM pgboss.job WHERE id=$1', [jobId]);
      const record = row.rows[0];
      if (!record) return { output: null, state: 'missing' };
      if (record.state === 'completed') return { output: record.output ?? {}, state: record.state };
      if (record.state === 'failed' || record.state === 'cancelled') return { output: null, state: record.state };
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return { output: null, state: 'timeout' };
  }

  /** Removes an internal request/response job row (any state, e.g. abandoned while still queued). */
  async deleteJob(jobId: string): Promise<void> {
    await this.ready();
    // Transient internal queues are not audit records; an abandoned timed-out job may still be `created`.
    await this.pool.query('DELETE FROM pgboss.job WHERE id=$1', [jobId]).catch(() => undefined);
  }

  /** Registers a worker for a queue (Phase 5+ uses this; tests can too). */
  async work(kind: string, handler: (job: { id: string; data: JobData; retryCount: number }) => Promise<unknown>): Promise<void> {
    await this.ready();
    await this.ensureQueue(kind);
    await this.boss.work(kind, { pollingIntervalSeconds: 1, batchSize: 1 }, async (jobs) => {
      for (const job of jobs) {
        await handler({ id: job.id, data: job.data as JobData, retryCount: typeof (job as { retryCount?: number }).retryCount === 'number' ? (job as { retryCount: number }).retryCount : 0 });
      }
    });
  }

  /** Ensures the pgboss schema exists before raw SQL against pgboss.job (e.g. request/response queries). */
  async ensureReady(): Promise<void> { await this.ready(); }

  /** Latest job view per document id for a kind (default `document.parse`, used for DocumentDto.parseJobId). */
  async latestDocumentJobs(workspaceId: string, documentIds: readonly string[], kind = 'document.parse'): Promise<Map<string, JobView>> {
    const map = new Map<string, JobView>();
    if (documentIds.length === 0) return map;
    await this.ready();
    const result = await this.pool.query<PgBossJobRow & { document_id: string }>(
      `SELECT DISTINCT ON (data->>'documentId') id, name, state, data, created_on, started_on, completed_on, data->>'documentId' AS document_id
       FROM pgboss.job
       WHERE name=$3 AND data->>'workspaceId'=$1 AND data->>'documentId' = ANY($2::text[])
       ORDER BY data->>'documentId', created_on DESC`,
      [workspaceId, [...documentIds], kind]);
    for (const row of result.rows) map.set(row.document_id, toView(row));
    return map;
  }

  /** Co-operative cancel of every queued/running parse job for a document (used on document soft delete). */
  async cancelDocumentJobs(workspaceId: string, documentId: string): Promise<number> {
    await this.ready();
    const rows = await this.pool.query<{ id: string; state: string; data: JobData | null }>(
      `SELECT id, state, data FROM pgboss.job
       WHERE name='document.parse' AND data->>'workspaceId'=$1 AND data->>'documentId'=$2
         AND state IN ('created','retry','active')`,
      [workspaceId, documentId]);
    let changed = 0;
    for (const row of rows.rows) {
      const data = { ...((row.data && typeof row.data === 'object' ? row.data : {}) as JobData), cancelRequested: true };
      if (row.state === 'active') {
        await this.pool.query("UPDATE pgboss.job SET data=$2::jsonb WHERE id=$1", [row.id, JSON.stringify(data)]);
      } else {
        await this.pool.query("UPDATE pgboss.job SET state='cancelled', completed_on=now(), data=$2::jsonb WHERE id=$1", [row.id, JSON.stringify(data)]);
      }
      changed += 1;
    }
    return changed;
  }

  /** True when the document has a queued/running job of `kind` (default `document.parse`). */
  async hasActiveDocumentJob(workspaceId: string, documentId: string, kind = 'document.parse'): Promise<boolean> {
    await this.ready();
    const result = await this.pool.query<{ found: number }>(
      `SELECT 1 AS found FROM pgboss.job
       WHERE name=$3 AND data->>'workspaceId'=$1 AND data->>'documentId'=$2
         AND state IN ('created','retry','active') LIMIT 1`,
      [workspaceId, documentId, kind]);
    return result.rows.length > 0;
  }

  /** Marks an active job cancelled in pg-boss (worker calls this when cooperative cancel is observed). */
  async cancelActiveJob(kind: string, jobId: string): Promise<void> {
    await this.ready();
    try { await this.boss.cancel(kind, jobId); } catch { /* job may already be terminal/expired */ }
  }

  /**
   * Terminally fails an active job without consuming pg-boss retries (used for
   * non-retryable conditions discovered by a worker, e.g. monthly quota
   * exhaustion or invalid workflow input). The worker returns normally after
   * calling this; pg-boss `complete()` only transitions `active` rows, so the
   * job stays `failed` with the safe error stored in job data.
   */
  async failActiveJob(kind: string, jobId: string, input: { error?: string; errorCode?: string } = {}): Promise<void> {
    await this.ready();
    const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
    if (input.error !== undefined) patch.error = input.error;
    if (input.errorCode !== undefined) patch.errorCode = input.errorCode;
    await this.pool.query(
      `UPDATE pgboss.job SET state='failed', completed_on=now(), data = data || $3::jsonb
       WHERE name=$1 AND id=$2 AND state='active'`,
      [kind, jobId, JSON.stringify(patch)]).catch(() => undefined);
  }

  /** Test helper: direct read of raw pg-boss job row for diagnostics/restart simulations. */
  async rawJobState(jobId: string): Promise<{ state: string; data: JobData } | null> {
    await this.ready();
    const result = await this.pool.query<{ state: string; data: JobData | null }>('SELECT state, data FROM pgboss.job WHERE id=$1', [jobId]);
    const row = result.rows[0];
    return row ? { state: row.state, data: (row.data ?? {}) as JobData } : null;
  }
}

export const JOB_POOL_SCHEMA = PGBOSS_SCHEMA;
