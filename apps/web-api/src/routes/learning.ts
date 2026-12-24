import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db.js';
import type { ApiConfig } from '../config.js';
import { ApiError } from '../errors.js';
import { requireCsrf, requireSession, type SessionView } from '../auth/session.js';
import type { RateLimiter } from '../platform/operations.js';
import { appendEpisodes, appendLearningEvents } from '../learning/eventsService.js';
import { appendReviewRecords } from '../learning/reviewService.js';
import { listRows } from '../learning/repository.js';

export interface LearningRouteDeps {
  db: Database;
  config: ApiConfig;
  rateLimiter: RateLimiter;
  getSession(request: FastifyRequest): Promise<SessionView | null>;
}

/** Phase 8 append-only learning event endpoints (episodes, learning events, review records + DSR). */
export function registerLearningRoutes(app: FastifyInstance, deps: LearningRouteDeps): void {
  const { db, rateLimiter } = deps;

  app.post('/api/v1/learning/episodes', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    await rateLimiter.consume(`learning:episodes:${view.userId}`, 60, 60_000);
    const result = await appendEpisodes(db, { workspaceId: view.workspaceId, userId: view.userId }, request.body);
    return reply.send({ ok: true, value: result, requestId: request.id });
  });

  app.post('/api/v1/learning/events', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    await rateLimiter.consume(`learning:events:${view.userId}`, 60, 60_000);
    const result = await appendLearningEvents(db, { workspaceId: view.workspaceId, userId: view.userId }, request.body);
    return reply.send({ ok: true, value: result, requestId: request.id });
  });

  app.get('/api/v1/learning/episodes', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    const query = (request.query ?? {}) as Record<string, unknown>;
    if (Object.keys(query).some(key => !['since', 'limit'].includes(key))) throw new ApiError(400, 'invalid_request', '查询参数不被支持。');
    const since = typeof query.since === 'string' && Number.isFinite(Date.parse(query.since)) ? query.since : undefined;
    const limit = typeof query.limit === 'string' && /^\d+$/u.test(query.limit) ? Number(query.limit) : undefined;
    const episodes = await listRows(db, 'learning_episodes', view.workspaceId, view.userId, { since, limit });
    return reply.send({ ok: true, value: { episodes }, requestId: request.id });
  });

  app.get('/api/v1/learning/events', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    const query = (request.query ?? {}) as Record<string, unknown>;
    if (Object.keys(query).some(key => !['since', 'limit', 'kind'].includes(key))) throw new ApiError(400, 'invalid_request', '查询参数不被支持。');
    const since = typeof query.since === 'string' && Number.isFinite(Date.parse(query.since)) ? query.since : undefined;
    const limit = typeof query.limit === 'string' && /^\d+$/.test(query.limit) ? Number(query.limit) : undefined;
    const events = await listRows(db, 'learning_events', view.workspaceId, view.userId, { since, limit });
    const filtered = typeof query.kind === 'string' ? events.filter(event => event.kind === query.kind) : events;
    return reply.send({ ok: true, value: { events: filtered }, requestId: request.id });
  });

  app.post('/api/v1/review/records', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    await rateLimiter.consume(`review:records:${view.userId}`, 60, 60_000);
    const result = await appendReviewRecords(db, { workspaceId: view.workspaceId, userId: view.userId }, request.body);
    return reply.send({ ok: true, value: result, requestId: request.id });
  });

  app.get('/api/v1/review/records', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    const query = (request.query ?? {}) as Record<string, unknown>;
    if (Object.keys(query).some(key => !['noteId', 'since', 'limit'].includes(key))) throw new ApiError(400, 'invalid_request', '查询参数不被支持。');
    const since = typeof query.since === 'string' && Number.isFinite(Date.parse(query.since)) ? query.since : undefined;
    const limit = typeof query.limit === 'string' && /^\d+$/u.test(query.limit) ? Number(query.limit) : undefined;
    const records = await listRows(db, 'review_records', view.workspaceId, view.userId, { since, limit });
    const filtered = typeof query.noteId === 'string' ? records.filter(record => record.noteId === query.noteId) : records;
    return reply.send({ ok: true, value: { records: filtered }, requestId: request.id });
  });
}
