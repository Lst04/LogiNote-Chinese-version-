import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parseSchema } from '../validation.js';
import type { UserStateService } from '../userState/service.js';
import type { ResolvedLlmConfig } from '../llm/config.js';
import { isLlmModelAllowed } from '../llm/config.js';
import { requireCsrf, requireSession, type SessionView } from '../auth/session.js';
import { ApiError } from '../errors.js';

const putSchema = z.object({
  value: z.record(z.unknown()),
  expectedVersion: z.number().int().min(0).nullable(),
}).strict();

export interface UserStateRouteDeps {
  userState: UserStateService;
  llm: ResolvedLlmConfig;
  getSession(request: FastifyRequest): Promise<SessionView | null>;
}

export function registerUserStateRoutes(app: FastifyInstance, deps: UserStateRouteDeps): void {
  const { userState } = deps;

  app.get('/api/v1/user-state/:kind', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    const { kind } = request.params as { kind: string };
    const record = await userState.get(view.userId, view.workspaceId, kind);
    return reply.send({ ok: true, value: record, requestId: request.id });
  });

  app.put('/api/v1/user-state/:kind', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    const { kind } = request.params as { kind: string };
    // Unknown kinds are 404 even before body validation (no route enumeration).
    // llm_preference is only writable when AI is configured (without a whitelist there is nothing valid to select).
    const knownKinds = ['settings', 'profile', 'knowledge_lifecycle', 'llm_preference', 'resource_state', 'style_raw', 'style_snapshot', 'style_trend', 'wordcloud'];
    if (!knownKinds.includes(kind)) {
      return reply.code(404).send({ ok: false, error: { code: 'not_found', message: '资源不存在。', retryable: false }, requestId: request.id });
    }
    if (kind === 'llm_preference' && !deps.llm.available) {
      // Consistent with AI unavailability elsewhere (§5): the capability is off, not missing.
      return reply.code(503).send({
        ok: false,
        error: { code: 'llm_not_configured', message: deps.llm.missingReason || '模型服务尚未配置。', retryable: false },
        requestId: request.id,
      });
    }
    const body = parseSchema(putSchema, request.body);
    if (kind === 'llm_preference') {
      const provider = body.value.provider ?? null;
      const model = body.value.model ?? null;
      // Provider/model must come from the server whitelist (never keys/baseURLs); null/null clears the preference.
      if (provider !== null || model !== null) {
        if (!isLlmModelAllowed(deps.llm, provider, model)) {
          throw new ApiError(422, 'validation_failed', '所选默认模型不在服务端白名单内。', false, undefined, {
            issues: [{ path: 'value', message: 'provider/model 不在服务端模型白名单内' }],
          });
        }
      }
    }
    const result = await userState.put(view.userId, view.workspaceId, kind, body.value, body.expectedVersion);
    return reply.send({ ok: true, value: result, requestId: request.id });
  });
}
