import type { Database, Sql } from '../db.js';
import { ApiError } from '../errors.js';
import { appendBatch, assertId, assertOccurredAt, MAX_BATCH, type AppendOutcome } from './repository.js';
import { exceedsJsonDepth } from '../notes/validation.js';

export interface AppendEventInput { id: string; type: string; occurredAt: string; payload: Record<string, unknown> }

const MAX_PAYLOAD_BYTES = 64 * 1024;

function validatePayload(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(422, 'validation_failed', '事件内容必须是对象。');
  if (exceedsJsonDepth(value, 16)) throw new ApiError(422, 'validation_failed', '事件内容嵌套过深。');
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded, 'utf8') > MAX_PAYLOAD_BYTES) throw new ApiError(413, 'payload_too_large', '事件内容过大。');
  return value as Record<string, unknown>;
}

function validateType(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 120) throw new ApiError(422, 'validation_failed', `${label}无效。`);
  return value;
}

/** Parses and validates append batches strictly (stable ids, ISO occurredAt, object payloads). */
export function parseEventBatch(input: unknown, field: 'events' | 'records'): Array<AppendEventInput & { noteId?: string }> {
  const body = input as { events?: unknown; records?: unknown } | null;
  const rows = body && typeof body === 'object' ? (body as Record<string, unknown>)[field] : undefined;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > MAX_BATCH) throw new ApiError(400, 'invalid_request', '批量事件数量无效。');
  const seen = new Set<string>();
  return rows.map((raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ApiError(422, 'validation_failed', '事件格式无效。');
    const record = raw as Record<string, unknown>;
    const allowed = field === 'records' ? ['id', 'noteId', 'occurredAt', 'kind', 'payload'] : ['id', 'type', 'occurredAt', 'payload'];
    if (Object.keys(record).some(key => !allowed.includes(key))) throw new ApiError(400, 'invalid_request', '事件包含不支持的字段。');
    if (!assertId(record.id)) throw new ApiError(422, 'validation_failed', '事件编号无效。');
    if (seen.has(record.id)) throw new ApiError(422, 'validation_failed', '同一批次的事件编号不能重复。');
    seen.add(record.id);
    if (!assertOccurredAt(record.occurredAt)) throw new ApiError(422, 'validation_failed', '事件时间无效。');
    const type = validateType(field === 'records' ? record.kind : record.type, '事件类型');
    const payload = validatePayload(record.payload);
    if (field === 'records') {
      if (!assertId(record.noteId)) throw new ApiError(422, 'validation_failed', '复习记录必须绑定有效笔记编号。');
      return { id: record.id, type, occurredAt: record.occurredAt, payload, noteId: record.noteId };
    }
    return { id: record.id, type, occurredAt: record.occurredAt, payload };
  });
}

/** Appends learning episodes (append-only, stable-id idempotent). */
export async function appendEpisodes(db: Database, context: { workspaceId: string; userId: string }, input: unknown): Promise<AppendOutcome> {
  const events = parseEventBatch(input, 'events');
  return db.transaction(sql => appendBatch(sql, 'learning_episodes', { typeColumn: 'episode_type' }, context.workspaceId, context.userId, events));
}

/** Appends generic learning events (flow statistics etc.). */
export async function appendLearningEvents(db: Database, context: { workspaceId: string; userId: string }, input: unknown): Promise<AppendOutcome> {
  const events = parseEventBatch(input, 'events');
  return db.transaction(sql => appendBatch(sql, 'learning_events', { typeColumn: 'kind' }, context.workspaceId, context.userId, events));
}

export type { Sql };
