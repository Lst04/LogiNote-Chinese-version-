import { readFlowStructure } from './flowStructure.js';
import type { UserNoteStateLike } from './types.js';

/** 可分享内容白名单（唯一来源，写进 vault/ metadata.json 的字段） */
export const SHARABLE_NOTE_FIELDS = [
  'id',
  'title',
  'content',
  'generatedContentBlocks',
  'textbook',
  'noteType',
  'projectRole',
  'parentId',
  'tags',
  'aliases',
  'links',
  'backlinks',
  'dueDates',
  'planMeta',
  'planOutcome',
  'resources',
  'referenceSources',
  'createdAt',
  'updatedAt',
  'argumentDocs',
] as const;

/** Direct NoteItem personal fields. Derived argumentFlowStructures is handled by
 * split/merge below, not writable through the generic personal-field patch API. */
export const USER_STATE_FIELDS = [
  'communityImport',
  'dsrState',
  'flowSummary',
  'learningReviewRecords',
  'learningContentMigration',
  'textbookReadingState',
  'questions',
  'lastReferencedAt',
  'aiAnalyzedAt',
  'pinned',
  'isFavorite',
  'color',
  'progressiveProgress',
] as const;

type SharableField = (typeof SHARABLE_NOTE_FIELDS)[number];
type UserStateField = (typeof USER_STATE_FIELDS)[number];

/** 从 NoteItem 提取「可分享内容」字段（白名单） */
export function splitSharableFields<T extends object>(note: T): T {
  const source = note as unknown as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of SHARABLE_NOTE_FIELDS) {
    if (key in note) result[key] = source[key as SharableField];
  }
  // Never export historical words hidden behind an edited/deleted canvas node.
  // Keep the live doc intact; the lossless snapshot belongs to private state.
  const argumentDocs = source.argumentDocs as Array<Record<string, unknown>> | undefined;
  if (argumentDocs) result.argumentDocs = argumentDocs.map(({ flowStructure: _private, ...doc }) => doc);
  return result as unknown as T;
}

/** 从 NoteItem 提取「个人状态」字段 */
export function splitUserStateFields<T extends object>(note: T): UserNoteStateLike {
  const source = note as unknown as Record<string, unknown>;
  const state: Record<string, unknown> = {};
  for (const key of USER_STATE_FIELDS) {
    if (key in note) state[key] = source[key as UserStateField];
  }
  const argumentDocs = source.argumentDocs as Array<Record<string, unknown>> | undefined;
  const structures = (argumentDocs || []).flatMap(doc => doc.flowStructure === undefined ? []
    : [[doc.doc_id as string, readFlowStructure(doc.flowStructure)!] as const]);
  if (structures.length) state.argumentFlowStructures = Object.fromEntries(structures);
  return state as UserNoteStateLike;
}

/** 判断单篇个人状态是否含有任何有效字段（用于迁移检测与过滤） */
export function hasAnyUserState(state?: UserNoteStateLike): boolean {
  if (!state) return false;
  if (state.argumentFlowStructures !== undefined) return true;
  return USER_STATE_FIELDS.some((key) => {
    const v = (state as Record<string, unknown>)[key as string];
    return v !== undefined && v !== null;
  });
}

export interface ProgressiveProgressLike {
  version: 1;
  pageId: string;
  completedPageIds: string[];
  updatedAt: string;
}

/** Web-only private progressive course progress shape (note_user_states.data.progressiveProgress). */
export function isValidProgressiveProgress(value: unknown): value is ProgressiveProgressLike {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !['version', 'pageId', 'completedPageIds', 'updatedAt'].includes(key))) return false;
  return record.version === 1
    && typeof record.pageId === 'string' && record.pageId.length > 0 && record.pageId.length <= 300
    && Array.isArray(record.completedPageIds) && record.completedPageIds.length <= 500
    && record.completedPageIds.every(item => typeof item === 'string' && item.length > 0 && item.length <= 300)
    && typeof record.updatedAt === 'string' && record.updatedAt.length <= 64 && Number.isFinite(Date.parse(record.updatedAt));
}

/** 把「可分享内容」与「个人状态」合并回完整 NoteItem */
export function mergeNote<T extends object, S extends object = UserNoteStateLike>(contentNote: T, state?: S): T {
  const stateRecord = state as Record<string, unknown> | undefined;
  const source = contentNote as unknown as Record<string, unknown>;
  const stateKeys = USER_STATE_FIELDS as readonly string[];
  const merged: Record<string, unknown> = { ...source };
  if (stateRecord) {
    for (const key of stateKeys) {
      if (key in stateRecord) merged[key] = stateRecord[key];
    }
  }
  if (stateRecord?.argumentFlowStructures !== undefined) {
    const structures = stateRecord.argumentFlowStructures;
    if (!structures || typeof structures !== 'object' || Array.isArray(structures)) throw new Error('私人复盘结构格式错误，未替换原始快照');
    const argumentDocs = source.argumentDocs as Array<Record<string, unknown>> | undefined;
    if (argumentDocs) merged.argumentDocs = argumentDocs.map(({ flowStructure: _legacy, ...doc }) => {
      const flowStructure = Object.hasOwn(structures, doc.doc_id as string) ? readFlowStructure((structures as Record<string, unknown>)[doc.doc_id as string]) : undefined;
      return { ...doc, ...(flowStructure ? { flowStructure } : {}) };
    });
  }
  return merged as unknown as T;
}

/** Legacy inline fields never overwrite newer private state during format migration.
 * An existing (including empty) private snapshot map is authoritative.
 */
export function mergeLegacyNoteState<L extends object, C extends object>(legacy: L, current?: C): L & Partial<C> {
  return { ...legacy, ...current };
}
