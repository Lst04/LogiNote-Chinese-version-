import type { Database, Sql } from '../db.js';
import { ApiError } from '../errors.js';
import { calendarDate, isReviewDue } from '../shared/learning/index.js';
import { loadUserTimezone } from './reviewService.js';

export interface ReadModelContext { workspaceId: string; userId: string; timezone: string; asOfDate: string; asOf: Date }

export async function readModelContext(db: Sql, workspaceId: string, userId: string, now: Date): Promise<ReadModelContext> {
  const timezone = await loadUserTimezone(db, userId, workspaceId);
  return { workspaceId, userId, timezone, asOfDate: calendarDate(now, timezone), asOf: now };
}

interface NoteRow { id: string; title: string; note_type: string; created_at: string; updated_at: string; data: Record<string, unknown>; version: number; parent_id: string | null }

async function loadNotes(sql: Sql, workspaceId: string, userId: string): Promise<NoteRow[]> {
  // Personal state (DSR etc.) lives in note_user_states; merge it over notes.data so read models see it.
  const result = await sql.query<NoteRow & { state: Record<string, unknown> | null }>(
    `SELECT n.id, n.title, n.note_type, n.created_at, n.updated_at, n.data, n.version, n.parent_id, s.data AS state
       FROM notes n
       LEFT JOIN note_user_states s ON s.workspace_id=n.workspace_id AND s.note_id=n.id AND s.user_id=$2
      WHERE n.workspace_id=$1 AND n.deleted_at IS NULL ORDER BY n.updated_at DESC`, [workspaceId, userId]);
  return result.rows.map(row => ({ ...row, data: { ...row.data, ...(row.state && typeof row.state === 'object' ? row.state : {}) } }));
}

function dsrOf(note: NoteRow): { difficulty: number; stability: number; lastReviewedAt: string | null; reviewCount: number; consecutiveCorrect: number; consecutiveWrong: number; conceptMastery?: number; conceptMasterySamples?: number } | null {
  const raw = note.data?.dsrState;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as ReturnType<typeof dsrOf>;
}

/** Mastery bands mirror the desktop masteryReadModel categories (current status only). */
function masteryBand(dsr: ReturnType<typeof dsrOf>): 'unassessed' | 'provisional' | 'needs_review' | 'stable' {
  if (!dsr || (dsr.conceptMasterySamples ?? 0) === 0) return 'unassessed';
  if (dsr.consecutiveWrong >= 2) return 'needs_review';
  if ((dsr.conceptMasterySamples ?? 0) >= 2 && (dsr.conceptMastery ?? 0) >= 60) return 'stable';
  return 'provisional';
}

/**
 * Mastery read model: per-knowledge-note DSR/mastery summary from notes, review
 * counts from review_records, and the stored mastery_timeline artifact when present.
 */
export async function masteryReadModel(db: Database, context: ReadModelContext, noteId?: string): Promise<Record<string, unknown>> {
  const notes = await loadNotes(db, context.workspaceId, context.userId);
  if (noteId !== undefined) {
    if (!notes.some(note => note.id === noteId)) throw new ApiError(404, 'not_found', '笔记不存在。');
  }
  const knowledge = notes.filter(note => note.note_type === 'knowledge' && (noteId === undefined || note.id === noteId));
  const reviewCounts = await db.query<{ note_id: string; count: string; last_at: Date | null }>(
    `SELECT note_id, count(*)::text AS count, max(occurred_at) AS last_at FROM review_records
      WHERE workspace_id=$1 AND user_id=$2 AND note_id = ANY($3::text[]) GROUP BY note_id`,
    [context.workspaceId, context.userId, knowledge.map(note => note.id)]);
  const counts = new Map(reviewCounts.rows.map(row => [row.note_id, { count: Number(row.count), lastAt: row.last_at ? new Date(row.last_at).toISOString() : null }]));
  const notesMastery = knowledge.map(note => {
    const dsr = dsrOf(note);
    return {
      noteId: note.id, title: note.title, band: masteryBand(dsr),
      reviewCount: counts.get(note.id)?.count ?? 0,
      lastReviewedAt: dsr?.lastReviewedAt ?? counts.get(note.id)?.lastAt ?? null,
      stability: dsr?.stability ?? null,
      difficulty: dsr?.difficulty ?? null,
      conceptMastery: dsr?.conceptMastery ?? null,
      conceptMasterySamples: dsr?.conceptMasterySamples ?? 0,
      consecutiveCorrect: dsr?.consecutiveCorrect ?? 0,
      consecutiveWrong: dsr?.consecutiveWrong ?? 0,
      updatedAt: note.updated_at,
    };
  });
  const timelineRow = (await db.query<{ payload: Record<string, unknown> | null; source_version: string | null; updated_at: Date }>(
    `SELECT payload, source_version, updated_at FROM generated_artifacts
      WHERE workspace_id=$1 AND kind='mastery_timeline' ORDER BY created_at DESC LIMIT 1`, [context.workspaceId])).rows[0];
  const timeline = timelineRow?.payload && typeof timelineRow.payload === 'object'
    ? timelineRow.payload as Record<string, unknown>
    : { version: 1, weeks: [], derived: true, reason: '尚无 mastery_timeline 产物，基于笔记与复习记录派生。' };
  const bands = { unassessed: 0, provisional: 0, needs_review: 0, stable: 0 };
  for (const row of notesMastery) bands[row.band as keyof typeof bands] += 1;
  return {
    timeline, notesMastery,
    summary: { knowledgeCount: notesMastery.length, bands, dueToday: knowledge.filter(note => isReviewDue(dsrOf(note), context.asOf.getTime())).length },
    timezone: context.timezone, asOfDate: context.asOfDate,
  };
}

/**
 * Profile read model: reuses the stored profile aggregate plus server-derived evidence
 * counts (notes by type, review activity in the local "today", cognition size).
 */
export async function profileReadModel(db: Database, context: ReadModelContext): Promise<Record<string, unknown>> {
  const profileRow = (await db.query<{ value: Record<string, unknown>; version: number }>(
    'SELECT value, version FROM user_settings WHERE user_id=$1 AND workspace_id=$2 AND kind=$3', [context.userId, context.workspaceId, 'profile'])).rows[0];
  const profile = profileRow?.value?.profile ?? null;
  const notes = await loadNotes(db, context.workspaceId, context.userId);
  const noteEvidence = { projectCount: notes.filter(note => note.note_type === 'project').length, knowledgeCount: notes.filter(note => note.note_type === 'knowledge').length };
  const localDay = await db.query<{ reviews: string; episodes: string }>(
    `SELECT
       (SELECT count(*)::text FROM review_records r WHERE r.workspace_id=$1 AND r.user_id=$2
         AND r.occurred_at >= (date_trunc('day', $3::timestamptz AT TIME ZONE $4) AT TIME ZONE $4)) AS reviews,
       (SELECT count(*)::text FROM learning_episodes e WHERE e.workspace_id=$1 AND e.user_id=$2
         AND e.occurred_at >= (date_trunc('day', $3::timestamptz AT TIME ZONE $4) AT TIME ZONE $4)) AS episodes`,
    [context.workspaceId, context.userId, context.asOf.toISOString(), context.timezone]).catch(() => ({ rows: [{ reviews: '0', episodes: '0' }] }));
  const cognitionCount = (await db.query<{ n: string }>(
    'SELECT count(*)::text AS n FROM cognition_items WHERE workspace_id=$1 AND deleted_at IS NULL', [context.workspaceId])).rows[0]?.n ?? '0';
  const reviewedKnowledge = notes.filter(note => note.note_type === 'knowledge' && dsrOf(note)?.lastReviewedAt).length;
  return {
    profile,
    profileVersion: profileRow?.version ?? 0,
    derived: {
      ...noteEvidence,
      reviewedKnowledge,
      cognitionItemCount: Number(cognitionCount),
      reviewsToday: Number(localDay.rows[0]?.reviews ?? 0),
      episodesToday: Number(localDay.rows[0]?.episodes ?? 0),
    },
    evidenceSummary: [
      `${noteEvidence.knowledgeCount} 个知识点，${reviewedKnowledge} 个已有复习记录`,
      `本地今日（${context.timezone}）复习 ${Number(localDay.rows[0]?.reviews ?? 0)} 次、学习事件 ${Number(localDay.rows[0]?.episodes ?? 0)} 条`,
    ].join('；'),
    timezone: context.timezone, asOfDate: context.asOfDate,
  };
}
