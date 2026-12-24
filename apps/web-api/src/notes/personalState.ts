import type { Database, Sql } from '../db.js';
import { ApiError, requireValue } from '../errors.js';
import { USER_STATE_FIELDS } from '../shared/noteFields.js';
import { checkJsonSafety } from '../userState/kinds.js';
import { exceedsJsonDepth, validatePersonalStateField, validatePersonalStateMap } from './validation.js';
import {
  bumpNoteVersion, deleteNoteState, lockNoteIds, selectNotesForUpdate, selectUserStatesForUpdate, syncStateVersion, upsertNoteState, type NoteRow,
} from './repository.js';

const USER_STATE_SET = new Set<string>(USER_STATE_FIELDS);
const ARGUMENT_FLOW_KEY = 'argumentFlowStructures';
const MAX_PATCHES = 1000;
const MAX_FIELDS_PER_PATCH = USER_STATE_FIELDS.length + 1;

export interface PersonalStatePatch { noteId: string; fields: Record<string, unknown>; expectedVersion?: number }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Strict validation: only USER_STATE_FIELDS + argumentFlowStructures may be patched. */
export function parsePersonalStateRequest(input: unknown): PersonalStatePatch[] {
  requireValue(isPlainObject(input), 400, 'invalid_request', '请求格式不正确。');
  if (exceedsJsonDepth(input)) throw new ApiError(422, 'validation_failed', '个人状态内容嵌套过深。', false, undefined, { issues: [{ path: 'body', message: 'JSON 嵌套过深' }] });
  const keys = Object.keys(input);
  requireValue(keys.length === 1 && keys[0] === 'patches', 400, 'invalid_request', '请求包含不支持的字段。');
  const patches = input.patches;
  requireValue(Array.isArray(patches) && patches.length <= MAX_PATCHES, 400, 'invalid_request', '个人状态补丁数量无效。');
  const seen = new Set<string>();
  return patches.map((raw, index) => {
    requireValue(isPlainObject(raw), 400, 'invalid_request', `第 ${index + 1} 个补丁格式不正确。`);
    const allowed = ['noteId', 'fields', 'expectedVersion'];
    requireValue(Object.keys(raw).every(key => allowed.includes(key)), 400, 'invalid_request', '补丁包含不支持的字段。');
    const noteId = raw.noteId;
    requireValue(typeof noteId === 'string' && noteId.length > 0 && noteId.length <= 300, 400, 'invalid_request', '笔记编号无效。');
    requireValue(!seen.has(noteId), 400, 'invalid_request', '同一笔记不能在一次请求中重复补丁。');
    seen.add(noteId);
    requireValue(isPlainObject(raw.fields) && Object.keys(raw.fields).length <= MAX_FIELDS_PER_PATCH, 400, 'invalid_request', '个人状态字段无效。');
    const fields = raw.fields as Record<string, unknown>;
    const fieldNames = Object.keys(fields);
    const disallowed = fieldNames.filter(name => !USER_STATE_SET.has(name) && name !== ARGUMENT_FLOW_KEY);
    if (disallowed.length > 0) {
      throw new ApiError(422, 'validation_failed', '个人状态只能修改个人字段。', false, undefined, {
        issues: disallowed.map(name => ({ path: `patches[${index}].fields.${name}`, message: '不允许写入可分享字段或未知字段' })),
      });
    }
    // Field-value validation mirrors desktop personalNoteSave.ts (types, reading state, flow structures).
    const fieldIssues = fieldNames.flatMap(name => validatePersonalStateField(name, fields[name], `patches[${index}].fields.${name}`));
    if (fieldIssues.length > 0) {
      throw new ApiError(422, 'validation_failed', '个人状态字段格式无效。', false, undefined, { issues: fieldIssues });
    }
    const expectedVersion = raw.expectedVersion;
    requireValue(expectedVersion === undefined || (Number.isInteger(expectedVersion) && (expectedVersion as number) >= 1), 400, 'invalid_request', 'expectedVersion 无效。');
    return { noteId, fields, ...(expectedVersion !== undefined ? { expectedVersion: expectedVersion as number } : {}) };
  });
}

/**
 * Applies personal-state field patches (top-level field replacement; a field set
 * to null/undefined removes it). Every touched note bumps its version in the
 * same transaction, so note and personal-state versions stay unified.
 */
export async function applyPersonalState(db: Database, context: { userId: string; workspaceId: string }, input: unknown): Promise<{ versions: Array<{ noteId: string; version: number }> }> {
  const patches = parsePersonalStateRequest(input);
  if (patches.length === 0) return { versions: [] };
  const { userId, workspaceId } = context;
  const ids = patches.map(patch => patch.noteId);
  return db.transaction(async sql => {
    await lockNoteIds(sql, workspaceId, ids);
    const rows = await selectNotesForUpdate(sql, workspaceId, ids);
    // Validate everything before any write (atomic batch).
    for (const patch of patches) {
      const row = rows.get(patch.noteId);
      if (!row || row.deleted_at !== null) throw new ApiError(404, 'not_found', '笔记不存在。');
      if (patch.expectedVersion !== undefined && row.version !== patch.expectedVersion) {
        throw new ApiError(409, 'version_conflict', '笔记已被其他窗口更新，请重新载入后再保存。', false, undefined, {
          conflicts: [{ id: patch.noteId, expectedVersion: patch.expectedVersion, currentVersion: row.version }],
        });
      }
    }
    const stateRows = await selectUserStatesForUpdate(sql, workspaceId, userId, ids);
    const bumpedVersions = new Map<string, number>();
    for (const patch of patches) {
      const row = rows.get(patch.noteId) as NoteRow;
      const current = (stateRows.get(patch.noteId)?.data ?? {}) as Record<string, unknown>;
      const next: Record<string, unknown> = { ...current };
      for (const [field, value] of Object.entries(patch.fields)) {
        if (value === undefined || value === null) delete next[field];
        else next[field] = value;
      }
      const issues = [...checkJsonSafety(next), ...validatePersonalStateMap(next, `patches[${patches.indexOf(patch)}].fields`)];
      if (issues.length > 0) {
        throw new ApiError(422, 'validation_failed', '个人状态字段格式无效。', false, undefined, { issues });
      }
      const version = await bumpNoteVersion(sql, workspaceId, row.id, userId);
      if (Object.keys(next).length > 0) {
        await upsertNoteState(sql, { workspaceId, noteId: row.id, userId, data: next, version });
      } else {
        // Clearing the last personal field removes the row; bump version first so retries stay consistent.
        await syncStateVersion(sql, workspaceId, row.id, userId, version);
        await deleteNoteState(sql, workspaceId, row.id, userId);
      }
      bumpedVersions.set(row.id, version);
    }
    return { versions: patches.map(patch => ({ noteId: patch.noteId, version: bumpedVersions.get(patch.noteId) as number })) };
  });
}

export interface ReadingUpdate { noteId: string; state: { revisionId: string; lastReadAt: string; blockAnchor?: string; scrollTop?: number } }

function validReadingState(value: unknown): value is ReadingUpdate['state'] {
  if (!isPlainObject(value)) return false;
  return Object.keys(value).every(key => ['revisionId', 'lastReadAt', 'blockAnchor', 'scrollTop'].includes(key))
    && typeof value.revisionId === 'string' && value.revisionId.length > 0 && value.revisionId.length <= 300
    && typeof value.lastReadAt === 'string' && value.lastReadAt.length <= 64 && Number.isFinite(Date.parse(value.lastReadAt))
    && (value.blockAnchor === undefined || (typeof value.blockAnchor === 'string' && value.blockAnchor.length <= 240))
    && (value.scrollTop === undefined || (typeof value.scrollTop === 'number' && Number.isFinite(value.scrollTop) && value.scrollTop >= 0 && value.scrollTop <= 100_000_000));
}

export function parseReadingPositionsRequest(input: unknown): ReadingUpdate[] {
  if (exceedsJsonDepth(input)) throw new ApiError(422, 'validation_failed', '阅读进度内容嵌套过深。', false, undefined, { issues: [{ path: 'body', message: 'JSON 嵌套过深' }] });
  requireValue(isPlainObject(input) && Object.keys(input).length === 1 && Array.isArray(input.updates), 400, 'invalid_request', '请求格式不正确。');
  const updates = input.updates as unknown[];
  requireValue(updates.length <= MAX_PATCHES, 400, 'invalid_request', '阅读进度更新数量无效。');
  const ids = new Set<string>();
  return updates.map(item => {
    if (!isPlainObject(item) || typeof item.noteId !== 'string' || !item.noteId || item.noteId.length > 300 || ids.has(item.noteId)
      || !validReadingState(item.state) || Object.keys(item).some(key => !['noteId', 'state'].includes(key))) {
      throw new ApiError(422, 'validation_failed', '阅读进度字段无效。', false, undefined, { issues: [{ path: 'updates', message: '阅读进度字段无效' }] });
    }
    ids.add(item.noteId);
    const state = item.state;
    return {
      noteId: item.noteId,
      state: {
        revisionId: state.revisionId, lastReadAt: state.lastReadAt,
        ...(state.blockAnchor !== undefined ? { blockAnchor: state.blockAnchor } : {}),
        ...(state.scrollTop !== undefined ? { scrollTop: state.scrollTop } : {}),
      },
    };
  });
}

/** Applies textbook reading position updates (project notes whose textbook revision matches). */
export async function applyReadingPositions(db: Database, context: { userId: string; workspaceId: string }, input: unknown): Promise<{ versions: Array<{ noteId: string; version: number }> }> {
  const updates = parseReadingPositionsRequest(input);
  if (updates.length === 0) return { versions: [] };
  const { userId, workspaceId } = context;
  const ids = updates.map(update => update.noteId);
  return db.transaction(async sql => {
    await lockNoteIds(sql, workspaceId, ids);
    const rows = await selectNotesForUpdate(sql, workspaceId, ids);
    for (const update of updates) {
      const row = rows.get(update.noteId);
      if (!row || row.deleted_at !== null) throw new ApiError(404, 'not_found', '笔记不存在。');
      if (row.note_type !== 'project') {
        throw new ApiError(422, 'validation_failed', '只有项目笔记可保存阅读进度。', false, undefined, { issues: [{ path: 'updates', message: '只有项目笔记可保存阅读进度' }] });
      }
      const data = row.data && typeof row.data === 'object' ? row.data as Record<string, unknown> : {};
      const textbook = data.textbook && typeof data.textbook === 'object' ? data.textbook as Record<string, unknown> : undefined;
      if (!textbook || textbook.revisionId !== update.state.revisionId) {
        throw new ApiError(409, 'version_conflict', '教材修订已变化，未覆盖阅读进度。', false, undefined, {
          conflicts: [{ id: update.noteId, expectedVersion: null, currentVersion: row.version }],
        });
      }
    }
    const stateRows = await selectUserStatesForUpdate(sql, workspaceId, userId, ids);
    const bumpedVersions = new Map<string, number>();
    for (const update of updates) {
      const row = rows.get(update.noteId) as NoteRow;
      const current = (stateRows.get(update.noteId)?.data ?? {}) as Record<string, unknown>;
      const previous = current.textbookReadingState as ReadingUpdate['state'] | undefined;
      // Older reading positions never overwrite a newer acknowledged position for the same revision.
      if (previous && previous.revisionId === update.state.revisionId && Date.parse(previous.lastReadAt) > Date.parse(update.state.lastReadAt)) {
        bumpedVersions.set(row.id, row.version);
        continue;
      }
      const next = { ...current, textbookReadingState: update.state };
      const version = await bumpNoteVersion(sql, workspaceId, row.id, userId);
      await upsertNoteState(sql, { workspaceId, noteId: row.id, userId, data: next, version });
      bumpedVersions.set(row.id, version);
    }
    return { versions: updates.map(update => ({ noteId: update.noteId, version: bumpedVersions.get(update.noteId) as number })) };
  });
}

export { type Sql };
