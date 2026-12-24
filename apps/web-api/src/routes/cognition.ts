import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db.js';
import { ApiError } from '../errors.js';
import { requireCsrf, requireSession, type SessionView } from '../auth/session.js';
import { parseSchema } from '../validation.js';
import { requireIdempotencyKey, runIdempotent, type RateLimiter } from '../platform/operations.js';
import { confirmCognition, loadCognition, parseChanges, previewCognition, type CognitionChange } from '../cognition/service.js';

export interface CognitionRouteDeps {
  db: Database;
  rateLimiter: RateLimiter;
  getSession(request: FastifyRequest): Promise<SessionView | null>;
}

const previewSchema = z.object({ changes: z.array(z.unknown()).min(1).max(200) }).strict();
const confirmSchema = z.object({
  candidateDigest: z.string().min(1).max(200),
  changes: z.array(z.unknown()).min(1).max(200),
  expectedRevisions: z.object({
    items: z.array(z.object({ id: z.string().min(1).max(300), revision: z.number().int().min(1) }).strict()).max(2000).optional(),
    relations: z.array(z.object({ id: z.string().min(1).max(300), revision: z.number().int().min(1) }).strict()).max(2000).optional(),
  }).strict(),
}).strict();

/** Phase 8 cognition read/preview/confirm endpoints (preview never writes; confirm is transactional + idempotent). */
export function registerCognitionRoutes(app: FastifyInstance, deps: CognitionRouteDeps): void {
  const { db, rateLimiter } = deps;

  app.get('/api/v1/cognition', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    const value = await loadCognition(db, view.workspaceId);
    return reply.send({ ok: true, value, requestId: request.id });
  });

  app.post('/api/v1/cognition/preview', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    await rateLimiter.consume(`cognition:preview:${view.userId}`, 60, 60_000);
    const body = parseSchema(previewSchema, request.body);
    const preview = await previewCognition(db, view.workspaceId, body.changes);
    return reply.send({ ok: true, value: preview, requestId: request.id });
  });

  app.post('/api/v1/cognition/confirm', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    await rateLimiter.consume(`cognition:confirm:${view.userId}`, 30, 60_000);
    requireIdempotencyKey(request.headers['idempotency-key']);
    const key = requireIdempotencyKey(request.headers['idempotency-key']);
    const body = parseSchema(confirmSchema, request.body);
    const changes = parseChanges(body.changes) as CognitionChange[];
    // Idempotency fingerprint includes the digest/revisions so a replayed key never applies a different change set.
    const expectedRevisions = { items: body.expectedRevisions.items ?? [], relations: body.expectedRevisions.relations ?? [] };
    const result = await runIdempotent(db, view.userId, key, 'cognition.confirm', {
      candidateDigest: body.candidateDigest, changes, expectedRevisions,
    }, async () => confirmCognition(db, view.workspaceId, {
      candidateDigest: body.candidateDigest, changes, expectedRevisions,
    }));
    return reply.send({ ok: true, value: result, requestId: request.id });
  });
}

export { ApiError };
