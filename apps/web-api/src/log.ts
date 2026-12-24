/** Structured JSON-lines logging restricted to safe metadata fields. */
export interface SafeRequestLog {
  requestId: string;
  method: string;
  route: string;
  status: number;
  durationMs: number;
  errorCode?: string;
}

export type SafeLogger = (entry: Record<string, unknown>) => void;

/** Only whitelisted primitives ever reach logs; no bodies, headers, keys or SQL. */
export function sanitizeLogEntry(entry: SafeRequestLog): SafeRequestLog {
  return {
    requestId: String(entry.requestId),
    method: String(entry.method).slice(0, 16),
    route: String(entry.route).slice(0, 200),
    status: Number(entry.status) || 0,
    durationMs: Math.max(0, Math.round(Number(entry.durationMs) || 0)),
    ...(entry.errorCode ? { errorCode: String(entry.errorCode).slice(0, 80) } : {}),
  };
}

export function stdoutJsonLogger(entry: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

/**
 * Diagnostics events carry only safe whitelisted fields (`event` + short
 * `code`, optional requestId/jobId/documentId hashes are NOT included). Bodies,
 * paths, hashes, query text and secrets never pass through this function.
 */
const SAFE_EVENT_PATTERN = /^[a-z][a-z0-9_]{0,79}$/;
export function sanitizeEventLog(entry: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  if (typeof entry.event === 'string' && SAFE_EVENT_PATTERN.test(entry.event)) output.event = entry.event;
  if (typeof entry.code === 'string' && SAFE_EVENT_PATTERN.test(entry.code)) output.code = entry.code;
  if (typeof entry.requestId === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(entry.requestId)) output.requestId = entry.requestId;
  if (typeof entry.jobId === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(entry.jobId)) output.jobId = entry.jobId;
  return output;
}

export function defaultRequestLogger(entry: SafeRequestLog): void {
  stdoutJsonLogger(sanitizeLogEntry(entry) as unknown as Record<string, unknown>);
}

/** Production diagnostic logger for documented safe events (integrity failures, index outcomes). */
export function stdoutEventLogger(entry: Record<string, unknown>): void {
  const safe = sanitizeEventLog(entry);
  if (Object.keys(safe).length > 0) stdoutJsonLogger(safe);
}
