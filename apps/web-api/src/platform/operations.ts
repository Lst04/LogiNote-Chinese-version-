import { createHash } from 'node:crypto';
import type { Database, Sql } from '../db.js';
import { ApiError, requireValue } from '../errors.js';

/** Stable JSON makes object key order irrelevant to retry matching (same approach as community-api). */
export function canonicalJson(value: unknown, maxBytes = 1_000_000): string {
  const seen = new Set<object>();
  const normalize = (item: unknown): unknown => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
    if (typeof item === 'number') { requireValue(Number.isFinite(item), 400, 'invalid_request', 'JSON 数值必须有限。'); return item; }
    if (item instanceof Date) { requireValue(Number.isFinite(item.getTime()), 400, 'invalid_request', '日期无效。'); return item.toISOString(); }
    requireValue(!!item && typeof item === 'object', 400, 'invalid_request', '请求必须是可序列化的 JSON。');
    requireValue(!seen.has(item), 400, 'invalid_request', 'JSON 不能包含循环引用。');
    seen.add(item);
    let normalized: unknown;
    if (Array.isArray(item)) normalized = item.map(normalize);
    else {
      requireValue(Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null, 400, 'invalid_request', '请求必须是普通 JSON 对象。');
      const record: Record<string, unknown> = Object.create(null);
      for (const key of Object.keys(item).sort()) record[key] = normalize((item as Record<string, unknown>)[key]);
      normalized = record;
    }
    seen.delete(item);
    return normalized;
  };
  let encoded: string | undefined;
  try { encoded = JSON.stringify(normalize(value)); }
  catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof RangeError) throw new ApiError(413, 'payload_too_large', '请求内容嵌套过深或过大。');
    throw new ApiError(400, 'invalid_request', '请求必须是可序列化的 JSON。');
  }
  requireValue(encoded !== undefined, 400, 'invalid_request', '请求必须是可序列化的 JSON。');
  requireValue(Buffer.byteLength(encoded, 'utf8') <= maxBytes, 413, 'payload_too_large', '请求内容过大。');
  return encoded;
}

export const payloadFingerprint = (value: unknown, maxBytes = 1_000_000): string => createHash('sha256').update(canonicalJson(value, maxBytes), 'utf8').digest('hex');

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

export function isValidIdempotencyKey(value: unknown): value is string {
  return typeof value === 'string' && IDEMPOTENCY_KEY_PATTERN.test(value);
}

/** Reads and validates the `Idempotency-Key` header; missing/invalid → 400 idempotency_required. */
export function requireIdempotencyKey(header: string | string[] | undefined): string {
  const value = Array.isArray(header) ? header[0] : header;
  requireValue(isValidIdempotencyKey(value), 400, 'idempotency_required', '请提供有效的 Idempotency-Key（8–128 位字母、数字或 ._:-）。');
  return value as string;
}

/**
 * Executes `work` once per (user_id, idempotency_key) and replays the stored
 * result for retries. Same key with a different operation or payload → 409
 * idempotency_conflict. Mirrors community-api semantics keyed by user_id.
 */
export const IDEMPOTENCY_RETENTION_HOURS = 24;

/**
 * Replaces plaintext `activationCode` values in stored idempotency results with
 * null + `activationCodeUnavailable: true` once the matching code is consumed,
 * revoked or expired. Matching is by SHA-256 hex of the stored code (PostgreSQL
 * built-in sha256), same as activation_codes.code_hash.
 */
export async function redactIdempotencyActivationCodes(sql: Sql, codeHashes: string[]): Promise<number> {
  const hashes = [...new Set(codeHashes.filter(hash => /^[0-9a-f]{64}$/.test(hash)))];
  if (hashes.length === 0) return 0;
  const result = await sql.query(
    `UPDATE idempotency_results
       SET result = (result - 'activationCode') || '{"activationCode": null, "activationCodeUnavailable": true}'::jsonb
     WHERE result ? 'activationCode' AND result->>'activationCode' IS NOT NULL
       AND encode(sha256(convert_to(result->>'activationCode', 'UTF8')), 'hex') = ANY($1::text[])`,
    [hashes]);
  return result.rowCount ?? 0;
}

/** Opportunistic cleanup of idempotency records older than the retention window. */
export async function pruneIdempotencyResults(sql: Sql, now: Date): Promise<void> {
  await sql.query('DELETE FROM idempotency_results WHERE created_at < $1', [new Date(now.getTime() - IDEMPOTENCY_RETENTION_HOURS * 3_600_000)]);
}

export interface IdempotentReplayContext {
  sql: Sql;
  userId: string;
  key: string;
  operation: string;
  /** Return a sanitized result (may also update the stored row); return original to replay unchanged. */
  validateReplay?: (stored: unknown, sql: Sql) => Promise<unknown>;
}

export async function runIdempotent<T>(
  db: Database,
  userId: string,
  key: string,
  operation: string,
  payload: unknown,
  work: (sql: Sql) => Promise<T>,
  options: { validateReplay?: (stored: unknown, sql: Sql) => Promise<unknown>; maxPayloadBytes?: number } = {},
): Promise<T> {
  requireValue(isValidIdempotencyKey(key), 400, 'idempotency_required', '请提供有效的 Idempotency-Key（8–128 位字母、数字或 ._:-）。');
  requireValue(typeof operation === 'string' && operation.length > 0 && operation.length <= 120, 400, 'invalid_request', '操作名称无效。');
  const maxBytes = options.maxPayloadBytes ?? 1_000_000;
  const fingerprint = payloadFingerprint(payload, maxBytes);
  return db.transaction(async sql => {
    await sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1 || $2 || \':\' || $3, 0))', ['loginote:idem:', userId, key]);
    await pruneIdempotencyResults(sql, new Date());
    const existing = await sql.query<{ operation: string; payload_hash: string; result: unknown }>(
      'SELECT operation, payload_hash, result FROM idempotency_results WHERE user_id=$1 AND idempotency_key=$2', [userId, key]);
    if (existing.rows[0]) {
      requireValue(existing.rows[0].operation === operation && existing.rows[0].payload_hash === fingerprint,
        409, 'idempotency_conflict', '同一个幂等键不能用于不同请求。');
      if (!options.validateReplay) return existing.rows[0].result as T;
      const replayed = await options.validateReplay(existing.rows[0].result, sql);
      const encoded = canonicalJson(replayed);
      if (encoded !== canonicalJson(existing.rows[0].result)) {
        await sql.query('UPDATE idempotency_results SET result=$3::jsonb WHERE user_id=$1 AND idempotency_key=$2',
          [userId, key, encoded]);
      }
      return JSON.parse(encoded) as T;
    }
    const result = await work(sql);
    const encoded = canonicalJson(result, maxBytes);
    await sql.query('INSERT INTO idempotency_results(user_id, idempotency_key, operation, payload_hash, result) VALUES($1,$2,$3,$4,$5::jsonb)',
      [userId, key, operation, fingerprint, encoded]);
    return JSON.parse(encoded) as T;
  });
}

export interface Clock { (): Date }
export const systemClock: Clock = () => new Date();

/** PostgreSQL-backed fixed-window rate limiter keyed by arbitrary bucket string. */
export class RateLimiter {
  constructor(private readonly db: Database, private readonly clock: Clock = systemClock) {}

  async consume(bucket: string, limit: number, windowMs: number, cost = 1): Promise<{ remaining: number; resetAt: string }> {
    requireValue(typeof bucket === 'string' && bucket.length > 0 && bucket.length <= 240, 400, 'invalid_request', '限流范围无效。');
    requireValue(Number.isSafeInteger(limit) && limit > 0 && limit <= 1_000_000 && Number.isSafeInteger(cost) && cost > 0 && cost <= limit
      && Number.isFinite(windowMs) && windowMs > 0 && windowMs <= 86_400_000, 400, 'invalid_request', '限流参数不正确。');
    const now = this.clock(), reset = new Date(now.getTime() + windowMs);
    const result = await this.db.query<{ used: number; reset_at: Date }>(`INSERT INTO rate_limits(bucket, used, reset_at) VALUES($1, $2, $3)
      ON CONFLICT(bucket) DO UPDATE SET used = CASE WHEN rate_limits.reset_at <= $4 THEN EXCLUDED.used ELSE rate_limits.used + EXCLUDED.used END,
        reset_at = CASE WHEN rate_limits.reset_at <= $4 THEN EXCLUDED.reset_at ELSE rate_limits.reset_at END
      WHERE rate_limits.reset_at <= $4 OR rate_limits.used + EXCLUDED.used <= $5 RETURNING used, reset_at`,
    [bucket, cost, reset, now, limit]);
    if (!result.rows[0]) {
      const current = (await this.db.query<{ reset_at: Date }>('SELECT reset_at FROM rate_limits WHERE bucket=$1', [bucket])).rows[0];
      const seconds = Math.max(1, Math.min(86_400, Math.ceil(((current ? new Date(current.reset_at).getTime() : reset.getTime()) - now.getTime()) / 1000)));
      throw new ApiError(429, 'rate_limited', `操作过于频繁，请在 ${seconds} 秒后重试。`, true, seconds);
    }
    return { remaining: limit - result.rows[0].used, resetAt: new Date(result.rows[0].reset_at).toISOString() };
  }
}
