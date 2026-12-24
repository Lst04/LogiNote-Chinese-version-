import type { Database, Sql } from '../db.js';
import { ApiError } from '../errors.js';

/** Stored SSE events for a completed AI workflow stream (replayed verbatim on retries). */
export interface StoredAiEvent { event: 'stream' | 'chunk' | 'end' | 'error'; data: unknown }
export interface StoredAiResult {
  workflowId: string;
  requestId: string;
  events: StoredAiEvent[];
  usage?: { inputTokens: number; outputTokens: number; estimated: boolean; calls: number; cancelled?: boolean };
}

/** In-flight claim marker stored in idempotency_results.result while the stream runs. */
interface PendingMarker { pending: true; requestId: string; startedAt: string }
function isPendingMarker(value: unknown): value is PendingMarker {
  return Boolean(value) && typeof value === 'object' && (value as { pending?: unknown }).pending === true;
}

export interface AiIdempotencyClaim {
  /** `claimed` means this request owns the key and must run; `replay` means a completed result is available. */
  kind: 'claimed' | 'replay';
  /** Replayed result (only for `kind: 'replay'`). */
  stored?: StoredAiResult;
}

export const AI_STREAM_OPERATION = 'ai.workflow';
/**
 * Minimum age of a pending claim before a retry may treat it as abandoned (owner
 * crashed). The route raises this above the configured stream total timeout so a
 * live request is never reclaimed while it can still complete.
 */
export const AI_PENDING_CLAIM_TTL_MS = 10 * 60_000;

/**
 * Atomically claims `(user_id, idempotency_key)` for an AI workflow stream before
 * any upstream call or other await (the claim transaction is the first write),
 * using a per-key `pg_advisory_xact_lock`. Concurrency-safe across API instances:
 *
 * - No row → insert `{pending:true, requestId}` and return `claimed`.
 * - Complete row, same operation+payload → `replay` (no upstream call, no billing).
 * - Complete row, different operation/payload → 409 idempotency_conflict.
 * - Pending row owned by another in-flight request → 409 idempotency_conflict
 *   (retryable); a pending row older than `staleAfterMs` (owner crashed or
 *   process restarted) is reclaimed by overwriting it and returning `claimed`.
 *
 * The caller MUST finish the claim (`completeAiClaim` or `failAiClaim`) in a
 * finally block so a crash does not hold the key forever (TTL reclaim is the
 * second safety net).
 */
export async function claimAiStream(db: Database, input: {
  userId: string;
  idempotencyKey: string;
  operation: string;
  fingerprint: string;
  requestId: string;
  now: Date;
  /** Pending marker older than this may be reclaimed by a retry. */
  staleAfterMs?: number;
}): Promise<AiIdempotencyClaim> {
  const staleAfter = input.staleAfterMs ?? AI_PENDING_CLAIM_TTL_MS;
  return db.transaction(async sql => {
    await sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`loginote:idem:${input.userId}:${input.idempotencyKey}`]);
    // Compare against DB time (same clock that writes updated_at) so API clock skew cannot cause wrong reclaims.
    const existing = await sql.query<{ operation: string; payload_hash: string; result: StoredAiResult | PendingMarker; stale: boolean }>(
      `SELECT operation, payload_hash, result,
              (updated_at < now() - ($3::bigint * interval '1 millisecond')) AS stale
       FROM idempotency_results WHERE user_id=$1 AND idempotency_key=$2`,
      [input.userId, input.idempotencyKey, staleAfter]);
    const row = existing.rows[0];
    if (row) {
      if (row.operation !== input.operation || row.payload_hash !== input.fingerprint) {
        throw new ApiError(409, 'idempotency_conflict', '同一个幂等键不能用于不同请求。');
      }
      if (!isPendingMarker(row.result)) {
        return { kind: 'replay' as const, stored: row.result as StoredAiResult };
      }
      if (!row.stale) {
        throw new ApiError(409, 'idempotency_conflict', '相同请求正在处理中，请等待完成或稍后重试。', true, 2);
      }
      // Reclaim an abandoned pending claim (owner crashed or was restarted mid-stream).
      await sql.query(
        'UPDATE idempotency_results SET result=$3::jsonb, updated_at=now() WHERE user_id=$1 AND idempotency_key=$2',
        [input.userId, input.idempotencyKey, JSON.stringify(pendingMarker(input))]);
      return { kind: 'claimed' as const };
    }
    await sql.query(
      'INSERT INTO idempotency_results(user_id, idempotency_key, operation, payload_hash, result) VALUES($1,$2,$3,$4,$5::jsonb)',
      [input.userId, input.idempotencyKey, input.operation, input.fingerprint, JSON.stringify(pendingMarker(input))]);
    return { kind: 'claimed' as const };
  });
}

function pendingMarker(input: { requestId: string; now: Date }): PendingMarker {
  return { pending: true, requestId: input.requestId, startedAt: input.now.toISOString() };
}

/**
 * Stores the completed SSE result so a retry with the same key+body replays it
 * without model calls or billing. Only the request that still owns the pending
 * marker may complete it (a reclaimed key is owned by the newer request).
 * Returns true when the completed result was stored.
 */
export async function completeAiClaim(db: Database, input: {
  userId: string; idempotencyKey: string; requestId: string; result: StoredAiResult;
}): Promise<boolean> {
  const result = await db.query(
    `UPDATE idempotency_results SET result=$4::jsonb, updated_at=now()
     WHERE user_id=$1 AND idempotency_key=$2 AND (result->>'pending')::boolean IS TRUE AND result->>'requestId' = $3`,
    [input.userId, input.idempotencyKey, input.requestId, JSON.stringify(input.result)]);
  return (result.rowCount ?? 0) > 0;
}

/** Refreshes `updated_at` of a pending claim owned by `requestId` (prevents reclaim while the stream is alive). */
export async function touchAiClaim(db: Database, input: {
  userId: string; idempotencyKey: string; requestId: string;
}): Promise<void> {
  await db.query(
    `UPDATE idempotency_results SET updated_at=now()
     WHERE user_id=$1 AND idempotency_key=$2 AND (result->>'pending')::boolean IS TRUE AND result->>'requestId' = $3`,
    [input.userId, input.idempotencyKey, input.requestId]).catch(() => undefined);
}

/**
 * Releases a claimed key after a failed/cancelled/aborted stream so a retry can
 * start again (no permanent lock). The pending row is deleted only when this
 * request still owns it; a completed result is never erased.
 */
export async function failAiClaim(db: Database, input: {
  userId: string; idempotencyKey: string; requestId: string;
}): Promise<void> {
  await releaseAiClaim(db, input.userId, input.idempotencyKey, input.requestId);
}

async function releaseAiClaim(sql: Sql, userId: string, idempotencyKey: string, requestId: string): Promise<void> {
  await sql.query(
    `DELETE FROM idempotency_results
     WHERE user_id=$1 AND idempotency_key=$2 AND (result->>'pending')::boolean IS TRUE AND result->>'requestId' = $3`,
    [userId, idempotencyKey, requestId]).catch(() => undefined);
}

/** Exported for tests: true when the stored row is still an in-flight claim owned by `requestId`. */
export async function isPendingAiClaim(db: Database, userId: string, idempotencyKey: string, requestId?: string): Promise<boolean> {
  const result = await db.query<{ pending: boolean; request_id: string }>(
    `SELECT (result->>'pending')::boolean AS pending, result->>'requestId' AS request_id
     FROM idempotency_results WHERE user_id=$1 AND idempotency_key=$2`,
    [userId, idempotencyKey]);
  const row = result.rows[0];
  if (!row?.pending) return false;
  return requestId === undefined || row.request_id === requestId;
}
