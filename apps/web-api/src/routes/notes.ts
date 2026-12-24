import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db.js';
import type { ApiConfig } from '../config.js';
import { ApiError } from '../errors.js';
import { runIdempotent, requireIdempotencyKey, type RateLimiter } from '../platform/operations.js';
import { applyDelta, readWorkspaceNotes } from '../notes/deltaService.js';
import { applyPersonalState, applyReadingPositions } from '../notes/personalState.js';
import { parseRestoreRequest, previewImport, restoreImport } from '../notes/importService.js';
import { exceedsJsonDepth } from '../notes/validation.js';
import type { UserStateService } from '../userState/service.js';
import type { JobService } from '../jobs/jobService.js';
import { NOTE_INDEX_KIND } from '../retrieval/indexService.js';
import { requireCsrf, requireSession, type SessionView } from '../auth/session.js';

export interface NotesRouteDeps {
  db: Database;
  config: ApiConfig;
  userState: UserStateService;
  rateLimiter: RateLimiter;
  clock: () => Date;
  /** Optional job service: when present, delta saves enqueue note.index asynchronously. */
  jobs?: JobService;
  getSession(request: FastifyRequest): Promise<SessionView | null>;
}

const IMPORT_MAX_NOTES = 10_000;

/** Rejects prototype-pollution keys anywhere in a parsed JSON payload. */
/** Enqueues note.index jobs for changed notes (async, best effort; deletes are cleaned by the worker). */
async function enqueueNoteIndex(jobs: JobService, view: SessionView, noteIds: string[]): Promise<void> {
  try {
    for (const noteId of noteIds.slice(0, 200)) {
      await jobs.createJob({ userId: view.userId, workspaceId: view.workspaceId, kind: NOTE_INDEX_KIND, payload: { noteId } });
    }
  } catch { /* indexing is derived data; a later reindex restores it */ }
}

function rejectUnsafeKeys(value: unknown, depth = 0): void {
  if (depth > 32) throw new ApiError(422, 'validation_failed', '备份内容嵌套过深。', false, undefined, { issues: [{ path: 'body', message: 'JSON 嵌套过深' }] });
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) { for (const item of value) rejectUnsafeKeys(item, depth + 1); return; }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new ApiError(422, 'validation_failed', '备份包含不支持的对象字段。', false, undefined, { issues: [{ path: 'body', message: '备份包含不支持的对象字段' }] });
    }
    rejectUnsafeKeys(item, depth + 1);
  }
}

export function registerNotesRoutes(app: FastifyInstance, deps: NotesRouteDeps): void {
  const { db, config, userState, rateLimiter, clock } = deps;

  /** Authenticated session for read endpoints. */
  async function requireUser(request: FastifyRequest): Promise<SessionView> {
    return requireSession(await deps.getSession(request));
  }
  /** Authenticated + CSRF for mutations (Origin is enforced globally for all /api/v1 non-GET). */
  async function requireWriter(request: FastifyRequest): Promise<SessionView> {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    return view;
  }
  /** Per-user write throttle for notes write paths (delta/personal/reading/import). */
  async function consumeWrite(view: SessionView, bucket: string, limit: number, windowMs = 60_000): Promise<void> {
    await rateLimiter.consume(`notes:${bucket}:${view.userId}`, limit, windowMs);
  }

  app.get('/api/v1/notes', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireUser(request);
    const { notes } = await readWorkspaceNotes(db, { userId: view.userId, workspaceId: view.workspaceId });
    const lifecycle = await userState.get(view.userId, view.workspaceId, 'knowledge_lifecycle');
    return reply.send({ ok: true, value: { notes, knowledgeLifecycle: lifecycle.value }, requestId: request.id });
  });

  app.get('/api/v1/notes/knowledge-lifecycle', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireUser(request);
    const lifecycle = await userState.get(view.userId, view.workspaceId, 'knowledge_lifecycle');
    return reply.send({ ok: true, value: lifecycle, requestId: request.id });
  });

  app.post('/api/v1/notes/delta', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireWriter(request);
    const key = requireIdempotencyKey(request.headers['idempotency-key']);
    await consumeWrite(view, 'delta', 240);
    const body = request.body;
    // Cheap iterative depth guard runs before idempotency fingerprinting/canonical JSON (which must never hit RangeError → 500).
    if (exceedsJsonDepth(body)) {
      throw new ApiError(422, 'validation_failed', '笔记增量内容嵌套过深。', false, undefined, { issues: [{ path: 'body', message: 'JSON 嵌套过深' }] });
    }
    let changedForIndex: string[] = [];
    const result = await runIdempotent(db, view.userId, key, 'notes.delta', body,
      sql => applyDelta(db, { userId: view.userId, workspaceId: view.workspaceId }, body, clock(), sql)
        .then(applied => {
          // Collect changed note ids inside the same transaction result; enqueue after commit.
          changedForIndex = [...new Set([
            ...applied.applied.upserts.map(entry => entry.id),
            ...applied.applied.removed.map(entry => entry.id),
          ])];
          return applied;
        }),
      { maxPayloadBytes: config.importMaxBytes });
    // Non-blocking note indexing: enqueue per changed note after the transaction committed.
    // Failure to enqueue never fails the save (documents/notes stay authoritative).
    if (deps.jobs && changedForIndex.length > 0) {
      void enqueueNoteIndex(deps.jobs, view, changedForIndex);
    }
    return reply.send({ ok: true, value: result, requestId: request.id });
  });

  app.post('/api/v1/notes/personal-state', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireWriter(request);
    await consumeWrite(view, 'personal-state', 300);
    const result = await applyPersonalState(db, { userId: view.userId, workspaceId: view.workspaceId }, request.body);
    return reply.send({ ok: true, value: result, requestId: request.id });
  });

  app.post('/api/v1/notes/reading-positions', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireWriter(request);
    await consumeWrite(view, 'reading-positions', 300);
    const result = await applyReadingPositions(db, { userId: view.userId, workspaceId: view.workspaceId }, request.body);
    return reply.send({ ok: true, value: result, requestId: request.id });
  });

  app.post('/api/v1/notes/import/preview', { bodyLimit: config.importMaxBytes }, async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireWriter(request);
    await consumeWrite(view, 'import', 30, 60_000);
    const body = request.body;
    if (!Array.isArray(body)) throw new ApiError(400, 'invalid_request', '备份内容必须是笔记数组。');
    if (body.length > IMPORT_MAX_NOTES) throw new ApiError(422, 'validation_failed', '备份需包含 1 至 10,000 篇笔记。', false, undefined, { issues: [{ path: 'notes', message: '备份需包含 1 至 10,000 篇笔记' }] });
    rejectUnsafeKeys(body);
    const result = await previewImport(db, { workspaceId: view.workspaceId }, body);
    return reply.send({ ok: true, value: result, requestId: request.id });
  });

  app.post('/api/v1/notes/import/restore', { bodyLimit: config.importMaxBytes }, async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireWriter(request);
    const key = requireIdempotencyKey(request.headers['idempotency-key']);
    await consumeWrite(view, 'import', 30, 60_000);
    const body = request.body;
    const parsed = parseRestoreRequest(body);
    rejectUnsafeKeys(parsed.notes);
    if (parsed.expected !== undefined) rejectUnsafeKeys(parsed.expected);
    const result = await runIdempotent(db, view.userId, key, 'notes.import.restore', body,
      sql => restoreImport(db, { userId: view.userId, workspaceId: view.workspaceId }, parsed, clock(), sql),
      { maxPayloadBytes: config.importMaxBytes });
    return reply.send({ ok: true, value: result, requestId: request.id });
  });
}
