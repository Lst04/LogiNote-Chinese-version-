import {
  SHARABLE_NOTE_FIELDS, USER_STATE_FIELDS, mergeNote, splitSharableFields, splitUserStateFields,
} from '../shared/noteFields.js';
import type { NoteRow } from './repository.js';
import { readFlowStructure } from '../shared/flowStructure.js';

/** Promoted columns stored separately from `notes.data`. */
export const PROMOTED_NOTE_FIELDS = ['id', 'title', 'content', 'noteType', 'parentId', 'createdAt', 'updatedAt'] as const;
const SHARABLE_SET = new Set<string>(SHARABLE_NOTE_FIELDS);
const USER_STATE_SET = new Set<string>(USER_STATE_FIELDS);
const INTERNAL_FIELDS = new Set<string>(['version']);

export type NoteDto = Record<string, unknown> & { id: string; version: number };

/** Merges a stored row with the caller's personal state and legacy unknown fields into a NoteDto. */
export function noteDtoFromRow(row: NoteRow, state?: Record<string, unknown> | null): NoteDto {
  const data = (row.data && typeof row.data === 'object' && !Array.isArray(row.data)) ? row.data : {};
  const legacy = (row.legacy && typeof row.legacy === 'object' && !Array.isArray(row.legacy)) ? row.legacy : {};
  const base: Record<string, unknown> = { ...legacy, ...data };
  delete base.version;
  base.id = row.id;
  base.title = row.title;
  base.content = row.content;
  base.noteType = row.note_type;
  if (row.parent_id !== null && row.parent_id !== undefined) base.parentId = row.parent_id;
  else delete base.parentId;
  base.createdAt = row.created_at;
  base.updatedAt = row.updated_at;
  let merged: Record<string, unknown>;
  try {
    merged = state ? mergeNote(base, state) as Record<string, unknown> : base;
  } catch {
    // Defensive: corrupted/legacy stored flowStructure must not make the whole workspace unreadable.
    const safeState: Record<string, unknown> | undefined = state ? { ...state } : undefined;
    if (safeState && 'argumentFlowStructures' in safeState) {
      const valid: Record<string, unknown> = {};
      const flows = safeState.argumentFlowStructures;
      if (flows && typeof flows === 'object' && !Array.isArray(flows)) {
        for (const [docId, flow] of Object.entries(flows as Record<string, unknown>)) {
          try { readFlowStructure(flow); valid[docId] = flow; } catch { /* skip invalid stored flow */ }
        }
      }
      if (Object.keys(valid).length > 0) safeState.argumentFlowStructures = valid;
      else delete safeState.argumentFlowStructures;
    }
    try { merged = safeState ? mergeNote(base, safeState) as Record<string, unknown> : { ...base }; }
    catch { merged = { ...base }; }
  }
  merged.version = row.version;
  return merged as NoteDto;
}

export interface SplitNote {
  title: string;
  content: string;
  noteType: 'project' | 'knowledge';
  parentId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Non-promoted sharable fields (everything except id/title/content/noteType/parentId/createdAt/updatedAt). */
  data: Record<string, unknown>;
  /** Unknown fields (not in sharable or personal whitelists, excluding `version`). */
  legacy: Record<string, unknown>;
  /** Personal fields (USER_STATE_FIELDS + derived argumentFlowStructures). */
  state: Record<string, unknown>;
}

const plain = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Splits a NoteItem-like object into promoted columns, jsonb `data`, unknown `legacy` and personal state. */
export function splitNoteForStorage(note: Record<string, unknown>): SplitNote {
  const share = splitSharableFields(note) as Record<string, unknown>;
  const state = splitUserStateFields(note) as Record<string, unknown>;
  const data: Record<string, unknown> = { ...share };
  for (const field of PROMOTED_NOTE_FIELDS) delete data[field];
  const legacy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(note)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (INTERNAL_FIELDS.has(key) || SHARABLE_SET.has(key) || USER_STATE_SET.has(key)) continue;
    legacy[key] = value;
  }
  const rawParent = note.parentId;
  const parentId = typeof rawParent === 'string' && rawParent.length > 0 ? rawParent : null;
  return {
    title: String(note.title ?? ''),
    content: String(note.content ?? ''),
    noteType: note.noteType === 'project' ? 'project' : 'knowledge',
    parentId,
    createdAt: String(note.createdAt ?? ''),
    updatedAt: String(note.updatedAt ?? ''),
    data,
    legacy,
    state,
  };
}

/** Mirrors desktop `mergeFields`: only fields present in before/after are compared/applied; others preserved. */
export function mergeFieldMap(
  current: Record<string, unknown>,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  skipKeys: ReadonlySet<string> = new Set(),
): Record<string, unknown> {
  if (before === null && after === null) return { ...current };
  const keys = new Set<string>([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const next: Record<string, unknown> = { ...current };
  for (const key of keys) {
    if (skipKeys.has(key)) continue;
    const inAfter = after !== null && Object.hasOwn(after, key) && after[key] !== undefined;
    if (inAfter) next[key] = after[key];
    else delete next[key];
  }
  return next;
}

export function dataFromSharableShare(share: Record<string, unknown>): Record<string, unknown> {
  const data = { ...share };
  for (const field of PROMOTED_NOTE_FIELDS) delete data[field];
  return data;
}

export { plain };
