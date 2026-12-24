import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db.js';
import type { ApiConfig } from '../config.js';
import { ApiError } from '../errors.js';
import { parseSchema } from '../validation.js';
import { requireCsrf, requireSession, type SessionView } from '../auth/session.js';
import { runIdempotent, requireIdempotencyKey, type RateLimiter } from '../platform/operations.js';
import type { JobService } from '../jobs/jobService.js';
import type { ModelStatus } from '../retrieval/embedding.js';
import { searchWorkspace } from '../retrieval/searchService.js';
import type { QueryEmbeddingService } from '../retrieval/queryEmbedding.js';
import { DOCUMENT_INDEX_KIND, NOTE_INDEX_KIND, documentIndexQueueOptions } from '../retrieval/indexService.js';

export interface RetrievalRouteDeps {
  db: Database;
  config: ApiConfig;
  jobs: JobService;
  rateLimiter: RateLimiter;
  /** Query embedding via the worker request/response queue (fake in-process for tests). */
  queryEmbedding: QueryEmbeddingService;
  /** Best-effort model metadata (fake in-process / worker-reported). */
  modelStatus(): Promise<ModelStatus>;
  getSession(request: FastifyRequest): Promise<SessionView | null>;
}

const searchSchema = z.object({
  query: z.string().min(1).max(2000),
  scope: z.enum(['documents', 'notes', 'all']).default('documents'),
  documentIds: z.array(z.string().min(1).max(300)).max(100).optional(),
  noteIds: z.array(z.string().min(1).max(300)).max(100).optional(),
  limit: z.number().int().min(1).max(20).optional(),
}).strict();

const reindexSchema = z.object({ force: z.boolean().optional() }).strict();
const notesReindexSchema = z.object({ noteIds: z.array(z.string().min(1).max(300)).max(500).optional(), all: z.boolean().optional() }).strict();

/** Max active index jobs created per notes reindex response; the worker drains in batches. */
const NOTES_REINDEX_BATCH = 20;

async function validateIndexableIds(db: Database, workspaceId: string, table: 'documents' | 'notes', ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const result = await db.query<{ id: string }>(
    `SELECT id FROM ${table} WHERE workspace_id=$1 AND deleted_at IS NULL AND id = ANY($2::text[])`, [workspaceId, ids]);
  const valid = new Set(result.rows.map(row => row.id));
  const invalid = ids.filter(id => !valid.has(id));
  if (invalid.length > 0) {
    throw new ApiError(422, 'validation_failed', '部分检索范围不属于当前工作区。', false, undefined, {
      issues: invalid.slice(0, 20).map(id => ({ path: table === 'documents' ? 'documentIds' : 'noteIds', message: `不存在或无权访问：${id}` })),
    });
  }
}

function modelUnavailable(detail: string): ApiError {
  return new ApiError(503, 'index_model_unavailable', detail);
}

export function registerRetrievalRoutes(app: FastifyInstance, deps: RetrievalRouteDeps): void {
  const { db, config, jobs, rateLimiter, queryEmbedding } = deps;

  app.post('/api/v1/rag/search', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    await rateLimiter.consume(`rag-search:${view.userId}`, 60, 60_000);
    const body = parseSchema(searchSchema, request.body);
    if (body.scope === 'documents' && body.noteIds !== undefined) {
      throw new ApiError(400, 'invalid_request', 'scope=documents 时不能提供 noteIds。', false, undefined, { issues: [{ path: 'noteIds', message: '与 scope 不匹配' }] });
    }
    if (body.scope === 'notes' && body.documentIds !== undefined) {
      throw new ApiError(400, 'invalid_request', 'scope=notes 时不能提供 documentIds。', false, undefined, { issues: [{ path: 'documentIds', message: '与 scope 不匹配' }] });
    }
    if (body.documentIds !== undefined) await validateIndexableIds(db, view.workspaceId, 'documents', body.documentIds);
    if (body.noteIds !== undefined) await validateIndexableIds(db, view.workspaceId, 'notes', body.noteIds);
    let embedded;
    try {
      embedded = await queryEmbedding.embedQuery(body.query);
    } catch {
      // Any embedding failure (worker timeout, missing model, corrupt weights, embed throw) → clean 503.
      throw modelUnavailable('嵌入模型暂不可用，暂时无法检索。');
    }
    const outcome = await searchWorkspace(db, {
      workspaceId: view.workspaceId, query: body.query, scope: body.scope,
      documentIds: body.documentIds, noteIds: body.noteIds, limit: body.limit,
      queryVector: embedded.vector, embeddingModel: embedded.model, embeddingVersion: embedded.version,
    });
    return reply.send({ ok: true, value: { results: outcome.results, total: outcome.total, embeddingModel: embedded.model, embeddingVersion: embedded.version }, requestId: request.id });
  });

  app.post('/api/v1/documents/:id/reindex', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    await rateLimiter.consume(`documents:reindex:${view.userId}`, 30, 60_000);
    const { id } = request.params as { id: string };
    const body = request.body === undefined || request.body === null ? {} : parseSchema(reindexSchema, request.body);
    const key = requireIdempotencyKey(request.headers['idempotency-key']);
    // Idempotent replay: same key+body returns the stored 202 {job,jobId}; same key diff body 409.
    // The active-job check runs under a per-document advisory lock inside the transaction, so
    // concurrent different-key requests serialize: one creates the job, the rest get 409.
    const result = await runIdempotent(db, view.userId, key, 'documents.reindex', { documentId: id, force: Boolean(body.force) }, async sql => {
      await sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`loginote:doc-index:${view.workspaceId}:${id}`]);
      const doc = await sql.query<{ id: string; deleted_at: Date | null; sha256: string }>(
        `SELECT d.id, d.deleted_at, f.sha256 FROM documents d JOIN files f ON f.id=d.file_id
          WHERE d.workspace_id=$1 AND d.id=$2`, [view.workspaceId, id]);
      const row = doc.rows[0];
      if (!row || row.deleted_at) throw new ApiError(404, 'not_found', '资料不存在。');
      if (await jobs.hasActiveDocumentJob(view.workspaceId, id, DOCUMENT_INDEX_KIND)) {
        throw new ApiError(409, 'document_index_active', '该资料已有索引任务正在进行中。');
      }
      const model = await deps.modelStatus();
      if (!model.available) throw modelUnavailable('嵌入模型尚未预置，暂时无法建立索引。');
      const job = await jobs.createJob({
        userId: view.userId, workspaceId: view.workspaceId, kind: DOCUMENT_INDEX_KIND,
        payload: { documentId: id, sourceVersion: row.sha256, force: Boolean(body.force) },
        queueOptions: documentIndexQueueOptions(config.parseTimeoutMs),
      });
      return { jobId: job.id, job: await jobs.getJob(view.userId, job.id).catch(() => null) };
    });
    return reply.code(202).send({ ok: true, value: result, requestId: request.id });
  });

  app.get('/api/v1/documents/:id/index-status', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    const { id } = request.params as { id: string };
    const doc = await db.query<{ id: string; deleted_at: Date | null; sha256: string }>(
      `SELECT d.id, d.deleted_at, f.sha256 FROM documents d JOIN files f ON f.id=d.file_id
        WHERE d.workspace_id=$1 AND d.id=$2`, [view.workspaceId, id]);
    const row = doc.rows[0];
    if (!row || row.deleted_at) throw new ApiError(404, 'not_found', '资料不存在。');
    const chunks = await db.query<{ n: string; model: string | null; version: string | null; updated: Date | null }>(
      `SELECT count(*)::text AS n, min(embedding_model) AS model, min(embedding_version) AS version, max(created_at) AS updated
         FROM document_chunks WHERE workspace_id=$1 AND document_id=$2 AND source_version=$3`,
      [view.workspaceId, id, row.sha256]);
    const model = await deps.modelStatus();
    const stat = chunks.rows[0];
    const indexed = Number(stat?.n ?? 0);
    const currentModel = indexed > 0 && stat?.model === model.model && stat?.version === model.version;
    const jobView = (await jobs.latestDocumentJobs(view.workspaceId, [id], DOCUMENT_INDEX_KIND).catch(() => new Map())).get(id) ?? null;
    let status: 'not_indexed' | 'indexing' | 'indexed' | 'failed' | 'stale';
    if (jobView && (jobView.status === 'queued' || jobView.status === 'running')) status = 'indexing';
    else if (jobView && jobView.status === 'failed') status = 'failed';
    else if (indexed > 0 && currentModel) status = 'indexed';
    else if (indexed > 0) status = 'stale';
    else status = 'not_indexed';
    return reply.send({
      ok: true,
      value: {
        status,
        sourceVersion: row.sha256,
        chunkCount: indexed,
        embeddingModel: stat?.model ?? model.model,
        embeddingVersion: stat?.version ?? model.version,
        indexedAt: stat?.updated ? new Date(stat.updated).toISOString() : null,
        currentModel: model.model,
        currentVersion: model.version,
        jobId: jobView?.id ?? null,
        jobStatus: jobView?.status ?? null,
        jobProgress: jobView?.progress ?? null,
        ...(jobView?.error ? { error: jobView.error } : {}),
      },
      requestId: request.id,
    });
  });

  app.post('/api/v1/notes/reindex', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    await rateLimiter.consume(`notes:reindex:${view.userId}`, 30, 60_000);
    const body = parseSchema(notesReindexSchema, request.body ?? {});
    const key = requireIdempotencyKey(request.headers['idempotency-key']);
    const model = await deps.modelStatus();
    if (!model.available) throw modelUnavailable('嵌入模型尚未预置，暂时无法建立索引。');
    const result = await runIdempotent(db, view.userId, key, 'notes.reindex', { noteIds: body.all ? null : (body.noteIds ?? null), all: Boolean(body.all) }, async sql => {
      await sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`loginote:notes-index:${view.workspaceId}`]);
      let ids: string[];
      if (body.all) {
        // all=true covers every live note (projects included); no silent truncation.
        ids = (await sql.query<{ id: string }>(
          'SELECT id FROM notes WHERE workspace_id=$1 AND deleted_at IS NULL ORDER BY id', [view.workspaceId])).rows.map(row => row.id);
      } else if (body.noteIds && body.noteIds.length > 0) {
        await validateIndexableIds(db, view.workspaceId, 'notes', body.noteIds);
        ids = body.noteIds;
      } else {
        throw new ApiError(400, 'invalid_request', '请提供 noteIds 或 all=true。', false, undefined, { issues: [{ path: 'body', message: '缺少重建范围' }] });
      }
      // Queue in bounded batches per response so large workspaces are handled without silent truncation:
      // remaining notes are reported explicitly and a follow-up call (same idempotency key replays the first
      // batch; a new key continues) drains the rest. The worker processes each note independently.
      const batchIds = ids.slice(0, NOTES_REINDEX_BATCH);
      const jobIds: string[] = [];
      for (const noteId of batchIds) {
        const job = await jobs.createJob({
          userId: view.userId, workspaceId: view.workspaceId, kind: NOTE_INDEX_KIND,
          payload: { noteId, force: true },
        });
        jobIds.push(job.id);
      }
      return { jobIds, queued: jobIds.length, total: ids.length, remaining: Math.max(0, ids.length - batchIds.length), truncated: ids.length > batchIds.length };
    });
    return reply.code(202).send({ ok: true, value: result, requestId: request.id });
  });
}
