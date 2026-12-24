import type { NoteLike } from './types.js';

/** Only changed notes cross the save boundary. `before` is the last acknowledged
 * baseline, not the latest visible in-flight draft. */
export interface VaultNotesDelta<T = NoteLike> {
  /** Phase 3 Web extension: expected server version per involved note id (null = absent). */
  baseVersions?: Record<string, number | null>;
  upserts: Array<{ note: T; before: T | null }>;
  removed: Array<{ id: string; before: T }>;
  /** Re-resolved alias/title links for otherwise unchanged peers. */
  derivedLinks?: Array<{ id: string; links: string[]; expectedUpdatedAt: string; expectedTitle: string }>;
  /** Explicit selected knowledge-object migration. */
  knowledgeMerges?: Array<{ sourceId: string; targetId: string }>;
}

/** Case-insensitive portable note-id key used for collision checks. */
export function portableNoteIdKey(id: string): string {
  return id.toLowerCase();
}

export function isValidDeltaNoteId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 300
    && !/[<>:"/\\|?*\u0000-\u001f]/u.test(id) && id !== '.' && id !== '..';
}

function validateNote(note: unknown): void {
  const value = note as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !isValidDeltaNoteId(value.id)
    || typeof value.content !== 'string' || typeof value.title !== 'string'
    || !['project', 'knowledge'].includes(value.noteType as string) || !Array.isArray(value.tags)
    || !Array.isArray(value.links) || !Array.isArray(value.backlinks) || !Array.isArray(value.dueDates)
    || typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string') throw new Error('笔记增量字段无效，未覆盖本地文件');
}

const DELTA_TOP_KEYS = ['upserts', 'removed', 'derivedLinks', 'knowledgeMerges', 'baseVersions'];

/** Validates a VaultNotesDelta (same rules as the desktop vault IPC boundary, plus optional baseVersions). */
export function validateVaultNotesDelta<T = any>(input: unknown): VaultNotesDelta<T> {
  const value = input as VaultNotesDelta<T>;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(name => !DELTA_TOP_KEYS.includes(name))
    || !Array.isArray(value.upserts) || !Array.isArray(value.removed)
    || (value.derivedLinks !== undefined && !Array.isArray(value.derivedLinks))
    || value.upserts.length + value.removed.length + (value.derivedLinks?.length || 0) > 20000) throw new Error('笔记增量请求无效');
  const names = new Set<string>();
  const claim = (id: string) => {
    const name = portableNoteIdKey(`${id}.md`);
    if (names.has(name)) throw new Error('笔记增量ID重复');
    names.add(name);
  };
  for (const entry of value.upserts) {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).some(name => name !== 'note' && name !== 'before')) throw new Error('笔记增量项目无效');
    validateNote(entry.note); claim((entry.note as unknown as { id: string }).id);
    if (entry.before !== null) {
      validateNote(entry.before);
      if ((entry.before as unknown as { id: string }).id !== (entry.note as unknown as { id: string }).id) throw new Error('笔记基线ID不匹配');
    }
  }
  for (const entry of value.removed) {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).some(name => name !== 'id' && name !== 'before')) throw new Error('笔记移除项目无效');
    validateNote(entry.before);
    if (entry.id !== (entry.before as unknown as { id: string }).id) throw new Error('笔记移除ID不匹配');
    claim(entry.id);
  }
  for (const entry of value.derivedLinks || []) {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).some(name => !['id', 'links', 'expectedUpdatedAt', 'expectedTitle'].includes(name))
      || typeof entry.id !== 'string' || !entry.id || entry.id.length > 300 || /[<>:"/\\|?*\u0000-\u001f]/u.test(entry.id)
      || !Array.isArray(entry.links) || entry.links.length > 100000 || entry.links.some(link => typeof link !== 'string' || link.length > 50000)
      || typeof entry.expectedUpdatedAt !== 'string' || typeof entry.expectedTitle !== 'string') throw new Error('派生链接变更无效');
    claim(entry.id);
  }
  if (value.knowledgeMerges !== undefined && (!Array.isArray(value.knowledgeMerges) || value.knowledgeMerges.length > 30
    || new Set(value.knowledgeMerges.map(row => row?.sourceId)).size !== value.knowledgeMerges.length)) throw new Error('知识点迁移范围无效');
  for (const row of value.knowledgeMerges || []) {
    if (!row || Object.keys(row).some(name => !['sourceId', 'targetId'].includes(name)) || typeof row.targetId !== 'string' || !row.targetId
      || row.targetId === row.sourceId || !value.removed.some(entry => entry.id === row.sourceId && (entry.before as unknown as { noteType?: string }).noteType === 'knowledge')
      || !value.upserts.some(entry => (entry.note as unknown as { id: string }).id === row.targetId && (entry.note as unknown as { noteType?: string }).noteType === 'knowledge')) throw new Error('知识点迁移必须属于本次明确删除和保存的对象');
  }
  if (value.baseVersions !== undefined) {
    if (!value.baseVersions || typeof value.baseVersions !== 'object' || Array.isArray(value.baseVersions)) throw new Error('笔记基版本无效');
    for (const [id, version] of Object.entries(value.baseVersions)) {
      if (!isValidDeltaNoteId(id) || (version !== null && (!Number.isInteger(version) || (version as number) < 0))) throw new Error('笔记基版本无效');
    }
  }
  return structuredClone(value);
}

/** Involved note ids of a delta (used by Web clients/servers for baseVersions coverage). */
export function deltaInvolvedIds(delta: { upserts: Array<{ note: unknown }>; removed: Array<{ id: string }>; derivedLinks?: Array<{ id: string }>; knowledgeMerges?: Array<{ sourceId: string; targetId: string }> }): string[] {
  const ids = new Set<string>();
  for (const entry of delta.upserts) ids.add((entry.note as { id: string }).id);
  for (const entry of delta.removed) ids.add(entry.id);
  for (const entry of delta.derivedLinks || []) ids.add(entry.id);
  for (const row of delta.knowledgeMerges || []) { ids.add(row.sourceId); ids.add(row.targetId); }
  return [...ids].sort();
}
