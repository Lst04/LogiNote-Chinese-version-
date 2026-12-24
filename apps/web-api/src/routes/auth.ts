import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ApiConfig } from '../config.js';
import { ApiError } from '../errors.js';
import { parseSchema, validationFailed } from '../validation.js';
import { passwordIssue } from '../auth/security.js';
import type { AuthService } from '../auth/service.js';
import {
  clearSessionCookie, formatSessionCookie, requireCsrf, requireSession, sessionDto, sessionTokenFromRequest,
  type SessionView,
} from '../auth/session.js';

const signInSchema = z.object({
  email: z.string().trim().min(3).max(320),
  password: z.string().min(1).max(256),
}).strict();

const activateSchema = z.object({
  code: z.string().trim().min(1).max(256),
  password: z.string().min(1).max(256),
}).strict();

export interface AuthRouteDeps {
  auth: AuthService;
  config: ApiConfig;
  getSession(request: FastifyRequest): Promise<SessionView | null>;
}

function clientIp(request: FastifyRequest): string {
  // Behind Caddy the socket address is the gateway; keep per-connection bucketing without trusting spoofable headers.
  return request.ip || request.socket.remoteAddress || 'unknown';
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps): void {
  const { config, auth } = deps;

  app.post('/api/v1/auth/sign-in', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = parseSchema(signInSchema, request.body);
    const result = await auth.signIn(body, clientIp(request));
    reply.header('Set-Cookie', formatSessionCookie(result.token, config));
    return reply.send({ ok: true, value: result.session, requestId: request.id });
  });

  app.post('/api/v1/auth/activate', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = parseSchema(activateSchema, request.body);
    const issue = passwordIssue(body.password);
    if (issue) throw validationFailed([{ path: 'password', message: issue }]);
    const result = await auth.activate(body, clientIp(request));
    reply.header('Set-Cookie', formatSessionCookie(result.token, config));
    return reply.send({ ok: true, value: result.session, requestId: request.id });
  });

  app.post('/api/v1/auth/sign-out', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    await auth.signOut(sessionTokenFromRequest(request, config));
    reply.header('Set-Cookie', clearSessionCookie(config));
    return reply.send({ ok: true, value: { signedOut: true }, requestId: request.id });
  });

  app.get('/api/v1/auth/session', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await deps.getSession(request);
    const value = view ? sessionDto(view) : { kind: 'guest' as const };
    return reply.send({ ok: true, value, requestId: request.id });
  });
}

export function notFound(): never {
  throw new ApiError(404, 'not_found', '接口不存在。');
}
