import { readFlowStructure } from '../shared/flowStructure.js';
import { isValidDeltaNoteId } from '../shared/vaultDelta.js';
import { USER_STATE_FIELDS, isValidProgressiveProgress } from '../shared/noteFields.js';

export interface Issue { path: string; message: string }

const MAX_JSON_DEPTH = 64;
const plain = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Iterative depth guard (avoids recursion/stack overflow on hostile payloads). */
export function exceedsJsonDepth(root: unknown, max = MAX_JSON_DEPTH): boolean {
  if (!root || typeof root !== 'object') return false;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 1 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (depth > max) return true;
    if (Array.isArray(value)) {
      for (const item of value) if (item && typeof item === 'object') stack.push({ value: item, depth: depth + 1 });
    } else {
      for (const item of Object.values(value as Record<string, unknown>)) if (item && typeof item === 'object') stack.push({ value: item, depth: depth + 1 });
    }
  }
  return false;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;
function isDateOnly(value: unknown): value is string {
  return typeof value === 'string' && DATE_ONLY.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value;
}

function isStringArray(value: unknown, maxLength = 50000): boolean {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && item.length <= maxLength);
}

function isValidTextbookReadingStateValue(value: unknown): boolean {
  if (!plain(value)) return false;
  return Object.keys(value).every(key => ['revisionId', 'lastReadAt', 'blockAnchor', 'scrollTop'].includes(key))
    && typeof value.revisionId === 'string' && value.revisionId.length > 0 && value.revisionId.length <= 300
    && typeof value.lastReadAt === 'string' && value.lastReadAt.length <= 64 && Number.isFinite(Date.parse(value.lastReadAt))
    && (value.blockAnchor === undefined || (typeof value.blockAnchor === 'string' && value.blockAnchor.length <= 240))
    && (value.scrollTop === undefined || (typeof value.scrollTop === 'number' && Number.isFinite(value.scrollTop) && value.scrollTop >= 0 && value.scrollTop <= 100_000_000));
}

/** Validates one personal-state field value (top-level). Mirrors desktop personalNoteSave validation. */
export function validatePersonalStateField(field: string, value: unknown, path: string): Issue[] {
  const issues: Issue[] = [];
  const push = (message: string) => issues.push({ path, message });
  if (value === undefined || value === null) return issues; // removal
  switch (field) {
    case 'pinned':
    case 'isFavorite':
      if (typeof value !== 'boolean') push(`${field} 必须是布尔值。`);
      break;
    case 'color':
      if (typeof value !== 'string' || value.length > 64) push('color 必须是字符串。');
      break;
    case 'flowSummary':
    case 'aiAnalyzedAt':
    case 'lastReferencedAt':
      if (typeof value !== 'string') push(`${field} 必须是字符串。`);
      break;
    case 'questions':
    case 'learningReviewRecords':
      if (!Array.isArray(value) || value.length > 20000 || value.some(item => !plain(item))) push(`${field} 必须是对象数组。`);
      break;
    case 'learningContentMigration':
      if (!plain(value)) { push('learningContentMigration 必须是对象。'); break; }
      if (value.schemaVersion !== undefined && (typeof value.schemaVersion !== 'number' || !Number.isFinite(value.schemaVersion))) push('learningContentMigration.schemaVersion 无效。');
      if (value.originalContent !== undefined && typeof value.originalContent !== 'string') push('learningContentMigration.originalContent 必须是字符串。');
      if (value.originalArgumentDocIds !== undefined && !isStringArray(value.originalArgumentDocIds)) push('learningContentMigration.originalArgumentDocIds 必须是文字数组。');
      break;
    case 'textbookReadingState':
      if (!isValidTextbookReadingStateValue(value)) push('textbookReadingState 格式无效。');
      break;
    case 'communityImport':
      if (!plain(value)
        || typeof value.accountId !== 'string' || typeof value.entryId !== 'string'
        || typeof value.versionId !== 'string' || typeof value.sourceId !== 'string'
        || (value.sourceUrl !== undefined && typeof value.sourceUrl !== 'string')) push('communityImport 格式无效。');
      break;
    case 'progressiveProgress':
      if (!isValidProgressiveProgress(value)) push('progressiveProgress 格式无效。');
      break;
    case 'dsrState':
      if (!plain(value)) { push('dsrState 必须是对象。'); break; }
      if (value.lastReviewedAt !== undefined && value.lastReviewedAt !== null && typeof value.lastReviewedAt !== 'string') push('dsrState.lastReviewedAt 无效。');
      for (const key of ['difficulty', 'stability', 'reviewCount', 'consecutiveCorrect', 'consecutiveWrong', 'conceptMastery', 'conceptMasterySamples']) {
        if (value[key] !== undefined && (typeof value[key] !== 'number' || !Number.isFinite(value[key]))) push(`dsrState.${key} 必须是有限数值。`);
      }
      for (const key of ['practiceSessionIds', 'reviewSessionIds']) {
        if (value[key] !== undefined && !isStringArray(value[key])) push(`dsrState.${key} 必须是文字数组。`);
      }
      break;
    case 'argumentFlowStructures': {
      if (!plain(value)) { push('argumentFlowStructures 必须是对象映射。'); break; }
      for (const [docId, flow] of Object.entries(value)) {
        if (!docId || docId.length > 300) { push(`argumentFlowStructures 的键无效：${docId.slice(0, 40)}`); continue; }
        try { readFlowStructure(flow); } catch (error) {
          issues.push({ path: `${path}.${docId}`, message: error instanceof Error ? error.message : '复盘原始论证结构无效' });
        }
      }
      break;
    }
    default:
      break;
  }
  return issues;
}

/** Validates all personal-state fields of a state map (skips unknown keys; caller restricts keys). */
export function validatePersonalStateMap(state: Record<string, unknown>, path: string): Issue[] {
  const issues: Issue[] = [];
  for (const field of [...USER_STATE_FIELDS, 'argumentFlowStructures']) {
    if (Object.hasOwn(state, field)) issues.push(...validatePersonalStateField(field, state[field], `${path}.${field}`));
  }
  return issues;
}

/** Strict note-field validation for Web API delta inputs (aligned with noteBackupValidation shapes). */
export function validateDeltaNoteShape(note: unknown, path: string): Issue[] {
  const issues: Issue[] = [];
  const push = (field: string, message: string) => issues.push({ path: `${path}.${field}`, message });
  if (!plain(note)) { issues.push({ path, message: '笔记必须是对象。' }); return issues; }
  if (!isValidDeltaNoteId(note.id)) push('id', '笔记编号无效。');
  if (typeof note.title !== 'string') push('title', '标题必须是字符串。');
  if (typeof note.content !== 'string') push('content', '正文必须是字符串。');
  if (!['project', 'knowledge'].includes(note.noteType as string)) push('noteType', '笔记类型无效。');
  if (typeof note.createdAt !== 'string' || !Number.isFinite(Date.parse(note.createdAt))) push('createdAt', '创建时间无效。');
  if (typeof note.updatedAt !== 'string' || !Number.isFinite(Date.parse(note.updatedAt))) push('updatedAt', '修改时间无效。');
  if (note.parentId !== undefined && !isValidDeltaNoteId(note.parentId)) push('parentId', '父项目编号无效。');
  for (const key of ['tags', 'aliases', 'links', 'backlinks', 'generatedContentBlocks']) {
    if (note[key] === undefined) {
      if (key === 'tags' || key === 'links' || key === 'backlinks') push(key, `${key} 必须是文字数组。`);
      continue;
    }
    if (!isStringArray(note[key])) push(key, `${key} 必须是文字数组。`);
  }
  if (!Array.isArray(note.dueDates)) push('dueDates', '计划任务格式不正确。');
  else if (note.dueDates.length > 20000) push('dueDates', '计划任务数量过多。');
  else {
    for (let index = 0; index < note.dueDates.length; index += 1) {
      const task = note.dueDates[index];
      if (!plain(task) || typeof task.id !== 'string' || typeof task.taskText !== 'string' || !isDateOnly(task.dueDate)
        || typeof task.completed !== 'boolean' || !['high', 'medium', 'low'].includes(task.priority as string)) {
        push(`dueDates[${index}]`, '计划任务字段无效。'); break;
      }
    }
  }
  for (const key of ['textbook', 'planMeta', 'dsrState', 'textbookReadingState', 'learningContentMigration']) {
    if (note[key] !== undefined && !plain(note[key])) push(key, `${key} 格式不正确。`);
  }
  if (note.textbook && plain(note.textbook)) {
    const textbook = note.textbook;
    if (textbook.schemaVersion !== 1 || ['textbookId', 'regionId', 'revisionId'].some(key => typeof textbook[key] !== 'string')
      || ['chapters', 'sources', 'assets'].some(key => textbook[key] !== undefined && !Array.isArray(textbook[key]))) push('textbook', '教材清单格式不正确。');
  }
  for (const key of ['resources', 'referenceSources', 'argumentDocs', 'learningReviewRecords', 'questions']) {
    if (note[key] !== undefined && (!Array.isArray(note[key]) || (note[key] as unknown[]).some(item => !plain(item)))) push(key, `${key} 格式不正确。`);
  }
  if (Array.isArray(note.argumentDocs)) {
    for (let index = 0; index < note.argumentDocs.length; index += 1) {
      const doc = note.argumentDocs[index] as Record<string, unknown>;
      if (!plain(doc) || typeof doc.doc_id !== 'string' || !Array.isArray(doc.nodes) || !Array.isArray(doc.edges)) { push(`argumentDocs[${index}]`, '论证图格式不正确。'); continue; }
      if (doc.flowStructure !== undefined) {
        try { readFlowStructure(doc.flowStructure); } catch (error) {
          issues.push({ path: `${path}.argumentDocs[${index}].flowStructure`, message: error instanceof Error ? error.message : '复盘原始论证结构无效' });
        }
      }
    }
  }
  for (const key of ['pinned', 'isFavorite']) if (note[key] !== undefined && typeof note[key] !== 'boolean') push(key, `${key}格式不正确。`);
  if (note.textbookReadingState !== undefined && note.textbookReadingState !== null && !isValidTextbookReadingStateValue(note.textbookReadingState)) push('textbookReadingState', '阅读状态格式无效。');
  if (note.argumentFlowStructures !== undefined) issues.push(...validatePersonalStateField('argumentFlowStructures', note.argumentFlowStructures, `${path}.argumentFlowStructures`));
  if (note.communityImport !== undefined) issues.push(...validatePersonalStateField('communityImport', note.communityImport, `${path}.communityImport`));
  if (note.questions !== undefined) issues.push(...validatePersonalStateField('questions', note.questions, `${path}.questions`));
  if (note.learningReviewRecords !== undefined) issues.push(...validatePersonalStateField('learningReviewRecords', note.learningReviewRecords, `${path}.learningReviewRecords`));
  if (note.learningContentMigration !== undefined) issues.push(...validatePersonalStateField('learningContentMigration', note.learningContentMigration, `${path}.learningContentMigration`));
  if (note.flowSummary !== undefined) issues.push(...validatePersonalStateField('flowSummary', note.flowSummary, `${path}.flowSummary`));
  if (note.color !== undefined) issues.push(...validatePersonalStateField('color', note.color, `${path}.color`));
  if (note.progressiveProgress !== undefined) issues.push(...validatePersonalStateField('progressiveProgress', note.progressiveProgress, `${path}.progressiveProgress`));
  if (issues.length > 24) issues.length = 24;
  return issues;
}
