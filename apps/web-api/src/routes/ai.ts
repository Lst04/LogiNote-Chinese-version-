import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db.js';
import type { ApiConfig } from '../config.js';
import { ApiError } from '../errors.js';
import { runIdempotent, isValidIdempotencyKey, requireIdempotencyKey, payloadFingerprint, type RateLimiter } from '../platform/operations.js';
import { publicLlmConfig } from '../llm/config.js';
import {
  CancelledError, buildPlanGenerationRequest, buildStudyTaskRequest, executePlanGeneration, executeStudyTaskGeneration,
  loadNoteForStudyTasks, resolveWorkflowRoute,
  type StreamChunkEvent, type WorkflowContext, type WorkflowUsageSummary,
} from '../workflows/executor.js';
import { executeQuickCheckGenerate, executeQuickCheckEvaluate, executeReviewTutor, executeReviewScoring } from '../workflows/learningExecutor.js';
import {
  isMigratedWorkflowId, planGenerationInputSchema, studyTaskGenerationInputSchema,
  quickCheckGenerateInputSchema, quickCheckEvaluateInputSchema, reviewTutorInputSchema, reviewScoringInputSchema,
  type PlanGenerationInput, type StudyTaskGenerationInput,
} from '../shared/workflows/index.js';
import { newRequestId, reserveMonthlyQuota, releaseMonthlyQuota, touchMonthlyQuotaReservation, QUOTA_RESERVATION_TTL_MS } from '../ai/usage.js';
import {
  AI_PENDING_CLAIM_TTL_MS, AI_STREAM_OPERATION, claimAiStream, completeAiClaim, failAiClaim, touchAiClaim,
  type StoredAiEvent, type StoredAiResult,
} from '../ai/idempotency.js';
import type { ActiveStream, StreamRegistry, StreamSlot } from '../ai/streams.js';
import type { UserStateService } from '../userState/service.js';
import { requireCsrf, requireSession, type SessionView } from '../auth/session.js';
import { parseSchema } from '../validation.js';
import { exceedsJsonDepth } from '../notes/validation.js';

/** Workflow stream bodies carry typed plan drafts/messages; other JSON API routes stay at 256 KB. */
export const AI_WORKFLOW_BODY_LIMIT_BYTES = 1024 * 1024;
const AI_FINGERPRINT_MAX_BYTES = 2 * 1024 * 1024;

export interface AiRouteDeps {
  db: Database;
  config: ApiConfig;
  userState: UserStateService;
  rateLimiter: RateLimiter;
  streams: StreamRegistry;
  clock: () => Date;
  /** SSE heartbeat interval in ms (default 15000). */
  heartbeatMs?: number;
  /** Interval in ms for refreshing pending-claim / quota-reservation TTLs of live streams (default 60000). */
  claimTouchMs?: number;
  getSession(request: FastifyRequest): Promise<SessionView | null>;
}

function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function sseHeaders(reply: FastifyReply, requestId: string): void {
  reply.raw.statusCode = 200;
  reply.raw.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  reply.raw.setHeader('Cache-Control', 'no-cache, no-transform');
  reply.raw.setHeader('Connection', 'keep-alive');
  reply.raw.setHeader('X-Accel-Buffering', 'no');
  reply.raw.setHeader('X-Content-Type-Options', 'nosniff');
  reply.raw.setHeader('Referrer-Policy', 'no-referrer');
  reply.raw.setHeader('Vary', 'Origin');
  reply.raw.setHeader('X-Request-Id', requestId);
  reply.raw.flushHeaders?.();
}

/**
 * Defensible pre-flight estimate for one workflow stream: prompt bytes/4 as
 * input tokens plus the workflow's output token budget. The reservation is clamped
 * to the remaining monthly quota, so it never blocks a request that still has room.
 */
function estimateStreamTokens(input: {
  systemPrompt: string; userInput: string; maxOutputTokens: number;
}): number {
  return Math.max(1, Math.ceil([...`${input.systemPrompt}\n${input.userInput}`].length / 4) + Math.max(1, input.maxOutputTokens));
}

export function registerAiRoutes(app: FastifyInstance, deps: AiRouteDeps): void {
  const { db, config, userState, rateLimiter, streams } = deps;
  const heartbeatMs = deps.heartbeatMs ?? 15_000;
  const claimTouchMs = Math.max(10, deps.claimTouchMs ?? 60_000);

  app.get('/api/v1/llm/config', async (request: FastifyRequest, reply: FastifyReply) => {
    requireSession(await deps.getSession(request));
    return reply.send({ ok: true, value: publicLlmConfig(config.llm), requestId: request.id });
  });

  app.post('/api/v1/ai/streams/:streamId/cancel', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    const { streamId } = request.params as { streamId: string };
    const cancelled = streams.cancel(streamId, view.userId);
    if (!cancelled) throw new ApiError(404, 'not_found', '流不存在。');
    return reply.send({ ok: true, value: { cancelled: true }, requestId: request.id });
  });

  app.post('/api/v1/ai/workflows/:workflowId/stream', { bodyLimit: AI_WORKFLOW_BODY_LIMIT_BYTES }, async (request: FastifyRequest, reply: FastifyReply) => {
    const view = requireSession(await deps.getSession(request));
    requireCsrf(request, view);
    const { workflowId } = request.params as { workflowId: string };
    if (!isMigratedWorkflowId(workflowId)) {
      // A workflow removed from the migrated set must not replay stale stored events:
      // if this key/body already completed for that workflow, report llm_not_configured
      // (503 JSON) instead of replaying or a bare 404; otherwise unknown workflows stay 404.
      const rawKey = request.headers['idempotency-key'];
      const candidateKey = Array.isArray(rawKey) ? rawKey[0] : rawKey;
      const candidateBody = request.body;
      if (isValidIdempotencyKey(candidateKey) && candidateBody && typeof candidateBody === 'object' && !Array.isArray(candidateBody)) {
        try {
          const candidateFingerprint = payloadFingerprint({ workflowId, input: candidateBody }, AI_FINGERPRINT_MAX_BYTES);
          const existing = await db.query<{ result: unknown }>(
            'SELECT result FROM idempotency_results WHERE user_id=$1 AND idempotency_key=$2 AND operation=$3 AND payload_hash=$4',
            [view.userId, candidateKey, AI_STREAM_OPERATION, candidateFingerprint]);
          const stored = existing.rows[0]?.result as { pending?: unknown } | undefined;
          if (stored && stored.pending !== true) {
            throw new ApiError(503, 'llm_not_configured', '该工作流已停用，无法重放历史生成结果。');
          }
        } catch (error) {
          if (error instanceof ApiError) throw error;
        }
      }
      throw new ApiError(404, 'not_found', '接口不存在。');
    }
    const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'invalid_request', '请求体必须是 JSON 对象。');
    if (exceedsJsonDepth(body)) throw new ApiError(422, 'validation_failed', '请求内容嵌套过深。', false, undefined, { issues: [{ path: 'body', message: 'JSON 嵌套过深' }] });

    // Strict typed input per workflow (unknown fields such as provider/model/apiKey/baseURL/systemPrompt are rejected).
    // Phase 8 learning workflows validate their typed inputs inside the executor (strict schemas),
    // so only the Phase 4 plan/study shortcuts need pre-parse here.
    let planInput: PlanGenerationInput | undefined;
    let studyInput: StudyTaskGenerationInput | undefined;
    const isLearningWorkflow = ['quick-check-generate', 'quick-check-evaluate', 'review-tutor', 'review-scoring'].includes(workflowId);
    // Learning workflows: strict typed pre-parse before SSE so invalid input is a plain 422 (no upstream call, no hijack).
    if (isLearningWorkflow) {
      const schema = workflowId === 'quick-check-generate' ? quickCheckGenerateInputSchema
        : workflowId === 'quick-check-evaluate' ? quickCheckEvaluateInputSchema
          : workflowId === 'review-tutor' ? reviewTutorInputSchema : reviewScoringInputSchema;
      parseSchema(schema, body, { status: 422, code: 'validation_failed', message: '提交的数据未通过校验。' });
    }
    if (workflowId === 'plan-generation') {
      planInput = parseSchema(planGenerationInputSchema, body) as PlanGenerationInput;
      if (!planInput.subject?.trim() && !planInput.rootTitle?.trim() && !planInput.reply?.trim() && !(planInput.messages?.length)) {
        throw new ApiError(422, 'validation_failed', '请提供学习目标。', false, undefined, { issues: [{ path: 'subject', message: '学习目标不能为空' }] });
      }
    } else if (!isLearningWorkflow) {
      studyInput = parseSchema(studyTaskGenerationInputSchema, body) as StudyTaskGenerationInput;
      // Authoritative note content is read server-side from the caller's workspace; provided title/content are ignored hints.
    }

    // Idempotency: atomically claim (user_id, key) in the database BEFORE any
    // upstream work or other await. Concurrent identical requests are serialized
    // by an advisory lock: exactly one claims and runs; others get 409 or, after
    // completion, a stored SSE replay (which never calls the model or bills again).
    const fingerprint = payloadFingerprint({ workflowId, input: body }, AI_FINGERPRINT_MAX_BYTES);
    const now = deps.clock();
    const requestId = newRequestId();
    // A live request may legitimately run up to the stream total timeout, and live streams
    // periodically refresh updated_at (touch); only abandoned/crashed rows become stale.
    // With total timeout disabled (0) the 10 min crash-reclaim TTL still applies safely because
    // live streams keep touching updated_at (idle timeout still aborts stalled upstreams).
    const totalTimeoutMs = config.llm.timeouts.totalMs;
    const pendingTtlMs = totalTimeoutMs > 0 ? Math.max(AI_PENDING_CLAIM_TTL_MS, totalTimeoutMs + 60_000) : AI_PENDING_CLAIM_TTL_MS;
    const quotaReservationTtlMs = totalTimeoutMs > 0
      ? Math.max(QUOTA_RESERVATION_TTL_MS, totalTimeoutMs + 60_000)
      : QUOTA_RESERVATION_TTL_MS;
    const claim = await claimAiStream(db, {
      userId: view.userId, idempotencyKey, operation: AI_STREAM_OPERATION, fingerprint,
      requestId, now, staleAfterMs: pendingTtlMs,
    });

    if (claim.kind === 'replay') {
      // Replays are only served while AI is currently configured; an unavailable
      // deployment returns a JSON 503 before any SSE headers rather than stale output.
      if (!config.llm.available) {
        throw new ApiError(503, 'llm_not_configured', config.llm.missingReason || '模型服务尚未配置。');
      }
      const stored = claim.stored as StoredAiResult;
      reply.hijack();
      sseHeaders(reply, request.id);
      for (const item of stored.events) reply.raw.write(sseFrame(item.event, item.data));
      reply.raw.end();
      return;
    }

    let completed = false;
    let claimReleased = false;
    let quotaReserved = false;
    let slot: StreamSlot | null = null;
    let activeStream: ActiveStream | null = null;
    let touchTimer: ReturnType<typeof setInterval> | undefined;
    try {
      if (!config.llm.available) {
        throw new ApiError(503, 'llm_not_configured', config.llm.missingReason || '模型服务尚未配置。');
      }
      // Reserve a concurrency slot SYNCHRONOUSLY before any await in this path so two
      // simultaneous requests cannot both pass the limit (no check-then-act TOCTOU race).
      slot = streams.acquireSlot(view.userId, config.llm.quota.maxConcurrentStreams);
      if (!slot) {
        throw new ApiError(429, 'rate_limited', '同时进行的模型请求过多，请等待当前请求结束后重试。', true, 5);
      }
      // Refresh pending-claim + quota-reservation TTLs while this request/stream is alive.
      touchTimer = setInterval(() => {
        void touchAiClaim(db, { userId: view.userId, idempotencyKey, requestId });
        if (quotaReserved) void touchMonthlyQuotaReservation(db, view.userId, requestId);
      }, claimTouchMs);
      touchTimer.unref?.();
      // Resolve user's llm_preference (whitelist-validated on write and re-checked at resolve time).
      const preference = await userState.get(view.userId, view.workspaceId, 'llm_preference').catch(() => null);
      const pref = preference && typeof preference.value.provider === 'string' && typeof preference.value.model === 'string'
        ? { provider: preference.value.provider, model: preference.value.model } : null;
      const route = resolveWorkflowRoute(config.llm, workflowId, pref);
      if (!route) throw new ApiError(503, 'llm_not_configured', '模型服务尚未配置可用的供应商或模型。');
      // For study-task-generation validate note ownership/content before consuming quota/rate budget.
      let studyNote: { note: { title: string; content: string; parentId: string | null }; ancestorTitles: string[] } | undefined;
      if (workflowId === 'study-task-generation' && studyInput) {
        studyNote = await loadNoteForStudyTasks(db, view.workspaceId, studyInput.noteId);
      }

      // Rate limit per user (requests per minute) and monthly token quota (concurrency slot already held).
      await rateLimiter.consume(`ai-stream:${view.userId}`, config.llm.quota.requestsPerMinute, 60_000);
      const estimate = isLearningWorkflow
        // Learning workflow inputs are typed JSON payloads; estimate from their serialized size.
        ? estimateStreamTokens({ systemPrompt: '', userInput: JSON.stringify(body), maxOutputTokens: 7000 })
        : workflowId === 'plan-generation' && planInput
          ? (() => { const built = buildPlanGenerationRequest(planInput, now); return estimateStreamTokens({ systemPrompt: built.systemPrompt, userInput: built.userInput, maxOutputTokens: built.maxTokens }); })()
          : (() => { const built = buildStudyTaskRequest(studyNote?.note ?? { title: '', content: '', parentId: null }, studyNote?.ancestorTitles ?? []); return estimateStreamTokens({ systemPrompt: built.systemPrompt, userInput: built.userInput, maxOutputTokens: built.maxTokens }); })();
      // Pre-flight quota reservation (held under the per-user advisory lock; released in finally).
      const quotaOutcome = await reserveMonthlyQuota(db, {
        userId: view.userId, requestId, quota: config.llm.quota, now, estimatedTokens: estimate, reservationTtlMs: quotaReservationTtlMs,
      });
      quotaReserved = config.llm.quota.monthlyTokenQuota !== 0;

      // Pre-stream validation is complete: register the stream adopting the held slot, hijack the reply and write SSE events.
      const stream = streams.create({ userId: view.userId, workspaceId: view.workspaceId, workflowId, requestId, idempotencyKey }, slot);
      slot = null;
      activeStream = stream;
      const events: StoredAiEvent[] = [{ event: 'stream', data: { streamId: stream.streamId } }];
      reply.hijack();
      sseHeaders(reply, request.id);
      let closed = false;
      const write = (chunk: string): void => {
        if (closed) return;
        try { reply.raw.write(chunk); } catch { closed = true; }
      };
      write(sseFrame('stream', { streamId: stream.streamId }));
      const heartbeat = setInterval(() => { write(': ping\n\n'); }, heartbeatMs);
      heartbeat.unref?.();

      let disconnected = false;
      const onClose = (): void => {
        // Client disconnected before the response finished: abort upstream so billing stops at the next checkpoint.
        if (!closed) { disconnected = true; stream.cancelled = true; stream.controller.abort(new Error('disconnected')); }
      };
      // `reply.raw` 'close' fires when the client socket closes early or the response completes; `request.raw` is unsuitable
      // because IncomingMessage emits 'close' as soon as the request body is consumed (Node 16+ semantics).
      reply.raw.on('close', onClose);

      const abortIfNeeded = (): void => {
        if (stream.cancelled && !stream.controller.signal.aborted) stream.controller.abort(new Error('cancelled'));
      };
      const cancelPoll = setInterval(() => abortIfNeeded(), 100);
      cancelPoll.unref?.();

      const emit = (chunk: StreamChunkEvent): void => {
        events.push({ event: 'chunk', data: chunk });
        write(sseFrame('chunk', chunk));
      };

      let callIndex = 0;
      const ctx: WorkflowContext = {
        db, llm: config.llm, userId: view.userId, workspaceId: view.workspaceId, workflowId,
        requestId, idempotencyKey, provider: route.provider, model: route.model, signal: stream.controller.signal,
        quotaChargeRemaining: config.llm.quota.monthlyTokenQuota !== 0 ? quotaOutcome.reservedTokens : undefined,
        nextCallIndex: () => { const index = callIndex; callIndex += 1; return index; },
      };
      try {
        let usage: WorkflowUsageSummary;
        if (workflowId === 'plan-generation' && planInput) {
          const outcome = await executePlanGeneration(ctx, planInput, { onChunk: emit }, now);
          usage = outcome.usage;
        } else if (workflowId === 'quick-check-generate') {
          const outcome = await executeQuickCheckGenerate(ctx, body, { onChunk: emit });
          usage = outcome.usage;
          events.push({ event: 'chunk', data: { type: 'response', text: JSON.stringify(outcome.result), result: outcome.result } });
          write(sseFrame('chunk', { type: 'response', text: JSON.stringify(outcome.result), result: outcome.result }));
        } else if (workflowId === 'quick-check-evaluate') {
          const outcome = await executeQuickCheckEvaluate(ctx, body, { onChunk: emit });
          usage = outcome.usage;
          events.push({ event: 'chunk', data: { type: 'response', text: JSON.stringify(outcome.result), result: outcome.result } });
          write(sseFrame('chunk', { type: 'response', text: JSON.stringify(outcome.result), result: outcome.result }));
        } else if (workflowId === 'review-tutor') {
          const outcome = await executeReviewTutor(ctx, body, { onChunk: emit });
          usage = outcome.usage;
          events.push({ event: 'chunk', data: { type: 'response', text: JSON.stringify(outcome.result), result: outcome.result } });
          write(sseFrame('chunk', { type: 'response', text: JSON.stringify(outcome.result), result: outcome.result }));
        } else if (workflowId === 'review-scoring') {
          const outcome = await executeReviewScoring(ctx, body, { onChunk: emit });
          usage = outcome.usage;
          events.push({ event: 'chunk', data: { type: 'response', text: JSON.stringify(outcome.result), result: outcome.result } });
          write(sseFrame('chunk', { type: 'response', text: JSON.stringify(outcome.result), result: outcome.result }));
        } else if (studyInput && studyNote) {
          const outcome = await executeStudyTaskGeneration(ctx, studyNote.note, studyNote.ancestorTitles, { onChunk: emit });
          usage = outcome.usage;
        } else {
          throw new ApiError(500, 'internal_error', '工作流执行失败。');
        }
        const endData = { usage };
        events.push({ event: 'end', data: endData });
        // Persist the completed result BEFORE the client sees `end`, so an immediate
        // retry with the same key observes a completed row (replay) rather than a
        // still-pending claim. This also clears the pending marker.
        const stored: StoredAiResult = { workflowId, requestId, events, usage };
        await completeAiClaim(db, { userId: view.userId, idempotencyKey, requestId, result: stored })
          .then(owned => { completed = owned; })
          .catch(() => undefined);
        write(sseFrame('end', endData));
        closed = true;
        try { reply.raw.end(); } catch { /* socket closed */ }
      } catch (error) {
        let payload: Record<string, unknown>;
        if (error instanceof CancelledError || stream.cancelled || stream.controller.signal.aborted) {
          payload = { code: 'cancelled', message: disconnected ? '连接已断开，模型调用已停止。' : '已取消本次生成。', retryable: false };
        } else if (error instanceof ApiError) {
          payload = {
            code: error.code, message: error.message, retryable: error.retryable,
            ...(error.retryAfterSeconds ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
          };
        } else {
          payload = { code: 'internal_error', message: '服务暂时无法完成请求，请稍后重试。', retryable: true };
        }
        // Release the pending claim BEFORE the client sees the error so an immediate same-key
        // retry cannot race the finally block and receive a stale 409.
        await failAiClaim(db, { userId: view.userId, idempotencyKey, requestId }).catch(() => undefined);
        claimReleased = true;
        events.push({ event: 'error', data: payload });
        write(sseFrame('error', payload));
        closed = true;
        try { reply.raw.end(); } catch { /* socket closed */ }
      } finally {
        clearInterval(heartbeat);
        clearInterval(cancelPoll);
        reply.raw.off('close', onClose);
        stream.markFinished();
      }
    } finally {
      if (touchTimer) clearInterval(touchTimer);
      // markFinished is idempotent: release the adopted stream slot even if a throw happened
      // after adoption but before the inner stream try/finally was entered.
      activeStream?.markFinished();
      // Release the pre-acquired slot if the stream never adopted it (failure before SSE start).
      if (slot) slot.release();
      // Never leave a pending claim or a held quota reservation behind: a failed,
      // cancelled or disconnected stream releases the key so the same request can
      // be retried (and no permanent lock or phantom quota usage remains).
      if (!completed && !claimReleased) await failAiClaim(db, { userId: view.userId, idempotencyKey, requestId });
      if (quotaReserved) await releaseMonthlyQuota(db, view.userId, requestId);
    }
  });
}

export { runIdempotent };
