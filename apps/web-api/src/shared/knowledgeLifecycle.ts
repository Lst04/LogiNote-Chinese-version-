import type { NoteLike } from './types.js';

export interface KnowledgeDisposition { id: string; title: string; aliases: string[]; targetId?: string; at: string }
export interface KnowledgeLifecycle { version: 1; entries: KnowledgeDisposition[] }
export const EMPTY_KNOWLEDGE_LIFECYCLE: KnowledgeLifecycle = { version: 1, entries: [] };

export const knowledgeName = (name: string) => name.normalize('NFKC').trim().toLocaleLowerCase();

export function validateKnowledgeLifecycle(value: unknown): KnowledgeLifecycle {
  if (value == null) return { version: 1, entries: [] };
  const file = value as KnowledgeLifecycle;
  if (file.version !== 1 || !Array.isArray(file.entries) || file.entries.length > 20000 || file.entries.some(row => !row
    || typeof row.id !== 'string' || !row.id || typeof row.title !== 'string' || !Array.isArray(row.aliases)
    || row.aliases.some(name => typeof name !== 'string') || typeof row.at !== 'string'
    || row.targetId !== undefined && (typeof row.targetId !== 'string' || !row.targetId || row.targetId === row.id))
    || new Set(file.entries.map(row => row.id)).size !== file.entries.length) throw new Error('知识点整理记录无效，已停止自动创建');
  return file;
}

export function knowledgeDisposition(file: KnowledgeLifecycle, id?: string, title?: string): KnowledgeDisposition | undefined {
  const ids = new Map(file.entries.map(row => [row.id, row]));
  const exact = id && ids.get(id);
  if (exact) return exact;
  if (!title) return;
  const name = knowledgeName(title);
  const matches = file.entries.filter(row => new Set([row.title, ...row.aliases].map(knowledgeName)).has(name));
  if (matches.length === 1) return matches[0];
  if (matches.length && matches.every(row => row.targetId && row.targetId === matches[0].targetId)) return matches[0];
}

export function knowledgeDestination(file: KnowledgeLifecycle, id: string): string | undefined {
  const ids = new Map(file.entries.map(row => [row.id, row]));
  const seen = new Set<string>();
  let next = id;
  while (!seen.has(next)) {
    seen.add(next);
    const row = ids.get(next);
    if (!row) return next;
    if (!row.targetId) return;
    next = row.targetId;
  }
}

/** Private identity migration, not a claim that the old and new names are synonyms. */
export function migratedKnowledge<T extends Pick<NoteLike, 'id' | 'title' | 'aliases'>>(file: KnowledgeLifecycle, name: string, notes: readonly T[]): T | undefined {
  const disposition = knowledgeDisposition(file, undefined, name);
  const id = disposition && knowledgeDestination(file, disposition.id);
  return id ? notes.find(note => note.id === id) : undefined;
}

export interface KnowledgeLifecycleDelta {
  upserts: Array<{ note: { id: string; noteType: string; title?: string; aliases?: string[] }; before: unknown }>;
  removed: Array<{ id: string; before: { noteType: string; title: string; aliases?: string[] } }>;
  knowledgeMerges?: Array<{ sourceId: string; targetId: string }>;
}

export function nextKnowledgeLifecycle(file: KnowledgeLifecycle, delta: KnowledgeLifecycleDelta, at = new Date().toISOString()): KnowledgeLifecycle {
  const entries = new Map(file.entries.map(row => [row.id, row]));
  for (const { note, before } of delta.upserts) if (note.noteType === 'knowledge' && !before) entries.delete(note.id);
  const merges = new Map((delta.knowledgeMerges || []).map(row => [row.sourceId, row.targetId]));
  for (const { id, before } of delta.removed) if (before.noteType === 'knowledge') entries.set(id,
    { id, title: before.title, aliases: before.aliases || [], ...(merges.has(id) ? { targetId: merges.get(id)! } : {}), at: entries.get(id)?.at || at });
  return validateKnowledgeLifecycle({ version: 1, entries: [...entries.values()] });
}
