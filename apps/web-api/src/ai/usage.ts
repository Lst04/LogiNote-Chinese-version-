import { randomUUID } from 'node:crypto';
import type { Database, Sql } from '../db.js';
import { ApiError } from '../errors.js';
import type { LlmQuotaConfig } from '../llm/config.js';

export type LlmUsageStatus = 'reserved' | 'succeeded' | 'failed' | 'cancelled';

export interface UsageReservation {
  id: string;
  requestId: string;
  callIndex: number;
  workflowId: string;
  providerId: string;
  model: string;
}

export function newRequestId(): string { return randomUUID(); }

/** Start of the current calendar month in UTC (used for monthly token quota). */
export function monthStartUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
}

/** First instant of next calendar month UTC (Retry-After target). */
export function nextMonthStartUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
}

/** Retry-After for quota rejection: seconds until next month UTC (clamped to 31 days). */
function quotaRetryAfter(now: Date): number {
  return Math.max(1, Math.min(31 * 86_400, Math.ceil((nextMonthStartUtc(now).getTime() - now.getTime()) / 1000)));
}

function quotaExceeded(now: Date, limit: number, used: number, held = 0): ApiError {
  const retryAfterSeconds = quotaRetryAfter(now);
  return new ApiError(429, 'quota_exceeded', `本月模型用量配额已用尽，请在 ${retryAfterSeconds} 秒后（下月）再试。`, true, retryAfterSeconds, {
    limit, used, held,
  });
}

async function monthlyUsedTokens(sql: Sql, userId: string, now: Date): Promise<number> {
  const result = await sql.query<{ used: string }>(
    `SELECT COALESCE(SUM(input_tokens + output_tokens), 0)::text AS used FROM llm_usage WHERE user_id=$1 AND created_at >= $2`,
    [userId, monthStartUtc(now)]);
  return Number(result.rows[0]?.used ?? 0);
}

/** Sum of tokens held by in-flight quota reservations (each row lives only while its stream runs). */
async function heldReservationTokens(sql: Sql, userId: string): Promise<number> {
  const result = await sql.query<{ held: string }>(
    `SELECT COALESCE(SUM(reserved_tokens), 0)::text AS held FROM llm_quota_reservations WHERE user_id=$1 AND status='held'`,
    [userId]);
  return Number(result.rows[0]?.held ?? 0);
}

export interface QuotaReservationOutcome {
  /** Tokens held for this request (0 when the monthly quota is unlimited). */
  reservedTokens: number;
  usedTokens: number;
  limit: number;
}

/**
 * Atomically admits one workflow stream against the monthly token quota.
 *
 * Under the per-user quota advisory lock it (1) reclaims stale held
 * reservations (owner crashed; older than `reservationTtlMs`), (2) sums
 * current-UTC-month usage plus held reservations, (3) rejects with 429 when the
 * limit is already covered, and (4) inserts a held reservation estimated from the
 * workflow prompts/output budget, clamped to the remaining quota. The reservation
 * is released on success/failure/cancel, counts against concurrent requests, and
 * is touched periodically while the owning stream is alive (`touchMonthlyQuotaReservation`).
 * The route derives `reservationTtlMs` from the configured stream total timeout
 * (`max(60 min, total timeout + 60 s)`; 60 min when total timeout is disabled) so a
 * live stream is not reclaimed before it can finish.
 */
export const QUOTA_RESERVATION_TTL_MS = 60 * 60_000;

/**
 * Pre-flight quota check without holding a reservation (used before creating a
 * long-running business job). Under the per-user quota advisory lock, rejects
 * with 429 quota_exceeded when current-month usage plus held reservations
 * already covers the monthly limit. Quota 0 = unlimited (no-op).
 */
export async function assertMonthlyQuotaAvailable(sql: Sql, input: { userId: string; quota: LlmQuotaConfig; now: Date }): Promise<void> {
  const limit = input.quota.monthlyTokenQuota;
  if (limit === 0) return;
  await sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`loginote:llm-quota:${input.userId}`]);
  const usedTokens = await monthlyUsedTokens(sql, input.userId, input.now);
  const held = await heldReservationTokens(sql, input.userId);
  if (usedTokens + held >= limit) throw quotaExceeded(input.now, limit, usedTokens, held);
}

export async function reserveMonthlyQuota(db: Database, input: {
  userId: string;
  requestId: string;
  quota: LlmQuotaConfig;
  now: Date;
  estimatedTokens: number;
  /** Stale-after window for held reservations; defaults to 60 minutes. */
  reservationTtlMs?: number;
}): Promise<QuotaReservationOutcome> {
  const limit = input.quota.monthlyTokenQuota;
  if (limit === 0) return { reservedTokens: 0, usedTokens: 0, limit };
  const reservationTtlMs = Math.max(1, input.reservationTtlMs ?? QUOTA_RESERVATION_TTL_MS);
  return db.transaction(async sql => {
    await sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`loginote:llm-quota:${input.userId}`]);
    // Stale reservations come from instances that died mid-stream (live streams touch updated_at); reclaim them.
    await sql.query(
      `DELETE FROM llm_quota_reservations WHERE user_id=$1 AND status='held' AND updated_at < now() - ($2::bigint * interval '1 millisecond')`,
      [input.userId, reservationTtlMs]);
    const usedTokens = await monthlyUsedTokens(sql, input.userId, input.now);
    const held = await heldReservationTokens(sql, input.userId);
    if (usedTokens + held >= limit) throw quotaExceeded(input.now, limit, usedTokens, held);
    const remaining = limit - usedTokens - held;
    const estimate = Math.max(1, Math.round(input.estimatedTokens));
    const reservedTokens = Math.min(remaining, estimate);
    await sql.query(
      'INSERT INTO llm_quota_reservations(user_id, request_id, reserved_tokens) VALUES($1,$2,$3) ON CONFLICT (user_id, request_id) DO NOTHING',
      [input.userId, input.requestId, reservedTokens]);
    return { reservedTokens, usedTokens, limit };
  });
}

/** Refreshes `updated_at` of a held reservation for a live stream (prevents reclaim while active). */
export async function touchMonthlyQuotaReservation(db: Database, userId: string, requestId: string): Promise<void> {
  await db.query(
    `UPDATE llm_quota_reservations SET updated_at=now() WHERE user_id=$1 AND request_id=$2 AND status='held'`,
    [userId, requestId]).catch(() => undefined);
}

/** Releases a held quota reservation (no-op when quota is unlimited or the row is already gone). */
export async function releaseMonthlyQuota(db: Database, userId: string, requestId: string): Promise<void> {
  await db.query('DELETE FROM llm_quota_reservations WHERE user_id=$1 AND request_id=$2', [userId, requestId]).catch(() => undefined);
}


/** Sums current-month usage for reporting/tests. */
export async function monthlyUsageTokens(db: Database, userId: string, now: Date): Promise<{ inputTokens: number; outputTokens: number }> {
  const result = await db.query<{ input: string; output: string }>(
    `SELECT COALESCE(SUM(input_tokens), 0)::text AS input, COALESCE(SUM(output_tokens), 0)::text AS output
     FROM llm_usage WHERE user_id=$1 AND created_at >= $2`, [userId, monthStartUtc(now)]);
  return { inputTokens: Number(result.rows[0]?.input ?? 0), outputTokens: Number(result.rows[0]?.output ?? 0) };
}

/** Inserts a reserved llm_usage row before an upstream call; returns its id/call_index. */
export async function reserveUsage(db: Database, input: {
  userId: string; workspaceId: string; workflowId: string; providerId: string; model: string;
  requestId: string; callIndex: number; idempotencyKey?: string | null;
}): Promise<UsageReservation> {
  const result = await db.query<{ id: string }>(
    `INSERT INTO llm_usage(user_id, workspace_id, workflow_id, provider_id, model, request_id, call_index, idempotency_key, status)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,'reserved') RETURNING id`,
    [input.userId, input.workspaceId, input.workflowId, input.providerId, input.model, input.requestId, input.callIndex, input.idempotencyKey ?? null]);
  return { id: result.rows[0].id, requestId: input.requestId, callIndex: input.callIndex, workflowId: input.workflowId, providerId: input.providerId, model: input.model };
}

/** Updates a reserved row to its final status/token/latency values. */
export async function settleUsage(db: Database, id: string, input: {
  status: Exclude<LlmUsageStatus, 'reserved'>;
  inputTokens?: number; outputTokens?: number; latencyMs?: number; errorCode?: string | null; estimated?: boolean;
}): Promise<void> {
  await db.query(
    `UPDATE llm_usage SET status=$2, input_tokens=GREATEST(0,$3), output_tokens=GREATEST(0,$4), latency_ms=$5, error_code=$6,
       estimated=COALESCE($7, estimated), completed_at=now()
     WHERE id=$1 AND status='reserved'`,
    [id, input.status, Math.max(0, Math.round(input.inputTokens ?? 0)), Math.max(0, Math.round(input.outputTokens ?? 0)),
      input.latencyMs === undefined ? null : Math.max(0, Math.round(input.latencyMs)), input.errorCode ?? null,
      input.estimated === undefined ? null : input.estimated]);
}
