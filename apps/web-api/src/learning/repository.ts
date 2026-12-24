import type { Sql } from '../db.js';

export interface AppendRowInput {
  id: string;
  type: string;
  occurredAt: string;
  payload: Record<string, unknown>;
  noteId?: string | null;
}

export interface AppendOutcome { accepted: string[]; duplicated: string[] }

const MAX_BATCH = 200;

function assertId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 300 && !/[<>"\u0000-\u001f]/u.test(value);
}

function assertOccurredAt(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value));
}

export { MAX_BATCH, assertId, assertOccurredAt };

/**
 * Inserts a batch of append-only rows with stable ids. `ON CONFLICT DO NOTHING` makes
 * repeated/concurrent submissions idempotent; accepted/duplicated lists are derived
 * from the returned ids, never from a client echo.
 */
export async function appendBatch(
  sql: Sql,
  table: 'learning_episodes' | 'learning_events' | 'review_records',
  columns: { typeColumn: 'episode_type' | 'kind' | 'review_kind'; noteColumn?: boolean },
  workspaceId: string,
  userId: string,
  rows: Array<AppendRowInput & { noteId?: string | null }>,
): Promise<AppendOutcome> {
  const accepted: string[] = [];
  const duplicated: string[] = [];
  for (const row of rows) {
    const where = columns.noteColumn
      ? `INSERT INTO ${table}(workspace_id, id, user_id, ${columns.typeColumn}, note_id, occurred_at, payload)
         VALUES($1,$2,$3,$4,$5,$6::timestamptz,$7::jsonb)
         ON CONFLICT (workspace_id, id) DO NOTHING RETURNING id`
      : `INSERT INTO ${table}(workspace_id, id, user_id, ${columns.typeColumn}, occurred_at, payload)
         VALUES($1,$2,$3,$4,$5::timestamptz,$6::jsonb)
         ON CONFLICT (workspace_id, id) DO NOTHING RETURNING id`;
    const kind = row.type;
    const params = columns.noteColumn
      ? [workspaceId, row.id, userId, kind, row.noteId ?? null, row.occurredAt, JSON.stringify(row.payload)]
      : [workspaceId, row.id, userId, kind, row.occurredAt, JSON.stringify(row.payload)];
    const result = await sql.query<{ id: string }>(where, params);
    if (result.rows[0]) accepted.push(row.id); else duplicated.push(row.id);
  }
  return { accepted, duplicated };
}

/** Lists the caller's episodes/events within an optional occurrence window (newest first). */
export async function listRows(sql: Sql, table: 'learning_episodes' | 'learning_events' | 'review_records', workspaceId: string, userId: string, options: { since?: string; limit?: number } = {}): Promise<Array<{ id: string; occurredAt: string; payload: Record<string, unknown>; kind: string; noteId: string | null }>> {
  const limit = Math.max(1, Math.min(2000, options.limit ?? 500));
  const clauses = ['workspace_id=$1', 'user_id=$2'];
  const params: unknown[] = [workspaceId, userId];
  if (options.since !== undefined) { params.push(options.since); clauses.push(`occurred_at >= $${params.length}::timestamptz`); }
  params.push(limit);
  const typeColumn = table === 'learning_episodes' ? 'episode_type' : table === 'learning_events' ? 'kind' : 'review_kind';
  const noteExpr = table === 'review_records' ? 'note_id' : 'NULL AS note_id';
  const result = await sql.query<{ id: string; occurred_at: Date; payload: Record<string, unknown>; kind: string; note_id: string | null }>(
    `SELECT id, occurred_at, payload, ${typeColumn} AS kind, ${noteExpr}
       FROM ${table} WHERE ${clauses.join(' AND ')} ORDER BY occurred_at DESC LIMIT $${params.length}`,
    params);
  return result.rows.map(row => ({ id: row.id, occurredAt: new Date(row.occurred_at).toISOString(), payload: row.payload, kind: row.kind, noteId: row.note_id }));
}
