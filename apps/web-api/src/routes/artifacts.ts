import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db.js';
import type { LocalBlobStore } from '../storage/blobStore.js';
import { ApiError } from '../errors.js';
import { requireSession, type SessionView } from '../auth/session.js';
import { artifactDto, getArtifact, isClientArtifactKind, listArtifacts } from '../artifacts/repository.js';

export interface ArtifactRouteDeps {
  db: Database;
  blobStore: LocalBlobStore;
  getSession(request: FastifyRequest): Promise<SessionView | null>;
}

/** Phase 7 generated-artifact reads (textbook/progressive kinds only; transparent externalized payloads). */
export function registerArtifactRoutes(app: FastifyInstance, deps: ArtifactRouteDeps): void {
  app.get('/api/v1/generated-artifacts', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    const query = (request.query ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(query)) {
      if (!['noteId', 'kind'].includes(key)) throw new ApiError(400, 'invalid_request', '查询参数不被支持。');
      if (typeof query[key] !== 'string') throw new ApiError(400, 'invalid_request', '查询参数格式无效。');
    }
    const kind = typeof query.kind === 'string' ? query.kind : undefined;
    if (kind !== undefined && !isClientArtifactKind(kind)) throw new ApiError(400, 'invalid_request', 'kind 参数不受支持。');
    const noteId = typeof query.noteId === 'string' ? query.noteId : undefined;
    if (noteId !== undefined && (!noteId || noteId.length > 300)) throw new ApiError(400, 'invalid_request', 'noteId 参数无效。');
    const rows = await listArtifacts(deps.db, view.workspaceId, { noteId, kind });
    const artifacts = await Promise.all(rows.map(row => artifactDto(deps.db, deps.blobStore, row)));
    return reply.send({ ok: true, value: { artifacts }, requestId: request.id });
  });

  app.get('/api/v1/generated-artifacts/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    const { id } = request.params as { id: string };
    const row = await getArtifact(deps.db, view.workspaceId, id);
    if (!row) throw new ApiError(404, 'not_found', '生成物不存在。');
    const dto = await artifactDto(deps.db, deps.blobStore, row);
    return reply.send({ ok: true, value: { artifact: dto }, requestId: request.id });
  });
}
