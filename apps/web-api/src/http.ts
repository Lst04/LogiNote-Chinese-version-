import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import { randomUUID } from 'node:crypto';
import type { ApiConfig } from './config.js';
import type { Database } from './db.js';
import { ApiError } from './errors.js';
import { defaultRequestLogger, sanitizeEventLog, stdoutEventLogger, type SafeRequestLog } from './log.js';
import { registerHealthRoutes } from './routes/health.js';
import type { LocalBlobStore } from './storage/blobStore.js';
import { AuthService } from './auth/service.js';
import { sessionTokenFromRequest, type SessionView } from './auth/session.js';
import { AdminService } from './admin/service.js';
import { UserStateService } from './userState/service.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerUserStateRoutes } from './routes/userState.js';
import { registerNotesRoutes } from './routes/notes.js';
import { registerAiRoutes } from './routes/ai.js';
import { registerJobRoutes } from './routes/jobs.js';
import { registerArtifactRoutes } from './routes/artifacts.js';
import { registerTextbookRoutes } from './routes/textbook.js';
import { registerLearningRoutes } from './routes/learning.js';
import { registerCognitionRoutes } from './routes/cognition.js';
import { registerReadModelRoutes } from './routes/readModels.js';
import { registerDocumentRoutes } from './routes/documents.js';
import { registerRetrievalRoutes } from './routes/retrieval.js';
import type { EmbeddingService } from './retrieval/embedding.js';
import { QueryEmbeddingService } from './retrieval/queryEmbedding.js';
import { StreamRegistry } from './ai/streams.js';
import { JobService } from './jobs/jobService.js';
import type { Clock } from './platform/operations.js';

export interface HttpOptions {
  config: ApiConfig;
  db: Database;
  storage: LocalBlobStore;
  migrationsDirectory?: string;
  readyCacheMs?: number;
  now?: () => number;
  /** Injectable clock for auth/session/rate-limit tests. */
  clock?: Clock;
  /** SSE heartbeat interval for AI workflow streams (tests set a short interval). */
  aiHeartbeatMs?: number;
  /** Interval for refreshing live-stream pending-claim/quota-reservation TTLs (tests set a short interval). */
  aiClaimTouchMs?: number;
  /** Server keep-alive timeout (ms); tests raise it to avoid stale-pooled-socket races. */
  keepAliveTimeoutMs?: number;
  /** Poll interval / heartbeat for job event SSE (tests set short intervals). */
  jobEventsPollMs?: number;
  jobEventsHeartbeatMs?: number;
  /** Injectable embedding service (tests pass the deterministic fake; default is config-driven). */
  embedding?: import('./retrieval/embedding.js').EmbeddingService;
  /** Injectable JobService (tests pass their own; default is created lazily and closed with the app). */
  jobs?: JobService;
  /** Internal extension point (tests register a JSON echo route to exercise limits). */
  registerExtraRoutes?: (app: FastifyInstance) => void;
  log?: (entry: SafeRequestLog) => void;
}

const MAX_JSON_BODY_BYTES = 256 * 1024;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function resolveRequestId(header: string | string[] | undefined): string {
  const value = Array.isArray(header) ? header[0] : header;
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value) ? value : randomUUID();
}

/** Security headers applied to every response, including 404 and error envelopes. */
export function applySecurityHeaders(reply: FastifyReply, requestId: string): void {
  reply.header('X-Request-Id', requestId);
  reply.header('Cache-Control', 'no-store');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('Vary', 'Origin');
}

function safeRouteTemplate(request: FastifyRequest): string {
  const url = (request as FastifyRequest & { routeOptions?: { url?: string } }).routeOptions?.url;
  return typeof url === 'string' && url.length > 0 ? url : 'unmatched';
}

/** Maps framework errors to the stable error envelope without leaking internals. */
export function mapError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  const fastifyError = error as FastifyError | undefined;
  const code = fastifyError?.code;
  if (code === 'FST_ERR_CTP_BODY_TOO_LARGE') return new ApiError(413, 'payload_too_large', '请求内容超过大小限制。');
  if (code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') return new ApiError(415, 'unsupported_media_type', '请使用 JSON 请求。');
  if (code === 'FST_ERR_CTP_INVALID_JSON_BODY' || code === 'FST_ERR_CTP_EMPTY_JSON_BODY') return new ApiError(400, 'invalid_json', '请求内容不是有效的 JSON。');
  if (fastifyError?.statusCode === 413) return new ApiError(413, 'payload_too_large', '请求内容超过大小限制。');
  if (fastifyError?.statusCode === 415) return new ApiError(415, 'unsupported_media_type', '请使用 JSON 请求。');
  if (fastifyError?.statusCode === 400 && /json/i.test(String(fastifyError.message))) return new ApiError(400, 'invalid_json', '请求内容不是有效的 JSON。');
  if (fastifyError?.statusCode === 404) return new ApiError(404, 'not_found', '接口不存在。');
  return new ApiError(500, 'internal_error', '服务暂时无法完成请求，请稍后重试。', true);
}

export function createApp(options: HttpOptions): FastifyInstance {
  const { config } = options;
  const log = options.log ?? defaultRequestLogger;
  const startedAt = new WeakMap<FastifyRequest, bigint>();
  const errorCodeByRequest = new WeakMap<FastifyRequest, string>();
  const auth = new AuthService({ db: options.db, config, clock: options.clock });
  const admin = new AdminService(options.db, config, options.clock);
  const userState = new UserStateService(options.db);
  const streams = new StreamRegistry();
  const jobs = options.jobs ?? new JobService({ connectionString: config.databaseUrl, supervise: false });
  const ownsJobs = !options.jobs;
  const sessionCache = new WeakMap<FastifyRequest, Promise<SessionView | null>>();
  // Model metadata only (fake in-process, or an injected test service); the production API never
  // loads ONNX for query embedding — that runs on the worker via `embed.query`.
  // Injected test/fake embedding metadata only (production delegates embedding work to the worker).
  const embeddingServiceInstance = options.embedding;
  // Production API has no ONNX/model volume: query vectors come from the worker via `embed.query`.
  // Tests inject the deterministic fake embedder and take the in-process fast path.
  const queryEmbedding = new QueryEmbeddingService(config, options.db, jobs, { log: stdoutEventLogger });
  const getSession = (request: FastifyRequest): Promise<SessionView | null> => {
    let pending = sessionCache.get(request);
    if (!pending) {
      pending = auth.lookup(sessionTokenFromRequest(request, config)).catch(() => null);
      sessionCache.set(request, pending);
    }
    return pending;
  };

  const app = Fastify({
    logger: false,
    bodyLimit: MAX_JSON_BODY_BYTES,
    // Only trusted reverse proxies (Caddy on the internal network) may supply X-Forwarded-For;
    // direct peers outside LOGINOTE_TRUSTED_PROXY_CIDRS have their forwarded header ignored.
    trustProxy: config.trustedProxies.length > 0 ? config.trustedProxies : false,
    // Do not let Fastify reflect untrusted headers; we generate or validate our own id.
    genReqId: (request) => resolveRequestId(request.headers['x-request-id']),
    requestTimeout: 30_000,
    connectionTimeout: 10_000,
    keepAliveTimeout: options.keepAliveTimeoutMs ?? 5_000,
    return503OnClosing: true,
  });

  // Only JSON request bodies are accepted by API routes; uploads register their own content types later.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim() === '') { done(new ApiError(400, 'invalid_json', '请求内容不是有效的 JSON。')); return; }
    try { done(null, JSON.parse(text)); }
    catch { done(new ApiError(400, 'invalid_json', '请求内容不是有效的 JSON。')); }
  });
  app.addContentTypeParser('*', (_request, payload, done) => {
    payload.resume();
    done(new ApiError(415, 'unsupported_media_type', '请使用 JSON 请求。'));
  });

  // Streaming multipart uploads: enforce the same per-file byte limit as LOGINOTE_MAX_UPLOAD_BYTES.
  // The route bodyLimit adds ~1 MiB for multipart boundaries/headers; Caddy uses a matching gateway limit.
  app.register(multipart, {
    limits: {
      fileSize: config.maxUploadBytes,
      files: 1,
      fields: 4,
      fieldSize: 128 * 1024,
      parts: 8,
      headerPairs: 2000,
    },
    throwFileSizeLimit: true,
  });

  app.addHook('onRequest', async (request, reply) => {
    startedAt.set(request, process.hrtime.bigint());
    applySecurityHeaders(reply, request.id);
    // All non-GET/HEAD/OPTIONS /api/v1 requests (including anonymous sign-in/activate)
    // must present an Origin equal to LOGINOTE_PUBLIC_URL's origin.
    const pathname = (request.url || '').split('?')[0];
    if (pathname.startsWith('/api/v1') && !SAFE_METHODS.has(request.method)) {
      const origin = request.headers.origin;
      let allowed = false;
      if (typeof origin === 'string' && origin.length > 0 && origin.length <= 512) {
        try { allowed = new URL(origin).origin === config.publicOrigin; } catch { allowed = false; }
      }
      if (!allowed) throw new ApiError(403, 'origin_forbidden', '请求来源不受支持或缺少来源。');
    }
  });

  app.addHook('onResponse', async (request, reply) => {
    const started = startedAt.get(request) ?? process.hrtime.bigint();
    const durationMs = Number(process.hrtime.bigint() - started) / 1_000_000;
    const errorCode = errorCodeByRequest.get(request);
    log({
      requestId: request.id,
      method: request.method,
      route: safeRouteTemplate(request),
      status: reply.statusCode,
      durationMs,
      ...(errorCode ? { errorCode } : {}),
    });
  });

  app.setNotFoundHandler((request, reply) => {
    errorCodeByRequest.set(request, 'not_found');
    reply.code(404).send({
      ok: false,
      error: { code: 'not_found', message: '接口不存在。', retryable: false },
      requestId: request.id,
    });
  });

  app.setErrorHandler((error, request, reply) => {
    const known = mapError(error);
    errorCodeByRequest.set(request, known.code);
    const retryAfter = Number.isInteger(known.retryAfterSeconds) && known.retryAfterSeconds! > 0 && known.retryAfterSeconds! <= 31 * 86400
      ? known.retryAfterSeconds
      : undefined;
    if (retryAfter) reply.header('Retry-After', String(retryAfter));
    return reply.code(known.status).send({
      ok: false,
      error: {
        code: known.code,
        message: known.message,
        retryable: known.retryable,
        ...(retryAfter ? { retryAfterSeconds: retryAfter } : {}),
        ...(known.details ? { details: known.details } : {}),
      },
      requestId: request.id,
    });
  });

  app.addHook('onClose', async () => {
    if (ownsJobs) await jobs.stop().catch(() => undefined);
  });

  app.register(async (instance) => {
    registerHealthRoutes(instance, {
      db: options.db,
      storage: options.storage,
      migrationsDirectory: options.migrationsDirectory,
      readyCacheMs: options.readyCacheMs,
      now: options.now,
    });
    registerAuthRoutes(instance, { auth, config, getSession });
    registerAdminRoutes(instance, { db: options.db, admin, rateLimiter: auth.rateLimiter, getSession });
    registerUserStateRoutes(instance, { userState, llm: config.llm, getSession });
    registerNotesRoutes(instance, {
      db: options.db, config, userState, rateLimiter: auth.rateLimiter,
      clock: () => (options.clock ?? (() => new Date()))(), jobs, getSession,
    });
    registerAiRoutes(instance, {
      db: options.db, config, userState, rateLimiter: auth.rateLimiter, streams,
      clock: () => (options.clock ?? (() => new Date()))(), heartbeatMs: options.aiHeartbeatMs, claimTouchMs: options.aiClaimTouchMs, getSession,
    });

    registerDocumentRoutes(instance, {
      db: options.db, config, blobStore: options.storage, jobs, rateLimiter: auth.rateLimiter,
      log: (entry: Record<string, unknown>) => {
        // Event/diagnostic entries pass through the safe-event whitelist (event/code/requestId only).
        // With an injected logger (tests/embedding) it receives the sanitized event; production
        // writes it via stdoutJsonLogger, bypassing request-log sanitization that would drop it.
        if (typeof entry.event === 'string') {
          const safe = sanitizeEventLog(entry);
          if (options.log) log(safe as never); else stdoutEventLogger(safe);
        } else log(entry as never);
      },
      getSession,
    });
    registerRetrievalRoutes(instance, {
      db: options.db, config, jobs, rateLimiter: auth.rateLimiter, queryEmbedding,
      // Model metadata for index-status/reindex gating: fake is in-process; production is worker-owned
      // (the API has no model volume, so it must not judge availability by its own filesystem).
      // Fake mode uses in-process metadata; production/worker mode reads the worker-published health row.
      modelStatus: () => queryEmbedding.status(config.embedder === 'fake' ? embeddingServiceInstance : undefined),
      getSession,
    });
    registerArtifactRoutes(instance, { db: options.db, blobStore: options.storage, getSession });
    registerLearningRoutes(instance, { db: options.db, config, rateLimiter: auth.rateLimiter, getSession });
    registerCognitionRoutes(instance, { db: options.db, rateLimiter: auth.rateLimiter, getSession });
    registerReadModelRoutes(instance, {
      db: options.db, storage: options.storage, getSession,
      clock: options.clock ? () => options.clock!() : () => new Date(),
    });
    registerTextbookRoutes(instance, {
      db: options.db, config, jobs, rateLimiter: auth.rateLimiter, storage: options.storage, getSession,
      clock: options.clock ? () => options.clock!() : undefined,
    });
    registerJobRoutes(instance, {
      jobs, getSession, eventsPollMs: options.jobEventsPollMs, eventsHeartbeatMs: options.jobEventsHeartbeatMs,
    });
    if (options.registerExtraRoutes) options.registerExtraRoutes(instance);
  });

  return app;
}
