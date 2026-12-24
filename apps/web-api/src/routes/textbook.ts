import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db.js';
import type { LocalBlobStore } from '../storage/blobStore.js';
import type { ApiConfig } from '../config.js';
import { ApiError } from '../errors.js';
import { parseSchema } from '../validation.js';
import { requireCsrf, requireSession, type SessionView } from '../auth/session.js';
import { requireIdempotencyKey, runIdempotent, type RateLimiter } from '../platform/operations.js';
import { assertMonthlyQuotaAvailable } from '../ai/usage.js';
import type { JobService, JobView } from '../jobs/jobService.js';
import { getNoteForTextbook, mergeTextbookReference } from '../textbook/noteWriteBack.js';
import { patchArtifactPayloadFlags } from '../textbook/artifactFlags.js';
import { getArtifact } from '../artifacts/repository.js';
import { PROGRESSIVE_JOB_KIND, TEXTBOOK_JOB_KIND } from '../textbook/pipeline.js';

export interface TextbookRouteDeps {
  db: Database;
  config: ApiConfig;
  jobs: JobService;
  rateLimiter: RateLimiter;
  storage: LocalBlobStore;
  clock?: () => Date;
  getSession(request: FastifyRequest): Promise<SessionView | null>;
}

const textbookCreateSchema = z.object({
  projectNoteId: z.string().min(1).max(300),
  sourceDocumentIds: z.array(z.string().min(1).max(300)).max(8).optional(),
  goal: z.string().max(4000).optional(),
  chapterCount: z.number().int().min(1).max(6).optional(),
}).strict();

const progressiveCreateSchema = z.object({
  projectNoteId: z.string().min(1).max(300),
  sourceDocumentIds: z.array(z.string().min(1).max(300)).max(8).optional(),
  goal: z.string().max(4000).optional(),
  pageCount: z.number().int().min(1).max(4).optional(),
  resume: z.boolean().optional(),
}).strict();

const stopSchema = z.object({}).strict();

async function validateSources(db: { query<R = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: R[]; rowCount: number | null }> }, workspaceId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const rows = await db.query<{ id: string }>(
    'SELECT id FROM documents WHERE workspace_id=$1 AND deleted_at IS NULL AND id = ANY($2::text[])', [workspaceId, ids]);
  const valid = new Set(rows.rows.map(row => row.id));
  const invalid = ids.filter(id => !valid.has(id));
  if (invalid.length) {
    throw new ApiError(422, 'validation_failed', '部分来源资料不存在或无权访问。', false, undefined, {
      issues: invalid.slice(0, 20).map(id => ({ path: 'sourceDocumentIds', message: `不存在或无权访问：${id}` })),
    });
  }
}

function summarizeJob(job: JobView): Record<string, unknown> {
  return { jobId: job.id, kind: job.kind, status: job.status, progress: job.progress, updatedAt: job.updatedAt, ...(job.error ? { error: job.error } : {}), ...(job.errorCode ? { errorCode: job.errorCode } : {}), ...(job.writeBackPending ? { writeBackPending: true } : {}), ...(job.resultRef ? { resultRef: job.resultRef } : {}) };
}

async function activeJobForNote(jobs: JobService, workspaceId: string, projectNoteId: string, kind: string): Promise<JobView | null> {
  await jobs.ensureReady();
  const rows = await jobs.pool.query<{ id: string; state: string; data: Record<string, unknown>; created_on: Date; started_on: Date | null; completed_on: Date | null }>(
    `SELECT id, state, data, created_on, started_on, completed_on FROM pgboss.job
      WHERE name=$3 AND data->>'workspaceId'=$1 AND data->>'projectNoteId'=$2 AND state IN ('created','retry','active')
      ORDER BY created_on DESC LIMIT 1`, [workspaceId, projectNoteId, kind]);
  const row = rows.rows[0];
  if (!row) return null;
  const data = row.data ?? {};
  const status = row.state === 'active' ? 'running' as const : 'queued' as const;
  return {
    id: row.id, kind, status,
    progress: typeof data.progress === 'number' ? data.progress : 0,
    createdAt: new Date(row.created_on).toISOString(),
    updatedAt: new Date(row.completed_on ?? row.started_on ?? row.created_on).toISOString(),
  };
}

/** True when the latest textbook artifact exists but was not written back (note edited mid-generation). */
async function latestTextbookPending(sql: { query<R = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: R[]; rowCount: number | null }> }, workspaceId: string, projectNoteId: string, reference: unknown): Promise<boolean> {
  const rows = await sql.query<{ id: string; write_back_pending: boolean | null; generation_job_id: string | null }>(
    `SELECT id, (payload->>'writeBackPending')::boolean AS write_back_pending, payload->>'generationJobId' AS generation_job_id FROM generated_artifacts
      WHERE workspace_id=$1 AND kind='textbook' AND note_id=$2 ORDER BY created_at DESC LIMIT 1`,
    [workspaceId, projectNoteId]);
  const latest = rows.rows[0];
  if (!latest) return false;
  if (latest.write_back_pending === true) return true;
  const ref = reference && typeof reference === 'object' ? reference as { textbookId?: unknown; generationJobId?: unknown } : undefined;
  const referencedJob = typeof ref?.generationJobId === 'string' ? ref.generationJobId : typeof ref?.textbookId === 'string' ? ref.textbookId : null;
  if (latest.generation_job_id && referencedJob !== latest.generation_job_id) return true;
  return false;
}

/**
 * Textbook/progressive job endpoints. Jobs are created with an idempotency key and
 * are listed by project note; stopping delegates to the Phase 4 cooperative cancel
 * (queued jobs cancel immediately, running jobs stop at the next checkpoint).
 */
export function registerTextbookRoutes(app: FastifyInstance, deps: TextbookRouteDeps): void {
  const { db, jobs, rateLimiter } = deps;

  const createJob = async (kind: string, view: SessionView, request: FastifyRequest, body: { projectNoteId: string; sourceDocumentIds?: string[]; goal?: string; chapterCount?: number; pageCount?: number; resume?: boolean }) => {
    const key = requireIdempotencyKey(request.headers['idempotency-key']);
    const operation = kind === TEXTBOOK_JOB_KIND ? 'textbook.jobs.create' : 'progressive.courses.create';
    const fingerprintPayload = {
      kind, projectNoteId: body.projectNoteId, sourceDocumentIds: [...(body.sourceDocumentIds ?? [])].sort(),
      goal: body.goal ?? null, chapterCount: body.chapterCount ?? null, pageCount: body.pageCount ?? null,
      resume: body.resume ?? null,
    };
    return runIdempotent(db, view.userId, key, operation, fingerprintPayload, async sql => {
      const note = await getNoteForTextbook(sql, view.workspaceId, body.projectNoteId);
      if (!note) throw new ApiError(404, 'not_found', '项目笔记不存在。');
      if (body.sourceDocumentIds) await validateSources(sql, view.workspaceId, body.sourceDocumentIds);
      if (!deps.config.llm.available) throw new ApiError(503, 'llm_not_configured', '模型服务尚未配置。');
      // Monthly token quota pre-flight (per-user advisory lock inside): exhausted → 429 quota_exceeded (Retry-After).
      await assertMonthlyQuotaAvailable(sql, { userId: view.userId, quota: deps.config.llm.quota, now: (deps.clock ?? (() => new Date()))() });
      // Serialize single-flight creation per (workspace, note, kind) across concurrent requests/keys.
      await sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`loginote:textbook:${view.workspaceId}:${body.projectNoteId}:${kind}`]);
      const pending = kind === TEXTBOOK_JOB_KIND ? await latestTextbookPending(sql, view.workspaceId, body.projectNoteId, note.data?.textbook) : false;
      // Reuse an active job for the same note (single-flight per project).
      const existing = await activeJobForNote(jobs, view.workspaceId, body.projectNoteId, kind);
      if (existing) {
        return { job: existing, reused: true, artifactReady: Boolean(note.data?.textbook && kind === TEXTBOOK_JOB_KIND), hasPendingReference: pending };
      }
      const job = await jobs.createJob({
        userId: view.userId, workspaceId: view.workspaceId, kind,
        payload: {
          projectNoteId: body.projectNoteId,
          sourceDocumentIds: body.sourceDocumentIds ?? [],
          ...(body.goal ? { goal: body.goal } : {}),
          ...(body.chapterCount ? { chapterCount: body.chapterCount } : {}),
          ...(body.pageCount ? { pageCount: body.pageCount } : {}),
          ...(body.resume ? { resume: true } : {}),
        },
        queueOptions: { retryLimit: 1, retryDelay: 1, expireInSeconds: 3600 },
      });
      const jobView = await jobs.getJob(view.userId, job.id).catch(() => null) ?? {
        id: job.id, kind, status: 'queued' as const, progress: 0,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      };
      return { job: jobView, reused: false, artifactReady: Boolean(note.data?.textbook && kind === TEXTBOOK_JOB_KIND), hasPendingReference: pending };
    }, {
      // Same key replay refreshes the stored job snapshot so status/progress stay current.
      validateReplay: async stored => {
        const value = stored as { job?: JobView; reused?: boolean; artifactReady?: boolean; hasPendingReference?: boolean };
        const jobId = value?.job?.id;
        if (!jobId) return stored;
        try {
          const fresh = await jobs.getJob(view.userId, jobId);
          return { ...value, job: fresh };
        } catch { return stored; }
      },
    });
  };

  app.post('/api/v1/textbook/jobs', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    await rateLimiter.consume(`textbook:create:${view.userId}`, 10, 60_000);
    const body = parseSchema(textbookCreateSchema, request.body);
    const result = await createJob(TEXTBOOK_JOB_KIND, view, request, body);
    return reply.code(result.reused ? 200 : 202).send({ ok: true, value: result, requestId: request.id });
  });

  app.get('/api/v1/textbook/jobs', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    const query = (request.query ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(query)) if (!['projectNoteId'].includes(key)) throw new ApiError(400, 'invalid_request', '查询参数不被支持。');
    if (typeof query.projectNoteId !== 'string' || !query.projectNoteId || query.projectNoteId.length > 300) {
      throw new ApiError(400, 'invalid_request', 'projectNoteId 参数必填。');
    }
    const note = await getNoteForTextbook(db, view.workspaceId, query.projectNoteId);
    if (!note) throw new ApiError(404, 'not_found', '项目笔记不存在。');
    await jobs.ensureReady();
    const result = await jobs.pool.query<{ id: string; name: string; state: string; data: Record<string, unknown>; created_on: Date; started_on: Date | null; completed_on: Date | null }>(
      `SELECT id, name, state, data, created_on, started_on, completed_on FROM pgboss.job
        WHERE name=$3 AND data->>'workspaceId'=$1 AND data->>'projectNoteId'=$2
        ORDER BY created_on DESC LIMIT 20`, [view.workspaceId, query.projectNoteId, TEXTBOOK_JOB_KIND]);
    const jobsList = result.rows.map(row => {
      const status = row.state === 'active' ? 'running' : row.state === 'completed' ? 'succeeded' : row.state === 'failed' ? 'failed' : row.state === 'cancelled' ? 'cancelled' : 'queued';
      return {
        jobId: row.id, kind: TEXTBOOK_JOB_KIND, status,
        progress: typeof row.data?.progress === 'number' ? row.data.progress : 0,
        updatedAt: new Date(row.completed_on ?? row.started_on ?? row.created_on).toISOString(),
        ...(row.data?.cancelRequested === true ? { cancelRequested: true } : {}),
        ...(status === 'failed' && typeof row.data?.errorCode === 'string' ? { errorCode: row.data.errorCode } : {}),
        ...(status !== 'failed' && status !== 'cancelled' && row.data?.writeBackPending === true ? { writeBackPending: true } : {}),
        ...(typeof row.data?.error === 'string' ? { error: row.data.error } : {}),
        ...(typeof row.data?.resultRef === 'string' ? { resultRef: row.data.resultRef } : {}),
      };
    });
    const hasPendingReference = await latestTextbookPending(db, view.workspaceId, query.projectNoteId, note.data?.textbook);
    return reply.send({ ok: true, value: { jobs: jobsList, artifactReady: Boolean(note.data?.textbook), hasPendingReference, writeBackPending: hasPendingReference }, requestId: request.id });
  });

  app.post('/api/v1/textbook/jobs/:id/stop', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    const { id } = request.params as { id: string };
    parseSchema(stopSchema, request.body ?? {});
    const result = await jobs.cancelJob(view.userId, id);
    return reply.send({ ok: true, value: result, requestId: request.id });
  });

  const mergeSchema = z.object({ expectedVersion: z.number().int().min(1).optional() }).strict();
  app.post('/api/v1/generated-artifacts/:id/merge-reference', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    await rateLimiter.consume(`textbook:merge-reference:${view.userId}`, 10, 60_000);
    const { id } = request.params as { id: string };
    const body = parseSchema(mergeSchema, request.body ?? {});
    const artifact = await getArtifact(db, view.workspaceId, id);
    if (!artifact || artifact.kind !== 'textbook') throw new ApiError(404, 'not_found', '生成物不存在。');
    const { artifactDto } = await import('../artifacts/repository.js');
    const dto = await artifactDto(db, deps.storage, artifact) as { payload?: Record<string, unknown> | null; note_id?: string | null };
    const payload = dto.payload && typeof dto.payload === 'object' ? dto.payload : {};
    const projectNoteId = typeof payload.projectNoteId === 'string' ? payload.projectNoteId : dto.note_id;
    if (!projectNoteId) throw new ApiError(404, 'not_found', '项目笔记不存在。');
    const note = await getNoteForTextbook(db, view.workspaceId, projectNoteId);
    if (!note) throw new ApiError(404, 'not_found', '项目笔记不存在。');
    const generationJobId = typeof payload.generationJobId === 'string' ? payload.generationJobId : artifact.id;
    // Idempotent no-op: the note already references this generation → do not bump its version again.
    const referenced = note.data.textbook && typeof note.data.textbook === 'object' ? note.data.textbook as Record<string, unknown> : undefined;
    if (referenced && (referenced.generationJobId === generationJobId || referenced.textbookId === generationJobId)) {
      return reply.send({ ok: true, value: { merged: true, noop: true, artifactId: artifact.id, projectNoteId, version: note.version }, requestId: request.id });
    }
    const chapters = Array.isArray(payload.chapters) ? payload.chapters as Array<{ id?: unknown; title?: unknown }> : [];
    const sources = Array.isArray(payload.sources) ? payload.sources as Array<{ sourceId?: unknown; title?: unknown; documentId?: unknown; version?: unknown }> : [];
    const result = await mergeTextbookReference(db, view.workspaceId, projectNoteId, {
      jobId: typeof payload.generationJobId === 'string' ? payload.generationJobId : artifact.id,
      artifactId: artifact.id,
      sourceVersion: artifact.source_version ?? '',
      title: typeof payload.title === 'string' ? payload.title : note.title,
      chapters: chapters.filter(chapter => typeof chapter.id === 'string' && typeof chapter.title === 'string').map(chapter => ({ id: chapter.id as string, title: chapter.title as string })),
      sources: sources.filter(source => typeof source.sourceId === 'string' && typeof source.title === 'string')
        .map(source => ({ sourceId: source.sourceId as string, title: source.title as string, documentId: typeof source.documentId === 'string' ? source.documentId : undefined, version: typeof source.version === 'string' ? source.version : undefined })),
    }, { expectedVersion: body.expectedVersion });
    if (result.versionConflict) {
      throw new ApiError(409, 'version_conflict', '笔记已被其他窗口更新，请重新载入后再合并。', false, undefined, {
        conflicts: [{ id: projectNoteId, expectedVersion: body.expectedVersion ?? null, currentVersion: result.version ?? null }],
      });
    }
    if (!result.merged) throw new ApiError(404, 'not_found', '项目笔记不存在。');
    await patchArtifactPayloadFlags(db, deps.storage, artifact.id, { writeBackPending: false, hasPendingReference: false });
    await db.query(
      `UPDATE pgboss.job SET data = data || '{"writeBackPending":false}'::jsonb
        WHERE name='textbook.generate' AND data->>'workspaceId'=$1 AND data->>'projectNoteId'=$2 AND data->>'writeBackPending'='true'`,
      [view.workspaceId, projectNoteId]).catch(() => undefined);
    return reply.send({ ok: true, value: { merged: true, artifactId: artifact.id, projectNoteId, version: result.version }, requestId: request.id });
  });

  app.post('/api/v1/progressive/courses', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    await rateLimiter.consume(`progressive:create:${view.userId}`, 10, 60_000);
    const body = parseSchema(progressiveCreateSchema, request.body);
    const result = await createJob(PROGRESSIVE_JOB_KIND, view, request, body);
    return reply.code(result.reused ? 200 : 202).send({ ok: true, value: result, requestId: request.id });
  });

  app.get('/api/v1/progressive/courses/:projectNoteId', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    const { projectNoteId } = request.params as { projectNoteId: string };
    const note = await getNoteForTextbook(db, view.workspaceId, projectNoteId);
    if (!note) throw new ApiError(404, 'not_found', '项目笔记不存在。');
    const progressRows = await db.query<{ data: Record<string, unknown> }>(
      'SELECT data FROM note_user_states WHERE workspace_id=$1 AND note_id=$2 AND user_id=$3',
      [view.workspaceId, projectNoteId, view.userId]);
    const progressRow = progressRows.rows[0];
    const courseRows = await db.query<{ id: string; source_version: string; payload: unknown; blob_sha256: string | null; updated_at: Date }>(
      `SELECT id, source_version, payload, blob_sha256, updated_at FROM generated_artifacts
        WHERE workspace_id=$1 AND kind='progressive_course' AND note_id=$2 ORDER BY created_at DESC LIMIT 1`,
      [view.workspaceId, projectNoteId]);
    const courseRow = courseRows.rows[0];
    const { artifactDto, getArtifact } = await import('../artifacts/repository.js');
    const courseFull = courseRow ? await getArtifact(db, view.workspaceId, courseRow.id) : null;
    const course = courseFull ? await artifactDto(db, deps.storage, courseFull) : null;
    // Only pages referenced by the current (latest) course artifact are returned; superseded pages from
    // earlier goals/generations stay stored but are not mixed into the current course view.
    const referencedIds: string[] = course && course.payload && typeof course.payload === 'object' && Array.isArray((course.payload as { pages?: unknown }).pages)
      ? ((course.payload as { pages: Array<{ artifactId?: unknown }> }).pages).map(page => page?.artifactId).filter((id): id is string => typeof id === 'string')
      : [];
    const pages: Array<Record<string, unknown>> = [];
    if (referencedIds.length > 0) {
      const byId = new Map<string, Record<string, unknown>>();
      for (const pageId of [...new Set(referencedIds)]) {
        const full = await getArtifact(db, view.workspaceId, pageId);
        if (full && full.kind === 'progressive_page' && full.note_id === projectNoteId) byId.set(full.id, await artifactDto(db, deps.storage, full) as unknown as Record<string, unknown>);
      }
      for (const pageId of referencedIds) {
        const page = byId.get(pageId);
        if (page) { pages.push(page); byId.delete(pageId); }
      }
    } else if (!course) {
      const pageRows = await db.query<{ id: string }>(
        `SELECT id FROM generated_artifacts WHERE workspace_id=$1 AND kind='progressive_page' AND note_id=$2 ORDER BY created_at ASC, id`,
        [view.workspaceId, projectNoteId]);
      for (const row of pageRows.rows) {
        const full = await getArtifact(db, view.workspaceId, row.id);
        if (full) pages.push(await artifactDto(db, deps.storage, full) as unknown as Record<string, unknown>);
      }
    }
    const job = await activeJobForNote(jobs, view.workspaceId, projectNoteId, PROGRESSIVE_JOB_KIND);
    return reply.send({ ok: true, value: {
      projectNoteId,
      courseArtifactId: courseRow?.id ?? null,
      courseSourceVersion: courseRow?.source_version ?? null,
      pageCount: pages.length,
      pageArtifactIds: pages.map(page => page.id as string),
      course,
      pages,
      progress: progressRow?.data?.progressiveProgress ?? null,
      job: job ? summarizeJob(job) : null,
    }, requestId: request.id });
  });
}
