import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ApiError } from '../errors.js';
import type { JobService, JobView } from '../jobs/jobService.js';
import { requireCsrf, requireSession } from '../auth/session.js';

export interface JobRouteDeps {
  jobs: JobService;
  /** Poll interval (ms) for job event SSE (default 500). */
  eventsPollMs?: number;
  /** SSE heartbeat interval (ms) for job event streams (default 15000). */
  eventsHeartbeatMs?: number;
  getSession: (request: FastifyRequest) => Promise<import('../auth/session.js').SessionView | null>;
}

function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function eventPayload(job: JobView): Record<string, unknown> {
  return { jobId: job.id, ...job };
}

/** Job query/cancel endpoints plus Phase 5 `GET /api/v1/jobs/:id/events` SSE progress stream. */
export function registerJobRoutes(app: FastifyInstance, deps: JobRouteDeps): void {
  const pollMs = Math.max(10, deps.eventsPollMs ?? 500);
  const heartbeatMs = Math.max(10, deps.eventsHeartbeatMs ?? 15_000);

  app.get('/api/v1/jobs/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    const { id } = request.params as { id: string };
    const job = await deps.jobs.getJob(view.userId, id);
    return reply.send({ ok: true, value: job, requestId: request.id });
  });

  app.post('/api/v1/jobs/:id/cancel', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    const { id } = request.params as { id: string };
    // Idempotent: repeating cancel returns the current cancel state; finished jobs return 409.
    const result = await deps.jobs.cancelJob(view.userId, id);
    return reply.send({ ok: true, value: result, requestId: request.id });
  });

  app.get('/api/v1/jobs/:id/events', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    const { id } = request.params as { id: string };
    // Owner check (404 non-enumerating) before writing SSE headers.
    const initial = await deps.jobs.getJob(view.userId, id);
    reply.hijack();
    reply.raw.statusCode = 200;
    reply.raw.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    reply.raw.setHeader('Cache-Control', 'no-cache, no-transform');
    reply.raw.setHeader('Connection', 'keep-alive');
    reply.raw.setHeader('X-Accel-Buffering', 'no');
    reply.raw.setHeader('X-Content-Type-Options', 'nosniff');
    reply.raw.setHeader('Referrer-Policy', 'no-referrer');
    reply.raw.setHeader('Vary', 'Origin');
    reply.raw.setHeader('X-Request-Id', request.id);
    reply.raw.flushHeaders?.();
    let closed = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let lastKey = '';
    const write = (chunk: string): void => {
      if (closed) return;
      try { reply.raw.write(chunk); } catch { closed = true; }
    };
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (pollTimer) clearTimeout(pollTimer);
      if (heartbeat) clearInterval(heartbeat);
      reply.raw.off('close', onClose);
      try { reply.raw.end(); } catch { /* socket closed */ }
    };
    const onClose = (): void => { cleanup(); };
    reply.raw.on('close', onClose);
    const terminal = (job: JobView): boolean => job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled';
    const emit = (job: JobView): void => {
      const key = `${job.status}:${job.progress}:${job.updatedAt}:${job.error ?? ''}:${job.resultRef ?? ''}`;
      if (key !== lastKey) {
        lastKey = key;
        write(sseFrame('progress', eventPayload(job)));
      }
      if (terminal(job)) {
        if (job.status === 'failed') write(sseFrame('error', eventPayload(job)));
        else write(sseFrame('end', eventPayload(job)));
        cleanup();
      }
    };
    heartbeat = setInterval(() => { write(': ping\n\n'); }, heartbeatMs);
    heartbeat.unref?.();
    emit(initial);
    if (!closed) {
      const poll = async (): Promise<void> => {
        if (closed) return;
        try {
          const job = await deps.jobs.getJob(view.userId, id);
          emit(job);
        } catch {
          write(sseFrame('error', { jobId: id, status: 'failed', progress: 0, error: '任务不存在。', updatedAt: new Date().toISOString() }));
          cleanup();
          return;
        }
        if (!closed) {
          pollTimer = setTimeout(() => { void poll(); }, pollMs);
          pollTimer.unref?.();
        }
      };
      pollTimer = setTimeout(() => { void poll(); }, pollMs);
      pollTimer.unref?.();
    }
  });
}

export { ApiError };
