import type { Database } from '../db.js';
import { ApiError } from '../errors.js';
import { appendBatch, type AppendOutcome } from './repository.js';
import { parseEventBatch } from './eventsService.js';
import { applyReviewOutcome } from '../shared/learning/index.js';
import { isValidIanaTimezone } from '../userState/kinds.js';
import { bumpNoteVersion } from '../notes/repository.js';

export interface ReviewRecordResult extends AppendOutcome {
  noteStates: Array<{ noteId: string; version: number }>;
}

/** Reads the caller's IANA timezone from settings (default UTC when missing/invalid). */
export async function loadUserTimezone(db: { query<R = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: R[] }> }, userId: string, workspaceId: string): Promise<string> {
  try {
    const result = await db.query<{ value: { timezone?: unknown } }>(
      'SELECT value FROM user_settings WHERE user_id=$1 AND workspace_id=$2 AND kind=$3', [userId, workspaceId, 'settings']);
    const zone = result.rows[0]?.value?.timezone;
    return typeof zone === 'string' && isValidIanaTimezone(zone) ? zone : 'UTC';
  } catch { return 'UTC'; }
}

interface ReviewPayloadShape { rating?: unknown; overallScore?: unknown; avgScore?: unknown; reviewedAt?: unknown }

/**
 * Appends review records and applies DSR updates to the bound notes in the SAME
 * transaction. Only newly accepted records schedule; duplicated ids never re-schedule.
 * Memory-only ratings refresh recency/counters; rated reviews update difficulty/stability.
 */
export async function appendReviewRecords(db: Database, context: { workspaceId: string; userId: string }, input: unknown): Promise<ReviewRecordResult> {
  const records = parseEventBatch(input, 'records');
  const noteIds = [...new Set(records.map(record => record.noteId as string))];
  return db.transaction(async sql => {
    // Lock and verify every bound note up front (workspace + live + project/knowledge both allowed).
    const notes = await sql.query<{ id: string; version: number; note_type: string; deleted_at: Date | null }>(
      'SELECT id, version, note_type, deleted_at FROM notes WHERE workspace_id=$1 AND id = ANY($2::text[]) FOR UPDATE', [context.workspaceId, noteIds]);
    const found = new Map(notes.rows.map(row => [row.id, row]));
    for (const noteId of noteIds) {
      const note = found.get(noteId);
      if (!note || note.deleted_at) throw new ApiError(404, 'not_found', '笔记不存在。');
    }
    const accepted = await appendBatch(sql, 'review_records', { typeColumn: 'review_kind', noteColumn: true }, context.workspaceId, context.userId, records);
    const acceptedSet = new Set(accepted.accepted);
    const stateResult = new Map<string, { version: number; dsrState: Record<string, unknown> }>();
    for (const record of records) {
      if (!acceptedSet.has(record.id)) continue; // duplicated ids never re-schedule
      const noteId = record.noteId as string;
      const state = (await sql.query<{ data: Record<string, unknown> }>(
        'SELECT data FROM note_user_states WHERE workspace_id=$1 AND note_id=$2 AND user_id=$3', [context.workspaceId, noteId, context.userId])).rows[0];
      const current = state?.data ?? {};
      const payload = record.payload as ReviewPayloadShape;
      const dsrState = current.dsrState && typeof current.dsrState === 'object' && !Array.isArray(current.dsrState)
        ? current.dsrState as Record<string, unknown> : undefined;
      const rating = typeof payload.rating === 'string' && ['again', 'hard', 'good', 'easy'].includes(payload.rating) ? payload.rating as 'again' | 'hard' | 'good' | 'easy' : null;
      const overallScore = typeof payload.overallScore === 'number' && Number.isFinite(payload.overallScore) ? payload.overallScore : undefined;
      const avgScore = typeof payload.avgScore === 'number' && Number.isFinite(payload.avgScore) ? payload.avgScore : undefined;
      const reviewedAt = validTimestamp(payload.reviewedAt) ?? record.occurredAt;
      let nextDsr: Record<string, unknown>;
      if (rating) {
        nextDsr = applyReviewOutcome(dsrState as Parameters<typeof applyReviewOutcome>[0], {
          rating, reviewedAt, ...(overallScore !== undefined ? { overallScore } : {}), ...(avgScore !== undefined ? { avgScore } : {}),
        }) as unknown as Record<string, unknown>;
      } else {
        // Project/restatement reviews without a four-button rating refresh recency and counters only.
        const assistant = (dsrState ?? { difficulty: 5, stability: 2, lastReviewedAt: null, reviewCount: 0, consecutiveCorrect: 0, consecutiveWrong: 0 }) as Record<string, unknown>;
        const successful = typeof overallScore !== 'number' || overallScore >= 60;
        nextDsr = {
          ...assistant,
          lastReviewedAt: reviewedAt,
          reviewCount: Number(assistant.reviewCount ?? 0) + 1,
          consecutiveCorrect: successful ? Number(assistant.consecutiveCorrect ?? 0) + 1 : 0,
          consecutiveWrong: successful ? 0 : Number(assistant.consecutiveWrong ?? 0) + 1,
          ...(overallScore !== undefined ? { conceptMastery: Math.max(0, Math.min(100, Math.round(overallScore))), conceptMasterySamples: Number(assistant.conceptMasterySamples ?? 0) + 1 } : {}),
        };
      }
      const nextData = { ...current, dsrState: nextDsr };
      const version = await bumpNoteVersion(sql, context.workspaceId, noteId, context.userId);
      await sql.query(
        `INSERT INTO note_user_states(workspace_id, note_id, user_id, data, version, updated_at) VALUES($1,$2,$3,$4::jsonb,$5,now())
         ON CONFLICT (workspace_id, note_id, user_id) DO UPDATE SET data=EXCLUDED.data, version=EXCLUDED.version, updated_at=now()`,
        [context.workspaceId, noteId, context.userId, JSON.stringify(nextData), version]);
      stateResult.set(noteId, { version, dsrState: nextDsr });
    }
    return { ...accepted, noteStates: [...stateResult.entries()].map(([noteId, value]) => ({ noteId, version: value.version })) };
  });
}

function validTimestamp(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value)) ? value : null;
}
