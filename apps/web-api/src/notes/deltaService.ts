import type { Database, Sql } from '../db.js';
import { ApiError } from '../errors.js';
import { exceedsJsonDepth, validateDeltaNoteShape, validatePersonalStateField } from './validation.js';
import { deltaInvolvedIds, validateVaultNotesDelta, type VaultNotesDelta } from '../shared/vaultDelta.js';
import { SHARABLE_NOTE_FIELDS, USER_STATE_FIELDS, splitSharableFields, splitUserStateFields } from '../shared/noteFields.js';
import { nextKnowledgeLifecycle, validateKnowledgeLifecycle } from '../shared/knowledgeLifecycle.js';
import {
  dataFromSharableShare, noteDtoFromRow, splitNoteForStorage, PROMOTED_NOTE_FIELDS,
} from './dto.js';
import {
  deleteNoteState, insertNote, listNotes, lockNoteIds, recomputeBacklinks,
  selectNotesForUpdate, selectUserStatesForUpdate, softDeleteNote, syncStateVersion,
  updateNote, updateNoteLinks, upsertNoteState, type NoteRow,
} from './repository.js';

export interface ConflictEntry { id: string; expectedVersion: number | null; currentVersion: number | null }

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}
export function canonicalEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/** Validates the delta body (structure + baseVersions coverage of every involved id). */
/** Strict value validation of note fields (beyond the shared structural validator). */
function validateDeltaPayload(delta: VaultNotesDelta<Record<string, unknown>>): void {
  if (exceedsJsonDepth(delta)) {
    throw new ApiError(422, 'validation_failed', '笔记增量内容嵌套过深。', false, undefined, { issues: [{ path: 'body', message: 'JSON 嵌套过深' }] });
  }
  const issues: Array<{ path: string; message: string }> = [];
  delta.upserts.forEach((entry, index) => {
    issues.push(...validateDeltaNoteShape(entry.note, `upserts[${index}].note`));
    if (entry.before !== null) issues.push(...validateDeltaNoteShape(entry.before, `upserts[${index}].before`));
    if (issues.length > 24) return;
  });
  delta.removed.forEach((entry, index) => {
    issues.push(...validateDeltaNoteShape(entry.before, `removed[${index}].before`));
  });
  if (issues.length > 0) {
    throw new ApiError(422, 'validation_failed', '笔记增量字段格式无效。', false, undefined, { issues: issues.slice(0, 24) });
  }
  // Personal fields carried by a delta note must satisfy the same rules as personal-state patches.
  const personalIssues: Array<{ path: string; message: string }> = [];
  delta.upserts.forEach((entry, index) => {
    const note = entry.note as Record<string, unknown>;
    for (const field of [...USER_STATE_FIELDS, 'argumentFlowStructures']) {
      if (!Object.hasOwn(note, field)) continue;
      try {
        personalIssues.push(...validatePersonalStateField(field, note[field], `upserts[${index}].note.${field}`));
      } catch (error) {
        personalIssues.push({ path: `upserts[${index}].note.${field}`, message: error instanceof Error ? error.message : '个人字段格式无效' });
      }
    }
  });
  if (personalIssues.length > 0) {
    throw new ApiError(422, 'validation_failed', '笔记个人状态字段格式无效。', false, undefined, { issues: personalIssues.slice(0, 24) });
  }
}

export function parseDeltaRequest(input: unknown): { delta: VaultNotesDelta<Record<string, unknown>>; baseVersions: Record<string, number | null> } {
  // Structure: top-level keys, note field shapes, duplicate/case ids, knowledge merge scope.
  let delta: VaultNotesDelta<Record<string, unknown>>;
  try {
    delta = validateVaultNotesDelta<Record<string, unknown>>(input);
  } catch (error) {
    const message = error instanceof Error ? error.message : '笔记增量请求无效';
    // Note field-shape failures (types of tags/links/dueDates/timestamps etc.) are 422 validation_failed;
    // structural/protocol errors (unknown keys, duplicate ids, bad merge scope) stay 400 invalid_request.
    if (message.includes('笔记增量字段无效')) {
      throw new ApiError(422, 'validation_failed', '笔记增量字段格式无效。', false, undefined, { issues: [{ path: 'body', message }] });
    }
    throw new ApiError(400, 'invalid_request', message);
  }
  validateDeltaPayload(delta);
  const baseVersions = delta.baseVersions ?? {};
  const involved = deltaInvolvedIds(delta as never);
  const missing = involved.filter(id => !Object.hasOwn(baseVersions, id));
  if (missing.length > 0) {
    throw new ApiError(422, 'validation_failed', '笔记增量缺少 baseVersions 基版本。', false, undefined, {
      issues: missing.slice(0, 20).map(id => ({ path: 'baseVersions', message: `缺少笔记 ${id} 的基版本` })),
    });
  }
  return { delta, baseVersions };
}

export interface AppliedDelta {
  applied: {
    upserts: Array<{ id: string; version: number }>;
    removed: Array<{ id: string; version: number }>;
    derivedLinks: Array<{ id: string; version: number }>;
  };
}

function conflictError(conflicts: ConflictEntry[], reason?: string, message?: string): ApiError {
  return new ApiError(409, 'version_conflict', message ?? '笔记已被其他窗口更新，请重新载入后再保存。', false, undefined, {
    ...(reason ? { reason } : {}),
    conflicts,
  });
}

function splitLegacyUnknown(meta: Record<string, unknown>): Record<string, unknown> {
  return splitNoteForStorage(meta).legacy;
}

function stripUnknownForShare(meta: Record<string, unknown>): Record<string, unknown> {
  // Sharable fields + unknown fields (both stored together in data/legacy) for mergeFieldMap comparisons.
  const share = splitSharableFields(meta) as Record<string, unknown>;
  return { ...splitLegacyUnknown(meta), ...share };
}

function stateFromNote(note: Record<string, unknown>): Record<string, unknown> {
  return splitUserStateFields(note) as Record<string, unknown>;
}

/** Merge a field map with desktop parity: reject if a changed field was concurrently altered. */
function mergeDeltaFields(
  current: Record<string, unknown>, before: Record<string, unknown>, after: Record<string, unknown>, id: string, allowConcurrentFields: ReadonlySet<string>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current };
  const keys = new Set<string>([...Object.keys(before), ...Object.keys(after)]);
  for (const field of keys) {
    if (field === 'id' || field === 'content') continue;
    if (canonicalEqual(before[field], after[field])) continue;
    if (!allowConcurrentFields.has(field) && !canonicalEqual(current[field], before[field]) && !canonicalEqual(current[field], after[field])) {
      throw conflictError([], 'field_conflict', `笔记“${id}”的${field}已在其他位置修改，请重新载入后再保存。`);
    }
    if (after[field] === undefined) delete next[field]; else next[field] = after[field];
  }
  return next;
}

function readKnowledgeLifecycleValue(value: Record<string, unknown> | undefined): ReturnType<typeof validateKnowledgeLifecycle> {
  try { return validateKnowledgeLifecycle(value ?? null); }
  catch { return validateKnowledgeLifecycle(null); }
}

async function updateKnowledgeLifecycle(sql: Sql, workspaceId: string, userId: string, delta: VaultNotesDelta<Record<string, unknown>>, at: Date): Promise<void> {
  const stateOnly = delta.removed.some(entry => entry.before.noteType === 'knowledge')
    || delta.upserts.some(entry => entry.before === null && entry.note.noteType === 'knowledge');
  if (!stateOnly) return;
  const existing = await sql.query<{ value: Record<string, unknown>; version: number }>(
    "SELECT value, version FROM user_settings WHERE user_id=$1 AND workspace_id=$2 AND kind='knowledge_lifecycle' FOR UPDATE", [userId, workspaceId]);
  const current = readKnowledgeLifecycleValue(existing.rows[0]?.value);
  const updated = nextKnowledgeLifecycle(current, delta as never, at.toISOString());
  if (canonicalEqual(current, updated)) return;
  const nextVersion = existing.rows[0] ? existing.rows[0].version + 1 : 1;
  await sql.query(`INSERT INTO user_settings(user_id, workspace_id, kind, value, version, updated_at)
      VALUES($1,$2,'knowledge_lifecycle',$3::jsonb,$4,now())
    ON CONFLICT (user_id, workspace_id, kind) DO UPDATE SET value=EXCLUDED.value, version=EXCLUDED.version, updated_at=now()`,
  [userId, workspaceId, JSON.stringify(updated), nextVersion]);
}

/**
 * Applies a validated VaultNotesDelta in one transaction: locks all involved notes,
 * verifies every baseVersions entry (tombstones count as existing), applies
 * upserts/removals/derivedLinks/knowledgeMerges, bumps versions and returns the
 * resulting version map. Any mismatch rejects the whole delta with 409.
 */
export async function applyDelta(db: Database, context: { userId: string; workspaceId: string }, input: unknown, now: Date, outerSql?: Sql): Promise<AppliedDelta> {
  const { delta, baseVersions } = parseDeltaRequest(input);
  const { userId, workspaceId } = context;
  const upsertIds = delta.upserts.map(entry => entry.note.id as string);
  const removedIds = delta.removed.map(entry => entry.id);
  const derivedIds = (delta.derivedLinks || []).map(entry => entry.id);
  const involved = deltaInvolvedIds(delta);

  const run = async (sql: Sql): Promise<AppliedDelta> => {
    await lockNoteIds(sql, workspaceId, involved);
    const rows = await selectNotesForUpdate(sql, workspaceId, involved);
    // Case-insensitive id collision lookup (portable IDs are compared lowercase).
    const lowerKeys = involved.map(id => id.toLowerCase());
    const caseRows = await sql.query<NoteRow>(
      'SELECT * FROM notes WHERE workspace_id=$1 AND lower(id) = ANY($2::text[]) ORDER BY id FOR UPDATE', [workspaceId, lowerKeys]);
    const byLower = new Map(caseRows.rows.map(row => [row.id.toLowerCase(), row]));

    // 1) Verify baseVersions for every involved id (and any extra supplied key).
    const conflicts: ConflictEntry[] = [];
    for (const id of involved) {
      const expected = Object.hasOwn(baseVersions, id) ? baseVersions[id] : null;
      const row = rows.get(id);
      const current = row ? row.version : null;
      const caseRow = !row ? byLower.get(id.toLowerCase()) : undefined;
      if (expected === null) {
        if (row || caseRow) {
          conflicts.push({ id, expectedVersion: null, currentVersion: (row ?? caseRow)!.version });
        }
      } else if (!row || current !== expected) {
        conflicts.push({ id, expectedVersion: expected, currentVersion: row ? row.version : (caseRow ? caseRow.version : null) });
      }
    }
    if (conflicts.length > 0) {
      const caseOnly = conflicts.some(entry => entry.expectedVersion === null && !rows.has(entry.id) && byLower.has(entry.id.toLowerCase()));
      throw conflictError(conflicts, caseOnly ? 'id_case_conflict' : 'baseline_mismatch',
        caseOnly ? '笔记编号与现有笔记大小写冲突，未覆盖现有笔记。' : undefined);
    }
    // Case-insensitive collision on creates (existing row with different case).
    for (const id of involved) {
      const exact = rows.get(id);
      const caseRow = byLower.get(id.toLowerCase());
      if (caseRow && caseRow.id !== id && (!exact || exact.id !== caseRow.id)) {
        // Another id in this batch differs only by case.
        if (upsertIds.includes(id) || removedIds.includes(id) || derivedIds.includes(id)) {
          throw conflictError([{ id, expectedVersion: baseVersions[id] ?? null, currentVersion: caseRow.version }], 'id_case_conflict',
            '笔记编号与现有笔记大小写冲突，未覆盖现有笔记。');
        }
      }
    }
    // Duplicate ids with different case inside the same delta are rejected by the shared validator (lowercase key claim).
    // 2) Tombstone rules: delta must never silently revive a soft-deleted note.
    for (const id of upsertIds) {
      const row = rows.get(id);
      if (row && row.deleted_at !== null) {
        throw conflictError([{ id, expectedVersion: baseVersions[id] ?? null, currentVersion: row.version }], 'note_deleted',
          `笔记“${id}”已删除，请重新载入后再操作。`);
      }
    }
    for (const id of derivedIds) {
      const row = rows.get(id);
      if (!row || row.deleted_at !== null) {
        throw conflictError([{ id, expectedVersion: baseVersions[id] ?? null, currentVersion: row?.version ?? null }], 'note_deleted',
          `笔记“${id}”已删除，无法更新派生链接。`);
      }
    }

    // 3) Load current user states for all involved notes (locked).
    const stateRows = await selectUserStatesForUpdate(sql, workspaceId, userId, involved);
    const applied: AppliedDelta['applied'] = { upserts: [], removed: [], derivedLinks: [] };

    // 4) Upserts.
    for (const entry of delta.upserts) {
      const note = entry.note as Record<string, unknown>;
      const id = note.id as string;
      let split: ReturnType<typeof splitNoteForStorage>;
      try { split = splitNoteForStorage(note); }
      catch (error) {
        throw new ApiError(422, 'validation_failed', '笔记字段格式无效。', false, undefined, {
          issues: [{ path: 'upserts', message: error instanceof Error ? error.message : '笔记字段格式无效' }],
        });
      }
      const existing = rows.get(id);
      if (entry.before === null) {
        if (existing) throw conflictError([{ id, expectedVersion: null, currentVersion: existing.version }], 'baseline_mismatch');
        const inserted = await insertNote(sql, {
          workspaceId, id, title: split.title, content: split.content, noteType: split.noteType, parentId: split.parentId,
          createdAt: split.createdAt, updatedAt: split.updatedAt, data: split.data, legacy: split.legacy, updatedBy: userId,
        });
        if (Object.keys(split.state).length > 0) {
          await upsertNoteState(sql, { workspaceId, noteId: id, userId, data: split.state, version: inserted.version });
        }
        rows.set(id, inserted);
        applied.upserts.push({ id, version: inserted.version });
        continue;
      }
      if (!existing) throw conflictError([{ id, expectedVersion: baseVersions[id] ?? null, currentVersion: null }], 'baseline_mismatch');
      const before = entry.before as Record<string, unknown>;
      // Defensive: stored data may carry legacy/unknown structures; split helpers must not 500.
      try { splitNoteForStorage(before); stateFromNote(before); }
      catch (error) {
        throw new ApiError(422, 'validation_failed', '笔记基线字段格式无效。', false, undefined, {
          issues: [{ path: 'upserts', message: error instanceof Error ? error.message : '笔记基线字段格式无效' }],
        });
      }
      const currentShare = stripUnknownForShare({ ...existing.legacy, ...existing.data, id: existing.id, title: existing.title, content: existing.content, noteType: existing.note_type, ...(existing.parent_id ? { parentId: existing.parent_id } : {}), createdAt: existing.created_at, updatedAt: existing.updated_at });
      const beforeShare = stripUnknownForShare(before);
      const afterShare = stripUnknownForShare(note);
      const mergedShare = mergeDeltaFields(currentShare, beforeShare, afterShare, id, new Set(['links', 'backlinks']));
      const mergedLegacy: Record<string, unknown> = {};
      for (const key of Object.keys(mergedShare)) {
        if ((PROMOTED_NOTE_FIELDS as readonly string[]).includes(key)) continue;
        if (SHARABLE_KEYS.has(key)) continue;
        mergedLegacy[key] = mergedShare[key];
      }
      const mergedData = dataFromSharableShare(mergedShare);
      const currentState = (stateRows.get(id)?.data ?? {}) as Record<string, unknown>;
      let beforeState: Record<string, unknown>, afterState: Record<string, unknown>;
      try { beforeState = stateFromNote(before); afterState = stateFromNote(note); }
      catch (error) {
        throw new ApiError(422, 'validation_failed', '笔记个人状态字段格式无效。', false, undefined, {
          issues: [{ path: 'upserts', message: error instanceof Error ? error.message : '笔记个人状态字段格式无效' }],
        });
      }
      const mergedState = mergeDeltaFields(currentState, beforeState, afterState, id, new Set());
      const updated = await updateNote(sql, {
        workspaceId, id, title: split.title, content: split.content, noteType: split.noteType, parentId: split.parentId,
        createdAt: split.createdAt, updatedAt: split.updatedAt, data: mergedData, legacy: mergedLegacy, updatedBy: userId,
      });
      if (Object.keys(mergedState).length > 0) {
        await upsertNoteState(sql, { workspaceId, noteId: id, userId, data: mergedState, version: updated.version });
      } else {
        await deleteNoteState(sql, workspaceId, id, userId);
      }
      rows.set(id, updated);
      applied.upserts.push({ id, version: updated.version });
    }

    // 5) Removed (soft delete; tombstone counts as existing; pending state for the user is cleared).
    for (const entry of delta.removed) {
      const id = entry.id;
      const existing = rows.get(id);
      if (!existing) {
        const expected = baseVersions[id] ?? null;
        if (expected === null) { applied.removed.push({ id, version: 0 }); continue; }
        throw conflictError([{ id, expectedVersion: expected, currentVersion: null }], 'baseline_mismatch');
      }
      if (existing.deleted_at !== null) {
        applied.removed.push({ id, version: existing.version });
        continue;
      }
      const deleted = await softDeleteNote(sql, workspaceId, id, userId, now);
      await deleteNoteState(sql, workspaceId, id, userId);
      rows.set(id, deleted);
      applied.removed.push({ id, version: deleted.version });
    }

    // 6) Derived links (peer must exist live with matching expected title/updatedAt baseline).
    for (const update of delta.derivedLinks || []) {
      const row = rows.get(update.id);
      if (!row || row.deleted_at !== null) throw conflictError([{ id: update.id, expectedVersion: baseVersions[update.id] ?? null, currentVersion: row?.version ?? null }], 'derived_links_baseline', `笔记“${update.id}”已被删除，请重新载入后保存。`);
      if (row.title !== update.expectedTitle || row.updated_at !== update.expectedUpdatedAt) {
        throw conflictError([{ id: update.id, expectedVersion: baseVersions[update.id] ?? null, currentVersion: row.version }], 'derived_links_baseline',
          `笔记“${update.id}”的派生链接基线已变化，请重新载入后保存。`);
      }
      const updated = await updateNoteLinks(sql, workspaceId, update.id, update.links, userId);
      rows.set(update.id, updated);
      applied.derivedLinks.push({ id: update.id, version: updated.version });
    }

    // 7) Knowledge lifecycle (knowledge removals / creations / explicit merges).
    await updateKnowledgeLifecycle(sql, workspaceId, userId, delta as VaultNotesDelta<Record<string, unknown>>, now);

    // 8) Recompute derived backlinks for the workspace (no version bump: links/backlinks are derived).
    await recomputeBacklinks(sql, workspaceId);

    return { applied };
  };
  return outerSql ? run(outerSql) : db.transaction(run);
}

const SHARABLE_KEYS = new Set<string>(SHARABLE_NOTE_FIELDS);

/** Reads the whole workspace: live notes merged with the caller's personal state. */
export async function readWorkspaceNotes(db: Database, context: { userId: string; workspaceId: string }): Promise<{ notes: Array<Record<string, unknown> & { id: string; version: number }> }> {
  return db.transaction(async sql => {
    const notes = await listNotes(sql, context.workspaceId);
    const states = await sql.query<{ note_id: string; data: Record<string, unknown> }>(
      'SELECT note_id, data FROM note_user_states WHERE workspace_id=$1 AND user_id=$2', [context.workspaceId, context.userId]);
    const stateMap = new Map(states.rows.map(row => [row.note_id, row.data]));
    return { notes: notes.map(row => noteDtoFromRow(row, stateMap.get(row.id))) };
  });
}

export { syncStateVersion, noteDtoFromRow };
