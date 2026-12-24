import type { Database, Sql } from '../db.js';
import { ApiError } from '../errors.js';
import {
  noteBackupRevision, validateNoteBackupNotes, type NoteBackupRestoreMode,
} from '../shared/noteJsonBackup.js';
import type { NoteLike } from '../shared/types.js';
import { noteDtoFromRow, splitNoteForStorage } from './dto.js';
import { exceedsJsonDepth, validatePersonalStateField } from './validation.js';
import {
  bumpNoteVersion, deleteNoteState, insertNote, listNotes, lockNoteIds, lockWorkspaceImports,
  updateNote, upsertNoteState, type NoteRow,
} from './repository.js';
import { recomputeBacklinks } from './repository.js';

export interface ImportPreview { total: number; added: number; existing: number }
export interface ImportRestoreResult { added: number; replaced: number; skipped: number }

function validationError(message: string): ApiError {
  const clean = message.split('\n')[0].slice(0, 300);
  return new ApiError(422, 'validation_failed', '笔记备份未通过校验。', false, undefined, { issues: [{ path: 'notes', message: clean }] });
}

function parseIncomingNotes(value: unknown): Array<Record<string, unknown> & NoteLike> {
  try {
    return validateNoteBackupNotes<Record<string, unknown> & NoteLike>(value);
  } catch (error) {
    throw validationError(error instanceof Error ? error.message : '笔记备份校验失败');
  }
}

function rowToNoteItem(row: NoteRow, state?: Record<string, unknown>): Record<string, unknown> {
  return noteDtoFromRow(row, state) as Record<string, unknown>;
}

function stateFor(note: Record<string, unknown>): Record<string, unknown> {
  return splitNoteForStorage(note).state;
}

/** Preview: counts incoming notes vs ids already stored in the workspace (tombstones included). */
export async function previewImport(db: Database, context: { workspaceId: string }, rawNotes: unknown): Promise<ImportPreview> {
  if (exceedsJsonDepth(rawNotes)) throw new ApiError(422, 'validation_failed', '备份内容嵌套过深。', false, undefined, { issues: [{ path: 'body', message: 'JSON 嵌套过深' }] });
  const notes = parseIncomingNotes(rawNotes);
  const result = await db.query<{ id: string }>('SELECT id FROM notes WHERE workspace_id=$1', [context.workspaceId]);
  const existingIds = new Set(result.rows.map(row => row.id));
  const existing = notes.filter(note => existingIds.has(note.id)).length;
  return { total: notes.length, added: notes.length - existing, existing };
}

function validateRestoreBaseline(notes: Array<Record<string, unknown>>, existing: Map<string, NoteRow>, states: Map<string, Record<string, unknown>>, expectedRaw: unknown): void {
  const expectedMap = new Map<string, Record<string, unknown>>();
  if (expectedRaw !== undefined) {
    const expectedList = parseIncomingNotes(expectedRaw);
    for (const note of expectedList) expectedMap.set(note.id, note);
  }
  for (const note of notes) {
    const id = note.id as string;
    const row = existing.get(id);
    const before = expectedMap.get(id);
    const live = row && row.deleted_at === null ? row : undefined;
    if (Boolean(live) !== Boolean(before)) {
      throw new ApiError(409, 'import_baseline_changed', '备份预览后笔记已发生变化，请重新选择备份后再恢复。', false, undefined, {
        reason: 'baseline_changed', conflicts: [{ id, expectedVersion: null, currentVersion: row?.version ?? null }],
      });
    }
    if (live && before) {
      const currentRevision = noteBackupRevision(rowToNoteItem(live, states.get(id)));
      const expectedRevision = noteBackupRevision(before);
      if (currentRevision !== expectedRevision) {
        throw new ApiError(409, 'import_baseline_changed', '备份预览后笔记已发生变化，请重新选择备份后再恢复。', false, undefined, {
          reason: 'baseline_changed', conflicts: [{ id, expectedVersion: null, currentVersion: live.version }],
        });
      }
    }
  }
}

function assertParentCycles(notes: Array<Record<string, unknown>>): void {
  const parents = new Map<string, string | undefined>();
  for (const note of notes) parents.set(note.id as string, typeof note.parentId === 'string' ? note.parentId : undefined);
  for (const note of notes) {
    const seen = new Set<string>();
    let cursor: string | undefined = note.id as string;
    while (cursor && parents.has(cursor)) {
      if (seen.has(cursor)) {
        throw new ApiError(422, 'validation_failed', '备份恢复会形成循环父项目，尚未写入任何笔记。', false, undefined, {
          issues: [{ path: 'notes', message: '备份恢复会形成循环父项目，尚未写入任何笔记' }],
        });
      }
      seen.add(cursor);
      cursor = parents.get(cursor);
    }
  }
}

interface RestoreRequest { notes: Array<Record<string, unknown>>; mode: NoteBackupRestoreMode; expected?: unknown }

export function parseRestoreRequest(input: unknown): RestoreRequest {
  if (exceedsJsonDepth(input)) throw new ApiError(422, 'validation_failed', '备份内容嵌套过深。', false, undefined, { issues: [{ path: 'body', message: 'JSON 嵌套过深' }] });
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ApiError(400, 'invalid_request', '请求格式不正确。');
  const body = input as Record<string, unknown>;
  const allowed = ['notes', 'mode', 'expected'];
  if (!Object.keys(body).every(key => allowed.includes(key))) throw new ApiError(400, 'invalid_request', '请求包含不支持的字段。');
  if (body.mode !== 'missing' && body.mode !== 'replace') throw new ApiError(400, 'invalid_request', '请选择恢复方式。');
  const notes = parseIncomingNotes(body.notes);
  if (body.expected !== undefined && !Array.isArray(body.expected)) throw new ApiError(400, 'invalid_request', 'expected 必须是笔记数组。');
  return { notes: notes as Array<Record<string, unknown>>, mode: body.mode, expected: body.expected };
}

/**
 * Restores a backup into the caller's workspace in one transaction.
 * - missing: adds notes whose ids are absent; skips existing rows (including tombstones).
 * - replace: replaces notes whose ids exist live (revives tombstones) and re-checks
 *   the preview baseline (`expected`, revision ignoring links/backlinks).
 * Unknown fields are preserved in `legacy`; personal fields go to the caller's note_user_states.
 */
export async function restoreImport(db: Database, context: { userId: string; workspaceId: string }, request: RestoreRequest, now: Date, outerSql?: Sql): Promise<ImportRestoreResult> {
  const { notes, mode } = request;
  const { userId, workspaceId } = context;
  const run = async (sql: Sql): Promise<ImportRestoreResult> => {
    await lockWorkspaceImports(sql, workspaceId);
    // Serialize with concurrent delta/personal-state writers on the same note ids (same advisory lock keys/order).
    await lockNoteIds(sql, workspaceId, notes.map(note => note.id as string));
    if (exceedsJsonDepth(notes)) {
      throw new ApiError(422, 'validation_failed', '备份内容嵌套过深。', false, undefined, { issues: [{ path: 'notes', message: 'JSON 嵌套过深' }] });
    }
    // Validate personal-state fields before any write (desktop-compatible rules).
    const personalIssues: Array<{ path: string; message: string }> = [];
    notes.forEach((note, index) => {
      for (const field of ['pinned', 'isFavorite', 'color', 'flowSummary', 'questions', 'learningReviewRecords', 'textbookReadingState', 'learningContentMigration', 'communityImport', 'dsrState', 'argumentFlowStructures']) {
        if (note[field] === undefined) continue;
        personalIssues.push(...validatePersonalStateField(field, note[field], `notes[${index}].${field}`));
      }
    });
    if (personalIssues.length > 0) {
      throw new ApiError(422, 'validation_failed', '备份中的个人状态字段格式无效。', false, undefined, { issues: personalIssues.slice(0, 24) });
    }
    const rows = await listNotes(sql, workspaceId, { includeDeleted: true });
    const liveRows = rows.filter(row => row.deleted_at === null);
    const rowById = new Map(rows.map(row => [row.id, row]));
    const liveById = new Map(liveRows.map(row => [row.id, row]));
    const lowerToId = new Map(rows.map(row => [row.id.toLowerCase(), row.id]));
    // Case-insensitive collision with an existing distinct id is rejected.
    for (const note of notes) {
      const id = note.id as string;
      const colliding = lowerToId.get(id.toLowerCase());
      if (colliding !== undefined && colliding !== id) {
        throw new ApiError(409, 'version_conflict', '备份编号与现有笔记存在大小写冲突，未覆盖本地笔记。', false, undefined, {
          reason: 'id_case_conflict', conflicts: [{ id, expectedVersion: null, currentVersion: rowById.get(colliding)?.version ?? null }],
        });
      }
    }
    const states = await sql.query<{ note_id: string; data: Record<string, unknown> }>(
      'SELECT note_id, data FROM note_user_states WHERE workspace_id=$1 AND user_id=$2', [workspaceId, userId]);
    const stateMap = new Map(states.rows.map(row => [row.note_id, row.data]));
    if (mode === 'replace') validateRestoreBaseline(notes, liveById, stateMap, request.expected);

    // Cycle check over the resulting note set.
    const incomingIds = new Set(notes.map(note => note.id as string));
    const resulting: Array<Record<string, unknown>> = [
      ...liveRows.filter(row => !incomingIds.has(row.id)).map(row => rowToNoteItem(row, stateMap.get(row.id))),
      ...notes,
    ];
    assertParentCycles(resulting);

    let added = 0, replaced = 0, skipped = 0;
    for (const note of notes) {
      const id = note.id as string;
      let split: ReturnType<typeof splitNoteForStorage>;
      try { split = splitNoteForStorage(note); }
      catch (error) {
        throw new ApiError(422, 'validation_failed', '备份中的笔记字段格式无效。', false, undefined, { issues: [{ path: 'notes', message: error instanceof Error ? error.message : '笔记字段格式无效' }] });
      }
      const existingAny = rowById.get(id);
      const existingLive = liveById.get(id);
      if (existingLive) {
        if (mode === 'missing') { skipped += 1; continue; }
        const updated = await updateNote(sql, {
          workspaceId, id, title: split.title, content: split.content, noteType: split.noteType, parentId: split.parentId,
          createdAt: split.createdAt, updatedAt: split.updatedAt, data: split.data, legacy: split.legacy, updatedBy: userId,
        });
        if (Object.keys(split.state).length > 0) await upsertNoteState(sql, { workspaceId, noteId: id, userId, data: split.state, version: updated.version });
        else await deleteNoteState(sql, workspaceId, id, userId);
        replaced += 1;
        continue;
      }
      if (existingAny && existingAny.deleted_at !== null) {
        // Tombstone: missing mode skips; replace is the explicit revival path.
        if (mode === 'missing') { skipped += 1; continue; }
        const revived = await updateNote(sql, {
          workspaceId, id, title: split.title, content: split.content, noteType: split.noteType, parentId: split.parentId,
          createdAt: split.createdAt, updatedAt: split.updatedAt, data: split.data, legacy: split.legacy, updatedBy: userId, revive: true,
        });
        if (Object.keys(split.state).length > 0) await upsertNoteState(sql, { workspaceId, noteId: id, userId, data: split.state, version: revived.version });
        else await deleteNoteState(sql, workspaceId, id, userId);
        replaced += 1;
        continue;
      }
      let inserted: NoteRow;
      try {
        inserted = await insertNote(sql, {
          workspaceId, id, title: split.title, content: split.content, noteType: split.noteType, parentId: split.parentId,
          createdAt: split.createdAt, updatedAt: split.updatedAt, data: split.data, legacy: split.legacy, updatedBy: userId,
        });
      } catch (error) {
        if ((error as { code?: string }).code === '23505') {
          throw new ApiError(409, 'version_conflict', '备份编号与现有笔记冲突，请重新预览后再恢复。', false, undefined, {
            reason: 'id_case_conflict', conflicts: [{ id, expectedVersion: null, currentVersion: null }],
          });
        }
        throw error;
      }
      if (Object.keys(split.state).length > 0) {
        await upsertNoteState(sql, { workspaceId, noteId: id, userId, data: split.state, version: inserted.version });
      }
      added += 1;
    }
    await recomputeBacklinks(sql, workspaceId);
    void bumpNoteVersion;
    return { added, replaced, skipped };
  };
  return outerSql ? run(outerSql) : db.transaction(run);
}
