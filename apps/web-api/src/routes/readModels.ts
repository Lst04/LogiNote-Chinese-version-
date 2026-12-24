import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db.js';
import { ApiError } from '../errors.js';
import { requireCsrf, requireSession, type SessionView } from '../auth/session.js';
import { masteryReadModel, profileReadModel, readModelContext } from '../learning/readModels.js';
import { getNoteForTextbook } from '../textbook/noteWriteBack.js';
import { readArtifactPayload, findArtifactRow } from '../documents/artifacts.js';
import type { LocalBlobStore } from '../storage/blobStore.js';

export interface ReadModelRouteDeps {
  db: Database;
  storage: LocalBlobStore;
  clock: () => Date;
  getSession(request: FastifyRequest): Promise<SessionView | null>;
}

/** Phase 8 profile/mastery read models (timezone-aware asOfDate; workspace-scoped). */
export function registerReadModelRoutes(app: FastifyInstance, deps: ReadModelRouteDeps): void {
  app.get('/api/v1/profile/read-model', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    const context = await readModelContext(deps.db, view.workspaceId, view.userId, deps.clock());
    const value = await profileReadModel(deps.db, context);
    return reply.send({ ok: true, value, requestId: request.id });
  });

  app.get('/api/v1/mastery/read-model', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    const query = (request.query ?? {}) as Record<string, unknown>;
    if (Object.keys(query).some(key => !['noteId'].includes(key))) throw new ApiError(400, 'invalid_request', '查询参数不被支持。');
    const noteId = typeof query.noteId === 'string' ? query.noteId : undefined;
    if (noteId !== undefined && (!noteId || noteId.length > 300)) throw new ApiError(400, 'invalid_request', 'noteId 参数无效。');
    if (noteId !== undefined) {
      const note = await getNoteForTextbook(deps.db, view.workspaceId, noteId);
      if (!note) throw new ApiError(404, 'not_found', '笔记不存在。');
    }
    const context = await readModelContext(deps.db, view.workspaceId, view.userId, deps.clock());
    const value = await masteryReadModel(deps.db, context, noteId);
    return reply.send({ ok: true, value, requestId: request.id });
  });

  // Mastery timeline write (the client stores the desktop-shaped timeline file; the server keeps
  // the latest published artifact, replacing its payload atomically).
  app.put('/api/v1/mastery/timeline', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (Object.keys(body).some(key => !['timeline', 'expectedVersion'].includes(key))) throw new ApiError(400, 'invalid_request', '请求包含不支持的字段。');
    const timeline = body.timeline as Record<string, unknown> | undefined;
    if (!timeline || typeof timeline !== 'object' || Array.isArray(timeline) || timeline.version !== 1 || !Array.isArray(timeline.weeks) || timeline.weeks.length > 12) {
      throw new ApiError(422, 'validation_failed', '掌握度周报格式无效。');
    }
    const { storeArtifact } = await import('../documents/artifacts.js');
    const encoded = JSON.stringify(timeline);
    if (Buffer.byteLength(encoded, 'utf8') > 512 * 1024) throw new ApiError(413, 'payload_too_large', '掌握度周报过大。');
    // Content-addressed artifact: a changed timeline is a new source version (old versions remain immutable).
    const hash = Buffer.from(encoded, 'utf8').toString('base64url').slice(0, 40);
    const stored = await storeArtifact(deps.db, deps.storage, {
      workspaceId: view.workspaceId, kind: 'mastery_timeline', schemaVersion: 1, sourceVersion: `timeline-${hash}`, payload: timeline,
    });
    return reply.send({ ok: true, value: { artifactId: stored.artifactId, version: hash }, requestId: request.id });
  });
}

export { readArtifactPayload, findArtifactRow };
