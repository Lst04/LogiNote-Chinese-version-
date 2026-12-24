import { createHash } from 'node:crypto';
import { splitNoteForStorage, type SplitNote } from '../../notes/dto.js';
import { validateDeltaNoteShape, validatePersonalStateField } from '../../notes/validation.js';
import { readSourceText, sourceHas, sourceFile, type SourceTree } from '../source.js';

const MAX_METADATA_BYTES = 128 * 1024 * 1024;
const MAX_NOTE_BYTES = 16 * 1024 * 1024;
const MAX_STATE_BYTES = 64 * 1024 * 1024;
const REQUIRED_ARRAY_FIELDS = ['tags', 'links', 'backlinks', 'dueDates'] as const;

export interface PlanNote { id: string; split: SplitNote; contentHash: string; title: string; legacyUnknownFields: string[] }
export interface NoteStateIssue { noteId: string; fields: string[]; reason: string }

export interface NotesPlan {
  notes: PlanNote[];
  noteStates: Array<{ noteId: string; state: Record<string, unknown> }>;
  /** Personal state rows that failed validation and are preserved as `{__legacy}` at apply time. */
  stateIssues: NoteStateIssue[];
  /** Personal-state rows whose note id has no metadata row (cannot be attached; reported, never silently merged). */
  orphanStateIds: string[];
  lifecycle: Record<string, unknown> | null;
  counts: { total: number; byType: { project: number; knowledge: number }; orphanMarkdown: number; idCollisions: number; missingBody: number; corrupt: number };
  unknownNoteFields: string[];
  /** Per-note unknown fields (metadata fields outside the sharable/personal whitelists), preserved in `legacy`. */
  unknownFieldsByNote: Record<string, string[]>;
  /** Metadata-only personal fields (rare; desktop keeps them in `user-state/user-state.json`). */
  unmappedStateFields: string[];
}

/**
 * Reads `vault/metadata.json` + `vault/notes/{id}.md`, merges by id, and splits
 * sharable vs personal fields with the shared core rules. Personal fields from
 * `user-state/user-state.json` (key = noteId) land in `note_user_states` for the
 * target user; metadata-split personal fields are merged underneath them.
 * Orphan markdown, missing bodies, corrupt JSON and case-insensitive id collisions
 * are reported; source files are only read.
 */
export async function planNotes(tree: SourceTree, options: { now: string }): Promise<NotesPlan> {
  const plan: NotesPlan = {
    notes: [], noteStates: [], stateIssues: [], orphanStateIds: [], lifecycle: null,
    counts: { total: 0, byType: { project: 0, knowledge: 0 }, orphanMarkdown: 0, idCollisions: 0, missingBody: 0, corrupt: 0 },
    unknownNoteFields: [], unknownFieldsByNote: {}, unmappedStateFields: [],
  };
  const metadataFile = sourceFile(tree, 'vault/metadata.json');
  if (!metadataFile) return plan; // metadata.json absent: nothing to import (reported by the CLI as blocking)
  if (metadataFile.size > MAX_METADATA_BYTES) throw new Error('vault/metadata.json 过大');
  let metadata: { version?: unknown; notesMeta?: unknown } | null = null;
  try { metadata = JSON.parse(await readSourceText(tree, 'vault/metadata.json')); }
  catch { plan.counts.corrupt += 1; return plan; }
  if (!metadata || typeof metadata !== 'object' || (metadata.version !== undefined && metadata.version !== 1)
    || !metadata.notesMeta || typeof metadata.notesMeta !== 'object' || Array.isArray(metadata.notesMeta)) {
    plan.counts.corrupt += 1;
    return plan;
  }
  const personalStates = await readPersonalNoteStates(tree);
  const metaRows = metadata.notesMeta as Record<string, unknown>;
  const idsByLower = new Map<string, string>();
  const mdFiles = tree.files.filter(file => file.relative.startsWith('vault/notes/') && file.relative.endsWith('.md')
    && !file.relative.slice('vault/notes/'.length).includes('/'));
  const mdById = new Map<string, string>();
  for (const file of mdFiles) {
    const id = file.relative.slice('vault/notes/'.length, -'.md'.length);
    if (mdById.has(id)) { plan.counts.idCollisions += 1; continue; }
    mdById.set(id, file.relative);
  }
  for (const [id, metaValue] of Object.entries(metaRows)) {
    if (typeof id !== 'string' || !id || id.length > 300) { plan.counts.corrupt += 1; continue; }
    const lower = id.toLowerCase();
    if (idsByLower.has(lower)) { plan.counts.idCollisions += 1; continue; }
    idsByLower.set(lower, id);
    if (!metaValue || typeof metaValue !== 'object' || Array.isArray(metaValue)) { plan.counts.corrupt += 1; continue; }
    const meta = metaValue as Record<string, unknown>;
    const mdRelative = `vault/notes/${id}.md`;
    let content = '';
    if (sourceHas(tree, mdRelative)) {
      const file = tree.files.find(item => item.relative === mdRelative)!;
      if (file.size > MAX_NOTE_BYTES) { plan.counts.corrupt += 1; continue; }
      content = await readSourceText(tree, mdRelative);
    } else if (mdById.has(id)) {
      content = await readSourceText(tree, mdById.get(id)!);
    } else {
      plan.counts.missingBody += 1; // metadata without body imports with empty content.
    }
    const note: Record<string, unknown> = { ...meta, id, content };
    if (typeof note.noteType !== 'string') note.noteType = 'project';
    if (!Object.hasOwn(note, 'createdAt')) note.createdAt = options.now;
    if (!Object.hasOwn(note, 'updatedAt')) note.updatedAt = options.now;
    for (const field of REQUIRED_ARRAY_FIELDS) if (!Object.hasOwn(note, field)) note[field] = [];
    const issues = validateDeltaNoteShape(note, `note:${id}`);
    if (issues.length > 0) { plan.counts.corrupt += 1; continue; }
    const split = splitNoteForStorage(note);
    const legacyUnknownFields = Object.keys(split.legacy);
    plan.notes.push({ id, split, contentHash: createHash('sha256').update(content).digest('hex'), title: split.title, legacyUnknownFields });
    plan.counts.total += 1;
    if (split.noteType === 'project') plan.counts.byType.project += 1; else plan.counts.byType.knowledge += 1;
    plan.unknownNoteFields.push(...legacyUnknownFields);
    if (legacyUnknownFields.length) plan.unknownFieldsByNote[id] = legacyUnknownFields;
    // Metadata personal fields (rare; desktop keeps them in user-state.json) merge underneath the state file.
    const metadataState = split.state;
    if (Object.keys(metadataState).length) plan.unmappedStateFields.push(...Object.keys(metadataState));
    const fileState = personalStates.get(id);
    let merged: Record<string, unknown>;
    if (fileState === null) {
      // State file row present but unreadable/invalid: preserve the raw value as legacy rather than dropping it.
      merged = { __legacy: personalStates.get(id) };
    } else {
      merged = { ...metadataState, ...(fileState ?? {}) };
      normalizeArgumentFlowStructure(merged);
    }
    const stateIssues = merged.__legacy === undefined ? validateStateMap(merged) : [];
    if (stateIssues.length) {
      plan.stateIssues.push({ noteId: id, fields: stateIssues, reason: '个人状态字段校验失败，按原样保留在 legacy' });
      merged = { __legacy: merged };
    }
    plan.noteStates.push({ noteId: id, state: merged });
  }
  // File-backed markdown with no metadata row.
  for (const [id] of mdById) if (!Object.hasOwn(metaRows, id)) plan.counts.orphanMarkdown += 1;
  // Personal state rows whose note is absent from metadata cannot be attached (FK) — reported, not dropped silently.
  for (const id of personalStates.keys()) if (!Object.hasOwn(metaRows, id)) plan.orphanStateIds.push(id);
  if (sourceHas(tree, 'user-state/knowledge-lifecycle.json')) {
    try {
      const lifecycle = JSON.parse(await readSourceText(tree, 'user-state/knowledge-lifecycle.json'));
      if (lifecycle && typeof lifecycle === 'object') plan.lifecycle = lifecycle as Record<string, unknown>;
    } catch { /* reported by the user-state mapper */ }
  }
  plan.unknownNoteFields = [...new Set(plan.unknownNoteFields)].slice(0, 200);
  plan.unmappedStateFields = [...new Set(plan.unmappedStateFields)].slice(0, 100);
  plan.orphanStateIds = plan.orphanStateIds.slice(0, 500);
  return plan;
}

/** Reads `user-state/user-state.json` personal note states: key = noteId. `null` marks an unreadable row. */
async function readPersonalNoteStates(tree: SourceTree): Promise<Map<string, Record<string, unknown> | null>> {
  const result = new Map<string, Record<string, unknown> | null>();
  const file = sourceFile(tree, 'user-state/user-state.json');
  if (!file || file.size > MAX_STATE_BYTES) return result;
  let parsed: unknown;
  try { parsed = JSON.parse(await readSourceText(tree, 'user-state/user-state.json')); }
  catch { return result; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
  const noteStates = (parsed as { noteStates?: unknown }).noteStates;
  if (!noteStates || typeof noteStates !== 'object' || Array.isArray(noteStates)) return result;
  for (const [noteId, state] of Object.entries(noteStates as Record<string, unknown>)) {
    if (typeof noteId !== 'string' || !noteId || noteId.length > 300) continue;
    if (!state || typeof state !== 'object' || Array.isArray(state)) { result.set(noteId, null); continue; }
    result.set(noteId, state as Record<string, unknown>);
  }
  return result;
}

/** Desktop private flow snapshots are re-validated with the shared parser; invalid entries are dropped (not stored). */
function normalizeArgumentFlowStructure(state: Record<string, unknown>): void {
  if (!Object.hasOwn(state, 'argumentFlowStructures')) return;
  const issues = validatePersonalStateField('argumentFlowStructures', state.argumentFlowStructures, 'state');
  if (issues.length) delete state.argumentFlowStructures;
}

/** Strictly validates only whitelisted personal fields; unknown fields stay untouched (preserved in legacy). */
function validateStateMap(state: Record<string, unknown>): string[] {
  if (Object.keys(state).length === 0) return [];
  const fields: string[] = [];
  for (const [field, value] of Object.entries(state)) {
    if (validatePersonalStateField(field, value, `state.${field}`).length) fields.push(field);
  }
  return fields;
}
