import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db.js';
import { ApiError } from '../errors.js';
import { runIdempotent, requireIdempotencyKey, type RateLimiter } from '../platform/operations.js';
import { parseSchema } from '../validation.js';
import type { AdminService } from '../admin/service.js';
import { requireCsrf, requireSession, type SessionView } from '../auth/session.js';

const createUserSchema = z.object({
  email: z.string().trim().min(3).max(320),
  displayName: z.string().trim().min(1).max(100),
  role: z.enum(['admin', 'member']).optional(),
}).strict();

const updateUserSchema = z.object({
  displayName: z.string().trim().min(1).max(100).optional(),
  role: z.enum(['admin', 'member']).optional(),
}).strict().refine(value => value.displayName !== undefined || value.role !== undefined, { message: '请提供 displayName 或 role。' });

const emptySchema = z.object({}).strict();
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ADMIN_WRITES_PER_MINUTE = 60;
export const ADMIN_WRITES_WINDOW_MS = 60_000;

export interface AdminRouteDeps {
  db: Database;
  admin: AdminService;
  rateLimiter: RateLimiter;
  getSession(request: FastifyRequest): Promise<SessionView | null>;
}

export function registerAdminRoutes(app: FastifyInstance, deps: AdminRouteDeps): void {
  const { db, admin } = deps;

  /** Admin guard: authenticated + role admin + CSRF for mutations. */
  async function requireAdmin(request: FastifyRequest, mutation: boolean): Promise<SessionView> {
    const view = requireSession(await deps.getSession(request));
    if (view.role !== 'admin') throw new ApiError(403, 'forbidden', '需要管理员权限。');
    if (mutation) {
      requireCsrf(request, view);
      // Per-actor rate limit for all admin writes (429 with Retry-After when exceeded).
      await deps.rateLimiter.consume(`admin-write:${view.userId}`, ADMIN_WRITES_PER_MINUTE, ADMIN_WRITES_WINDOW_MS);
    }
    return view;
  }
  function targetId(raw: string): string {
    if (!UUID_PATTERN.test(raw)) throw new ApiError(404, 'not_found', '账号不存在。');
    return raw;
  }
  /** All admin writes require Origin (global hook), CSRF and Idempotency-Key. */
  async function idempotent<T>(request: FastifyRequest, view: SessionView, operation: string, payload: unknown, work: (sql: any) => Promise<T>, options?: { validateReplay?: boolean }): Promise<T> {
    const key = requireIdempotencyKey(request.headers['idempotency-key']);
    const validateReplay = options?.validateReplay ? (stored: unknown, sql: any) => admin.validateReplay(stored, sql) : undefined;
    return runIdempotent(db, view.userId, key, operation, payload, work, { validateReplay });
  }

  app.get('/api/v1/admin/users', async (request: FastifyRequest, reply: FastifyReply) => {
    await requireAdmin(request, false);
    const users = await admin.list();
    return reply.send({ ok: true, value: { users }, requestId: request.id });
  });

  app.post('/api/v1/admin/users', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireAdmin(request, true);
    const body = parseSchema(createUserSchema, request.body);
    const result = await idempotent(request, view, 'admin.user.create', body, sql => admin.createUser(view.userId, body, sql), { validateReplay: true });
    return reply.code(201).send({ ok: true, value: result, requestId: request.id });
  });

  app.post('/api/v1/admin/users/:id/activation-code', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireAdmin(request, true);
    const id = targetId((request.params as { id: string }).id);
    const body = parseSchema(emptySchema, request.body);
    const result = await idempotent(request, view, `admin.user.activation_code:${id}`, body, sql => admin.regenerateActivationCode(view.userId, id, sql), { validateReplay: true });
    return reply.send({ ok: true, value: result, requestId: request.id });
  });

  app.post('/api/v1/admin/users/:id/disable', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireAdmin(request, true);
    const id = targetId((request.params as { id: string }).id);
    const body = parseSchema(emptySchema, request.body);
    const result = await idempotent(request, view, `admin.user.disable:${id}`, body, sql => admin.disable(view.userId, id, sql));
    return reply.send({ ok: true, value: { user: result }, requestId: request.id });
  });

  app.post('/api/v1/admin/users/:id/enable', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireAdmin(request, true);
    const id = targetId((request.params as { id: string }).id);
    const body = parseSchema(emptySchema, request.body);
    const result = await idempotent(request, view, `admin.user.enable:${id}`, body, sql => admin.enable(view.userId, id, sql));
    return reply.send({ ok: true, value: { user: result }, requestId: request.id });
  });

  app.patch('/api/v1/admin/users/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireAdmin(request, true);
    const id = targetId((request.params as { id: string }).id);
    const body = parseSchema(updateUserSchema, request.body);
    const result = await idempotent(request, view, `admin.user.update:${id}`, body, sql => admin.update(view.userId, id, body, sql));
    return reply.send({ ok: true, value: { user: result }, requestId: request.id });
  });
}
