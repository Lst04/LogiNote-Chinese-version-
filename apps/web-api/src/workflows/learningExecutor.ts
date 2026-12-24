import { ApiError } from '../errors.js';
import type { WorkflowContext, StreamChunkEvent, WorkflowExecutionHooks, WorkflowUsageSummary } from './executor.js';
import { callWorkflowProvider } from './providerCall.js';
import {
  QUICK_CHECK_GENERATE_PROMPT, QUICK_CHECK_EVALUATE_PROMPT, REVIEW_TUTOR_PROMPT, REVIEW_SCORING_PROMPT,
  quickCheckGenerateInputSchema, quickCheckEvaluateInputSchema, reviewTutorInputSchema, reviewScoringInputSchema, reviewScoringOutputSchema,
} from '../shared/workflows/index.js';


/** Extracts the first balanced JSON object from text (string/escape aware; tolerates prose and fences). */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  const raw = String(text ?? '').trim();
  try { const parsed = JSON.parse(raw); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null; } catch { /* fall through */ }
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/u);
  const candidates = [raw, fenced?.[1] ?? ''];
  for (const candidate of candidates) {
    const start = candidate.indexOf('{');
    if (start === -1) continue;
    let depth = 0, inString = false, escaped = false;
    for (let index = start; index < candidate.length; index += 1) {
      const ch = candidate[index];
      if (inString) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') inString = false; continue; }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') { depth -= 1; if (depth === 0) { try { return JSON.parse(candidate.slice(start, index + 1)) as Record<string, unknown>; } catch { break; } } }
    }
  }
  return null;
}

/** Validates a typed input; invalid → 422 validation_failed (client error, no upstream call). */
function parseInput<T>(schema: { safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ path: Array<string | number>; message: string }> } } }, input: unknown): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new ApiError(422, 'validation_failed', '提交的数据未通过校验。', false, undefined, {
    issues: result.error.issues.slice(0, 20).map(item => ({ path: item.path.join('.') || 'body', message: item.message })),
  });
}

function chunk(hooks: WorkflowExecutionHooks, event: StreamChunkEvent): void { hooks.onChunk(event); }

/** One upstream call with usage settlement (delegates to the shared provider caller). */
async function callModel(ctx: WorkflowContext, request: { systemPrompt: string; userInput: string; temperature: number; maxTokens: number }, hooks: WorkflowExecutionHooks): Promise<{ text: string; finishReason?: string; usage: WorkflowUsageSummary; empty: boolean }> {
  const outcome = await callWorkflowProvider(ctx, request, hooks);
  return { text: outcome.content, finishReason: outcome.finishReason, usage: outcome.usage, empty: outcome.empty };
}

/** Validates a generated quick-check card (shape subset of desktop validateQuestions). */
export function validateQuickCheckCard(raw: Record<string, unknown> | null, options: { targets: Array<{ id: string }>; referenceIds: string[]; slots: string[] }): { ok: true; questions: Array<Record<string, unknown>> } | { ok: false; reason: string } {
  if (!raw) return { ok: false, reason: '简测题目不是有效 JSON' };
  if (typeof raw.unavailable === 'string' && raw.unavailable.trim()) return { ok: false, reason: '当前笔记缺少可靠的出题依据，请先补全相关内容。' };
  if (!['quick-check-card-v1', 'quick-check-card-v2'].includes(String(raw.protocol))) return { ok: false, reason: '简测题目协议无效' };
  if (!Array.isArray(raw.questions) || raw.questions.length !== options.slots.length) return { ok: false, reason: '简测题目数量与请求位置不一致' };
  const targetIds = new Set(options.targets.map(target => target.id));
  const referenceIds = new Set(options.referenceIds);
  const questions: Array<Record<string, unknown>> = [];
  for (const [index, value] of (raw.questions as unknown[]).entries()) {
    const id = options.slots[index];
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, reason: `第 ${id} 题格式无效` };
    const question = value as Record<string, unknown>;
    const answer = question.privateAnswer && typeof question.privateAnswer === 'object' ? question.privateAnswer as Record<string, unknown> : null;
    if (question.id !== id) return { ok: false, reason: `第 ${id} 题编号不一致` };
    const type = typeof question.type === 'string' ? question.type : '';
    const openTypes = new Set(['open', 'application', 'calculation', 'proof']);
    if (index === 0 ? !openTypes.has(type) : !['choice', 'true_false'].includes(type)) return { ok: false, reason: `第 ${id} 题题型无效` };
    if (typeof question.prompt !== 'string' || !question.prompt.trim() || question.prompt.length > 800) return { ok: false, reason: `第 ${id} 题题干无效` };
    if (!Array.isArray(question.criterionIds) || question.criterionIds.length === 0 || question.criterionIds.length > 8
      || (question.criterionIds as unknown[]).some(item => typeof item !== 'string' || !targetIds.has(item))) return { ok: false, reason: `第 ${id} 题检验项超出范围` };
    if (!Array.isArray(question.referenceIds) || question.referenceIds.length === 0 || question.referenceIds.length > 8
      || (question.referenceIds as unknown[]).some(item => typeof item !== 'string' || !referenceIds.has(item))) return { ok: false, reason: `第 ${id} 题引用无效` };
    if (!answer || typeof answer.explanation !== 'string' || !answer.explanation.trim() || answer.explanation.length > 1500) return { ok: false, reason: `第 ${id} 题缺少答案解释` };
    if (!Array.isArray(answer.referenceQuotes) || answer.referenceQuotes.length === 0 || answer.referenceQuotes.length > 12
      || (answer.referenceQuotes as unknown[]).some(item => !item || typeof item !== 'object' || typeof (item as Record<string, unknown>).referenceId !== 'string'
        || !referenceIds.has((item as Record<string, unknown>).referenceId as string) || typeof (item as Record<string, unknown>).quote !== 'string'
        || ((item as Record<string, unknown>).quote as string).length === 0 || ((item as Record<string, unknown>).quote as string).length > 240)) return { ok: false, reason: `第 ${id} 题引用原文无效` };
    if (index > 0) {
      if (!Array.isArray(question.options) || question.options.length < 2 || question.options.length > 4
        || (type === 'true_false' && question.options.length !== 2)) return { ok: false, reason: `第 ${id} 题选项无效` };
      const ids = new Set<string>();
      for (const option of question.options as unknown[]) {
        if (!option || typeof option !== 'object') return { ok: false, reason: `第 ${id} 题选项无效` };
        const row = option as Record<string, unknown>;
        if (typeof row.id !== 'string' || typeof row.text !== 'string' || !row.text.trim() || row.text.length > 300 || ids.has(row.id)) return { ok: false, reason: `第 ${id} 题选项无效` };
        ids.add(row.id);
      }
      if (typeof answer.optionId !== 'string' || !ids.has(answer.optionId)) return { ok: false, reason: `第 ${id} 题答案选项不匹配` };
    }
    const design = question.design;
    if (design !== undefined) {
      if (!design || typeof design !== 'object' || Array.isArray(design)) return { ok: false, reason: `第 ${id} 题设计说明无效` };
      const d = design as Record<string, unknown>;
      for (const key of ['operation', 'scenario', 'focus', 'requiredDetail']) {
        if (typeof d[key] !== 'string' || !(d[key] as string).trim() || (d[key] as string).length > 200) return { ok: false, reason: `第 ${id} 题设计说明无效` };
      }
    }
    questions.push({ ...question, id });
  }
  return { ok: true, questions };
}

/** quick-check-generate: validated card, one bounded repair of invalid shape, then response + usage. */
export async function executeQuickCheckGenerate(ctx: WorkflowContext, input: unknown, hooks: WorkflowExecutionHooks): Promise<{ result: unknown; usage: WorkflowUsageSummary }> {
  const typed = parseInput(quickCheckGenerateInputSchema, input);
  const slots = typed.requestedSlots ?? ['Q1', 'Q2', 'Q3'].slice(0, typed.targets.length);
  const referenceIds = typed.sources.map(source => source.sourceId);
  const userInput = JSON.stringify({
    noteId: typed.noteId, title: typed.noteTitle, noteContent: typed.noteContent,
    targets: typed.targets, requiredCriterionIds: typed.requestedCriterionIds ?? [],
    sources: typed.sources, previousQuestions: typed.previousQuestions ?? [], requestedSlots: slots,
  });
  let usage = emptyUsage();
  let text = '';
  let validated: ReturnType<typeof validateQuickCheckCard> | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const request = attempt === 0
      ? { systemPrompt: QUICK_CHECK_GENERATE_PROMPT, userInput, temperature: 0.2, maxTokens: 6000 }
      : { systemPrompt: `${QUICK_CHECK_GENERATE_PROMPT}\n这是唯一一次修复：只补齐/修正题目结构，不改变事实与依据；不得新增 targets/sources 之外的编号。`, userInput: JSON.stringify({ noteId: typed.noteId, title: typed.noteTitle, targets: typed.targets, sources: typed.sources, previousQuestions: typed.previousQuestions ?? [], requestedSlots: slots, repair: (validated && !validated.ok ? validated.reason : '') }), temperature: 0.1, maxTokens: 6000 };
    const outcome = await callModel(ctx, request, hooks);
    usage = mergeUsage(usage, outcome.usage);
    text = outcome.text;
    const parsed = extractJsonObject(text);
    validated = validateQuickCheckCard(parsed, { targets: typed.targets, referenceIds, slots });
    if (validated.ok) { chunk(hooks, { type: 'content', text }); return { result: { protocol: 'quick-check-card-v2', questions: validated.questions, noteId: typed.noteId }, usage }; }
    if (attempt === 0) chunk(hooks, { type: 'diagnostics', text: `简测格式修复：${validated.reason}` });
  }
  throw new ApiError(502, 'llm_upstream_error', '模型返回的简测题目格式无效，请重试。');
}

/** quick-check-evaluate: parses the desktop evaluation protocol with a bounded per-question repair. */
export async function executeQuickCheckEvaluate(ctx: WorkflowContext, input: unknown, hooks: WorkflowExecutionHooks): Promise<{ result: unknown; usage: WorkflowUsageSummary }> {
  const typed = parseInput(quickCheckEvaluateInputSchema, input);
  const userInput = JSON.stringify({
    sessionId: typed.sessionId, noteId: typed.noteId, knowledgePointTitle: typed.noteTitle,
    questionTasks: typed.questions.map(question => ({
      questionId: question.id, type: question.type, prompt: question.prompt, answer: question.answer,
      criterionIds: question.criterionIds, referenceIds: question.referenceIds, options: question.options,
    })),
    sources: typed.sources, criteria: typed.criteria,
  });
  let usage = emptyUsage();
  let results: Array<Record<string, unknown>> | null = null;
  let repairIds: string[] = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const request = attempt === 0
      ? { systemPrompt: QUICK_CHECK_EVALUATE_PROMPT, userInput, temperature: 0, maxTokens: 7000 }
      : { systemPrompt: `${QUICK_CHECK_EVALUATE_PROMPT}\n这是唯一一次逐题修复：只输出 questionTasks 中的题目，原题原作答不变；修复证据定位与范围绑定，不能把资料不足改成通过。`, userInput: JSON.stringify({ sessionId: typed.sessionId, sources: typed.sources, criteria: typed.criteria, questionTasks: (typed.questions.filter(question => repairIds.includes(question.id)).map(question => ({ questionId: question.id, type: question.type, prompt: question.prompt, answer: question.answer, criterionIds: question.criterionIds, referenceIds: question.referenceIds, options: question.options }))) }), temperature: 0, maxTokens: 7000 };
    const outcome = await callModel(ctx, request, hooks);
    usage = mergeUsage(usage, outcome.usage);
    const parsed = extractJsonObject(outcome.text);
    const evaluated = parsed ? parseEvaluation(parsed, typed) : null;
    if (evaluated && evaluated.rows.length === typed.questions.length) {
      if (attempt === 0) chunk(hooks, { type: 'content', text: outcome.text });
      results = evaluated.rows;
      break;
    }
    if (attempt === 0) {
      chunk(hooks, { type: 'diagnostics', text: `简测评价修复：${evaluated ? '部分题目结果缺失' : '评价 JSON 无效'}` });
      repairIds = evaluated ? typed.questions.filter(question => !evaluated.rows.some(row => row.questionId === question.id)).map(question => question.id) : typed.questions.map(question => question.id);
      if (!repairIds.length) return { result: { protocol: 'quick-check-evaluation-v3', sessionId: typed.sessionId, questionEvaluations: [] }, usage };
    }
  }
  return { result: { protocol: 'quick-check-evaluation-v3', sessionId: typed.sessionId, questionEvaluations: results ?? [] }, usage };
}

function parseEvaluation(raw: Record<string, unknown>, typed: { questions: Array<{ id: string }>; sessionId: string }): { rows: Array<Record<string, unknown>> } | null {
  if (typeof raw.protocol !== 'string' || !['quick-check-evaluation-v2', 'quick-check-evaluation-v3'].includes(raw.protocol)) return null;
  if (!Array.isArray(raw.questionEvaluations)) return null;
  const rows: Array<Record<string, unknown>> = [];
  for (const value of raw.questionEvaluations as unknown[]) {
    if (!value || typeof value !== 'object') continue;
    const row = value as Record<string, unknown>;
    if (typeof row.questionId !== 'string' || !typed.questions.some(question => question.id === row.questionId)) continue;
    if (!Array.isArray(row.criteria) || row.criteria.length === 0 || row.criteria.length > 24) continue;
    rows.push(row);
  }
  return { rows };
}

/** review-tutor: streams the tutor answer; 12s-ish long output bounded, optional one retry on empty content. */
export async function executeReviewTutor(ctx: WorkflowContext, input: unknown, hooks: WorkflowExecutionHooks): Promise<{ result: unknown; usage: WorkflowUsageSummary }> {
  const typed = parseInput(reviewTutorInputSchema, input);
  const history = typed.history.map(message => `${message.role === 'tutor' ? '导师' : '学生'}: ${message.content}`).join('\n');
  const context = [
    typed.noteTitle ? `知识点：${typed.noteTitle}` : '', typed.knowledgeContext ? `知识上下文：\n${typed.knowledgeContext}` : '',
    typed.projectKnowledgeNames?.length ? `项目知识点：${typed.projectKnowledgeNames.join('、')}` : '',
    typed.anchors?.length ? `锚点：${typed.anchors.join('、')}` : '', typed.weakNames?.length ? `薄弱点：${typed.weakNames.join('、')}` : '',
    typed.hintLevel !== undefined ? `本轮提示级别：${typed.hintLevel}/4` : '',
    typed.requireCheckMarker ? '本题需要 [检验:…] 标记。' : '',
    typed.allowedCriterionIds?.length ? `本题可选参考检验项：${typed.allowedCriterionIds.join('、')}` : '',
  ].filter(Boolean).join('\n\n');
  let usage = emptyUsage();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const outcome = await callModel(ctx, { systemPrompt: REVIEW_TUTOR_PROMPT, userInput: `${context}\n\n对话历史：\n${history}\n\n请只提出一个下一步问题。`, temperature: 0.3, maxTokens: 1500 }, hooks);
    usage = mergeUsage(usage, outcome.usage);
    const visible = outcome.text.replace(/\[(?:意图|检验)[:：][^\]]*\]/gu, '').trim();
    if (visible) return { result: { content: outcome.text }, usage };
  }
  throw new ApiError(502, 'llm_upstream_error', '导师回复为空，请重试。');
}

/** review-scoring: validated four-dimension JSON (strict output schema); response event carries the object. */
export async function executeReviewScoring(ctx: WorkflowContext, input: unknown, hooks: WorkflowExecutionHooks): Promise<{ result: unknown; usage: WorkflowUsageSummary }> {
  const typed = parseInput(reviewScoringInputSchema, input);
  const history = typed.history.map(message => `${message.role === 'tutor' ? '导师' : '学生'}: ${message.content}`).join('\n');
  const evidence = (typed.evidence ?? []).map((item, index) => `${index + 1}. 提示级别 ${item.hintLevel}/4；目标 ${item.targetKnowledgeNames?.join('、') || '项目整体'}；回答 ${item.answer}`).join('\n');
  let usage = emptyUsage();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const outcome = await callModel(ctx, {
      systemPrompt: REVIEW_SCORING_PROMPT,
      userInput: [typed.noteTitle ? `知识点：${typed.noteTitle}` : '', typed.knowledgeContext ? `知识上下文：\n${typed.knowledgeContext}` : '',
        `完整对话历史：\n${history}`, evidence ? `作答证据与提示依赖：\n${evidence}` : ''].filter(Boolean).join('\n\n') + '\n\n请基于学生自己产生的证据评估掌握程度并输出 JSON。',
      temperature: 0, maxTokens: 4000,
    }, hooks);
    usage = mergeUsage(usage, outcome.usage);
    const parsed = extractJsonObject(outcome.text);
    const validated = parsed ? reviewScoringOutputSchema.safeParse(parsed) : null;
    if (validated?.success) {
      const result = validated.data;
      chunk(hooks, { type: 'content', text: outcome.text });
      return { result, usage };
    }
    if (attempt === 0) chunk(hooks, { type: 'diagnostics', text: '评分结果格式无效，已请求一次修复。' });
  }
  throw new ApiError(502, 'llm_upstream_error', '评分结果解析失败，请重试。');
}

function emptyUsage(): WorkflowUsageSummary { return { inputTokens: 0, outputTokens: 0, estimated: false, calls: 0 }; }
function mergeUsage(total: WorkflowUsageSummary, next: WorkflowUsageSummary): WorkflowUsageSummary {
  return { inputTokens: total.inputTokens + next.inputTokens, outputTokens: total.outputTokens + next.outputTokens, estimated: total.estimated || next.estimated, calls: total.calls + next.calls };
}


