import type { Database } from '../db.js';
import { ApiError } from '../errors.js';
import type { LlmProviderConfig, ResolvedLlmConfig } from '../llm/config.js';
import { LlmUpstreamError, streamProvider, type ProviderCallRequest } from '../llm/providers/stream.js';
import {
  PLAN_CORE_SCOPE_RULES, PLAN_GENERATION_PROMPT, STUDY_TASK_PROMPT,
  isPlanGenerationTruncated, readPlanGenerationResponse,
  type PlanGenerationInput, type StudyTaskGenerationInput,
} from '../shared/workflows/index.js';
import { reserveUsage, settleUsage } from '../ai/usage.js';

export const PLAN_GENERATION_BASE_TOKENS = 12288;
export const PLAN_GENERATION_RETRY_TOKENS = 16384;
const PLAN_COMPATIBILITY_TOKENS = 8192;
const PLAN_MAX_CALLS = 3;

export interface StreamChunkEvent {
  type: 'content' | 'diagnostics' | 'activity' | 'response';
  text: string;
  activity?: { phase: 'reasoning' | 'responding' };
  result?: unknown;
}

export interface WorkflowUsageSummary {
  inputTokens: number;
  outputTokens: number;
  estimated: boolean;
  calls: number;
}

export interface WorkflowExecutionHooks {
  onChunk(chunk: StreamChunkEvent): void;
  onProgress?(message: string): void;
}

export interface WorkflowContext {
  db: Database;
  llm: ResolvedLlmConfig;
  userId: string;
  workspaceId: string;
  workflowId: string;
  requestId: string;
  idempotencyKey: string;
  provider: LlmProviderConfig;
  model: string;
  signal: AbortSignal;
  onUsageCall?: (callIndex: number) => void;
  /** Optional per-request call counter (starts after any earlier attempts' rows). */
  nextCallIndex?: () => number;
  /**
   * Maximum tokens this request may still charge to the monthly quota (from its
   * pre-flight reservation). Undefined = unlimited (quota 0). Capping settled
   * tokens at the reservation keeps recorded monthly usage within the limit even
   * when an upstream reports more tokens than the remaining allowance.
   */
  quotaChargeRemaining?: number;
}

/** Resolves the provider+model for a workflow: explicit env binding → user llm_preference → default provider/model. */
export function resolveWorkflowRoute(
  llm: ResolvedLlmConfig,
  workflowId: string,
  preference: { provider: string | null; model: string | null } | null,
): { provider: LlmProviderConfig; model: string } | null {
  if (!llm.available) return null;
  const explicit = llm.explicitWorkflowBindings.includes(workflowId);
  let providerId: string | undefined;
  let model: string | undefined;
  if (!explicit && preference?.provider && preference.model) {
    const candidate = llm.providers.find(item => item.id === preference.provider);
    if (candidate && candidate.models.includes(preference.model)) { providerId = candidate.id; model = preference.model; }
  }
  if (!providerId) {
    const binding = llm.workflowBindings[workflowId];
    if (binding) { providerId = binding.provider; model = binding.model; }
    else if (llm.defaultProvider) {
      const provider = llm.providers.find(item => item.id === llm.defaultProvider);
      if (provider) { providerId = provider.id; model = provider.defaultModel; }
    }
  }
  const provider = llm.providers.find(item => item.id === providerId);
  if (!provider || !model || !provider.models.includes(model)) return null;
  return { provider, model };
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted; }

class CancelledError extends Error { constructor() { super('cancelled'); this.name = 'CancelledError'; } }

interface CallOutcome {
  content: string;
  finishReason?: string;
  usage?: { inputTokens: number; outputTokens: number; estimated: boolean };
}

/**
 * Runs one upstream call with usage reservation/settlement and chunk streaming.
 * On abort (cancel/disconnect) the reserved row is settled as `cancelled` with
 * partial-token estimates and a CancelledError is thrown so callers stop further calls.
 */
async function callProvider(ctx: WorkflowContext, callIndex: number, request: ProviderCallRequest, hooks: WorkflowExecutionHooks): Promise<CallOutcome> {
  const reservation = await reserveUsage(ctx.db, {
    userId: ctx.userId, workspaceId: ctx.workspaceId, workflowId: ctx.workflowId, providerId: ctx.provider.id,
    model: ctx.model, requestId: ctx.requestId, callIndex, idempotencyKey: ctx.idempotencyKey,
  });
  ctx.onUsageCall?.(callIndex);
  const started = Date.now();
  let partial = '';
  let emittedContent = false;
  // Cap charged tokens at the held quota reservation so concurrent/boundary requests cannot push recorded monthly usage past the limit.
  const chargeTokens = (inputTokens: number, outputTokens: number): { inputTokens: number; outputTokens: number; capped: boolean } => {
    if (ctx.quotaChargeRemaining === undefined) return { inputTokens, outputTokens, capped: false };
    const allowed = Math.max(0, Math.floor(ctx.quotaChargeRemaining));
    const chargedInput = Math.min(inputTokens, allowed);
    const chargedOutput = Math.min(outputTokens, allowed - chargedInput);
    ctx.quotaChargeRemaining = allowed - chargedInput - chargedOutput;
    return { inputTokens: chargedInput, outputTokens: chargedOutput, capped: chargedInput < inputTokens || chargedOutput < outputTokens };
  };
  try {
    const result = await streamProvider(ctx.provider, request, ctx.signal, text => {
      partial += text;
      emittedContent = true;
      hooks.onChunk({ type: 'content', text });
    }, ctx.llm.timeouts);
    const charged = chargeTokens(result.usage.inputTokens, result.usage.outputTokens);
    const estimated = result.usage.estimated || charged.capped;
    await settleUsage(ctx.db, reservation.id, {
      status: 'succeeded', inputTokens: charged.inputTokens, outputTokens: charged.outputTokens,
      latencyMs: Date.now() - started, estimated,
    });
    void emittedContent;
    return { content: result.content, finishReason: result.finishReason, usage: { inputTokens: charged.inputTokens, outputTokens: charged.outputTokens, estimated } };
  } catch (error) {
    if (ctx.signal.aborted || error instanceof CancelledError) {
      const partialInput = estimatePartialInput(request);
      const partialOutput = Math.max(1, Math.ceil([...partial].length / 4));
      const charged = chargeTokens(partialInput, partial ? partialOutput : 0);
      await settleUsage(ctx.db, reservation.id, {
        status: 'cancelled', inputTokens: charged.inputTokens, outputTokens: charged.outputTokens,
        latencyMs: Date.now() - started, errorCode: 'cancelled', estimated: true,
      }).catch(() => undefined);
      throw new CancelledError();
    }
    if (error instanceof LlmUpstreamError) {
      await settleUsage(ctx.db, reservation.id, {
        status: 'failed', inputTokens: 0, outputTokens: 0, latencyMs: Date.now() - started, errorCode: error.reason, estimated: false,
      }).catch(() => undefined);
      throw error;
    }
    await settleUsage(ctx.db, reservation.id, {
      status: 'failed', inputTokens: 0, outputTokens: 0, latencyMs: Date.now() - started, errorCode: 'unknown', estimated: false,
    }).catch(() => undefined);
    throw new LlmUpstreamError('network');
  }
}

function estimatePartialInput(request: ProviderCallRequest): number {
  return Math.max(1, Math.ceil([...`${request.systemPrompt}\n${request.userInput}`].length / 4));
}

export function upstreamErrorMessage(reason: LlmUpstreamError['reason']): string {
  switch (reason) {
    case 'auth': return '模型服务鉴权失败，请联系管理员检查服务端模型配置。';
    case 'rate_limit': return '模型服务当前请求过多，请稍后重试。';
    case 'quota': return '模型服务额度不足，请联系管理员。';
    case 'model': return '模型服务不接受当前模型配置，请联系管理员。';
    case 'context': return '请求内容超过模型上下文长度限制。';
    case 'max_tokens': return '模型服务拒绝了当前输出长度设置。';
    case 'bad_request': return '模型服务拒绝了本次请求。';
    case 'server': return '模型服务暂时无法处理请求，请稍后重试。';
    case 'network': return '无法连接模型服务，请稍后重试。';
    case 'timeout': return '模型服务响应超时，已停止本次生成，请稍后重试。';
    case 'parse': return '模型服务返回了无法解析的响应。';
    default: return '模型服务响应格式异常。';
  }
}

const LEVEL_LABEL: Record<string, string> = { new: '零基础或刚开始', basic: '有基础了解', intermediate: '中级水平', advanced: '高级水平' };
const PACE_LABEL: Record<string, string> = { relaxed: '轻松节奏', balanced: '均衡节奏', intensive: '强化冲刺' };
const WEEKDAYS: Record<number, string> = { 0: '日', 1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六' };

/** Builds the plan-generation system/user prompts from typed domain input (mirrors desktop PlanBuilder fields). */
export function buildPlanGenerationRequest(input: PlanGenerationInput, now: Date): { systemPrompt: string; userInput: string; temperature: number; maxTokens: number } {
  const today = now.toISOString().slice(0, 10);
  const activeDayText = input.activeWeekdays?.length
    ? input.activeWeekdays.map(day => `周${WEEKDAYS[day] ?? day}`).join('、')
    : '未指定';
  const deadlineMode = input.deadlineMode ?? 'flexible';
  const baseUserInput = [
    `学习目标：${(input.subject || input.rootTitle || '').trim()}`,
    `期望效果：${(input.expectation || '').trim() || '未指定'}`,
    `当前基础：${LEVEL_LABEL[input.startingLevel ?? ''] ?? (input.startingLevel || '未指定')}`,
    `计划节奏：${PACE_LABEL[input.pace ?? ''] ?? (input.pace || '未指定')}`,
    `开始日期：${input.startDate || today}`,
    `目标日期：${input.targetDate || '可弹性建议'}（${deadlineMode === 'hard' ? '硬截止' : '弹性截止'}）`,
    `每周可投入：${input.weeklyBudgetMinutes ?? '待确认'}分钟`,
    `学习日：${activeDayText}`,
    `单次学习：约${input.preferredSessionMinutes ?? 60}分钟`,
    `偏好时段：${input.preferredTimeOfDay || 'flexible'}`,
    `复习密度：${input.reviewCadence || 'standard'}`,
    `自动调整：${input.autoAdjustPolicy || 'ask'}`,
    `其他约束：${(input.constraintNotes || '').trim() || '无'}`,
    `当前日期：${today}`,
    `请优先输出用于创建结构化项目笔记的多层项目树与里程碑；只有用户明确需要独立、周期性提醒且无需创建项目笔记的事项，才输出带 recurrence 的执行任务。项目层级不设上限，但一天范围的项目必须是叶子项目，只输出简洁标题和单一、可观察的验收结果；不要生成日内动作清单，不要把日内动作写入 outcome 或 tasks。确实具有独立验收产出、值得单独建立项目笔记的同日叶子项目可以并列。`,
  ].join('\n');
  const extras: string[] = [];
  if (input.reply) extras.push(input.reply);
  if (input.messages?.length) {
    extras.push(`【对话历史】\n${input.messages.map(message => `${message.role === 'user' ? '用户' : '助手'}：${message.content}`).join('\n')}`);
  }
  if (input.existingDraft && input.existingDraft.trim() && input.existingDraft.trim() !== 'none') {
    extras.push(`这是对已有计划的草稿再生成。请参考当前草稿并尽量复用未改变项目的 key；生成结果只导入编辑器，不得视为已经写入：${input.existingDraft.trim()}`);
  } else {
    extras.push('生成结果只导入编辑器，不得视为已经创建计划。');
  }
  const capacity = input.personalCapacity && input.personalCapacity.trim() ? `\n个人容量预览：${input.personalCapacity.trim()}` : '';
  const extra = input.extraContext && input.extraContext.trim() ? `\n${input.extraContext.trim()}` : '';
  const userInput = `${extras.join('\n')}\n${baseUserInput}\n本计划每日学习投入 ${input.dailyStudyMinutes ?? 60} 分钟，每个叶子项目默认使用此时长；专注单次 ${input.preferredSessionMinutes ?? 60} 分钟不是每日投入。个人共享周预算 ${input.weeklyBudgetMinutes ?? '待确认'} 分钟，不是本计划独占。排期必须检查其他计划的既有占用，不能自动挤走其他计划。\n${PLAN_CORE_SCOPE_RULES}${capacity}${extra}`;
  return { systemPrompt: PLAN_GENERATION_PROMPT, userInput, temperature: 0.5, maxTokens: PLAN_GENERATION_BASE_TOKENS };
}

const PLAN_COMPACT_JSON = '\n\n【计划输出长度约束】只输出一个紧凑、完整的 JSON 对象。省略无用的空字段、null、重复元信息和排版缩进，不写教材正文或长篇解释。保留用户完整学习目标、硬约束、先修与必修要求、真实来源编号，以及核心和扩展范围；不得通过删除必要内容或放宽约束来压缩计划。信息不足时仍按原 question 协议提出必要追问。';
const PLAN_OUTPUT_RECOVERY = '\n\n【完整重生成，仅一次截断恢复】上一次输出达到长度上限；不要续写任何残片，不要重复已输出的前缀。请从头返回一个可独立解析的完整 JSON 对象，进一步缩短字段表述并省略非必要空字段，但必须保留原目标、全部明确约束、真实先修和必修范围。不得默默缩小学习目标，也不要为了恢复而跳过必要澄清。';

/**
 * Executes plan-generation server-side: one client request → up to 3 upstream
 * calls (base, one truncation-recovery retry, one compatibility output-budget
 * fallback), each recorded as its own llm_usage row under the same requestId.
 */
export async function executePlanGeneration(ctx: WorkflowContext, input: PlanGenerationInput, hooks: WorkflowExecutionHooks, now = new Date()): Promise<{ result: unknown; usage: WorkflowUsageSummary }> {
  const base = buildPlanGenerationRequest(input, now);
  let maxTokens = base.maxTokens;
  let compact = false;
  let ceiling: number | undefined;
  let calls = 0;
  let truncationRecovered = false;
  let compatibilityUsed = false;
  let lastAcceptedTokens: number | undefined;
  let totalInput = 0, totalOutput = 0, anyEstimated = false;
  const exhausted = (): never => { throw new ApiError(502, 'llm_upstream_error', '模型输出被截断，已停止自动重试。当前草图与输入已保留；可检查模型输出配置或修改后手动重试。', true); };

  while (calls < PLAN_MAX_CALLS) {
    if (isAborted(ctx.signal)) throw new CancelledError();
    const recovering = calls > 0 || compact;
    const userInput = base.userInput + PLAN_COMPACT_JSON + (compact ? PLAN_OUTPUT_RECOVERY : '');
    const request: ProviderCallRequest = {
      systemPrompt: base.systemPrompt,
      userInput,
      temperature: recovering ? Math.min(0.3, Math.max(0, base.temperature - 0.2)) : base.temperature,
      maxTokens,
      model: ctx.model,
    };
    calls += 1;
    let outcome: CallOutcome;
    try {
      outcome = await callProvider(ctx, calls - 1, request, hooks);
    } catch (error) {
      if (error instanceof CancelledError) throw error;
      if (error instanceof LlmUpstreamError) {
        if (!compatibilityUsed && calls < PLAN_MAX_CALLS && ['max_tokens', 'context'].includes(error.reason)) {
          const fallback = Math.min(lastAcceptedTokens ?? PLAN_COMPATIBILITY_TOKENS, maxTokens);
          if (fallback < maxTokens) {
            compatibilityUsed = true;
            maxTokens = fallback;
            ceiling = Math.min(ceiling ?? fallback, fallback);
            const message = '模型服务不接受较高输出预算，正在使用兼容额度重新请求；本轮仅回退一次。';
            hooks.onProgress?.(message);
            hooks.onChunk({ type: 'activity', text: message, activity: { phase: 'reasoning' } });
            continue;
          }
        }
        throw new ApiError(502, 'llm_upstream_error', upstreamErrorMessage(error.reason), ['rate_limit', 'server', 'network', 'timeout'].includes(error.reason));
      }
      throw error;
    }
    if (outcome.usage) {
      totalInput += outcome.usage.inputTokens; totalOutput += outcome.usage.outputTokens;
      if (outcome.usage.estimated) anyEstimated = true;
    }
    lastAcceptedTokens = maxTokens;
    if (isPlanGenerationTruncated({ diagnostics: { finishReason: outcome.finishReason } })) {
      const nextMax = Math.min(ceiling ?? 32768, Math.max(maxTokens, PLAN_GENERATION_RETRY_TOKENS));
      if (truncationRecovered || calls >= PLAN_MAX_CALLS || (nextMax === maxTokens && compact)) exhausted();
      truncationRecovered = true;
      maxTokens = nextMax;
      compact = true;
      const message = '模型输出达到长度上限，正在按恢复预算紧凑重生成完整计划；本轮仅恢复一次。';
      hooks.onProgress?.(message);
      hooks.onChunk({ type: 'activity', text: message, activity: { phase: 'reasoning' } });
      continue;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = readPlanGenerationResponse({ content: outcome.content, diagnostics: { finishReason: outcome.finishReason } });
    } catch (error) {
      throw new ApiError(502, 'llm_upstream_error', error instanceof Error ? error.message : '模型返回的计划格式无效。', false);
    }
    hooks.onChunk({ type: 'response', text: JSON.stringify(parsed), result: parsed });
    return { result: parsed, usage: { inputTokens: totalInput, outputTokens: totalOutput, estimated: anyEstimated, calls } };
  }
  return exhausted();
}

/** Builds the study-task prompt from the saved workspace note (server-authoritative content). */export function buildStudyTaskRequest(note: { title: string; content: string; parentId: string | null }, ancestorTitles: string[]): { systemPrompt: string; userInput: string; temperature: number; maxTokens: number } {
  const content = (note.content || '').slice(0, 2000);
  const userInput = `【笔记信息】\n笔记标题：${note.title}\n所属层级：${note.parentId ? '子项目' : '根项目'}\n祖先链：${ancestorTitles.join(' → ') || '无'}\n笔记正文（可能为空）：\n${content}`;
  return { systemPrompt: STUDY_TASK_PROMPT, userInput, temperature: 0.4, maxTokens: 4096 };
}

/** Extracts a task list from the model's JSON response (same tolerance as desktop NoteEditor). */
export function parseStudyTasks(content: string): string[] {
  const extract = (obj: any): string[] => Array.isArray(obj?.tasks) ? obj.tasks.map((task: unknown) => String(task).trim()).filter(Boolean) : [];
  const raw = (content || '').trim();
  if (!raw) return [];
  const match = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const jsonText = (match?.[1] || raw).trim();
  try { return extract(JSON.parse(jsonText)); }
  catch {
    const start = jsonText.indexOf('{');
    const end = jsonText.lastIndexOf('}');
    if (start === -1 || end <= start) return [];
    let slice = jsonText.slice(start, end + 1);
    let open = 0;
    for (const ch of slice) { if (ch === '{' || ch === '[') open++; else if (ch === '}' || ch === ']') open--; }
    while (open > 0) { slice += (open === 1 ? '}' : ']'); open--; }
    try { return extract(JSON.parse(slice)); } catch { return []; }
  }
}

/** Executes study-task-generation: one upstream call, returns parsed tasks + raw content. */
export async function executeStudyTaskGeneration(ctx: WorkflowContext, note: { title: string; content: string; parentId: string | null }, ancestorTitles: string[], hooks: WorkflowExecutionHooks): Promise<{ result: { tasks: string[]; raw: string }; usage: WorkflowUsageSummary }> {
  if (isAborted(ctx.signal)) throw new CancelledError();
  const request = buildStudyTaskRequest(note, ancestorTitles);
  let outcome: CallOutcome;
  try {
    outcome = await callProvider(ctx, 0, { ...request, model: ctx.model }, hooks);
  } catch (error) {
    if (error instanceof CancelledError) throw error;
    if (error instanceof LlmUpstreamError) {
      throw new ApiError(502, 'llm_upstream_error', upstreamErrorMessage(error.reason), ['rate_limit', 'server', 'network', 'timeout'].includes(error.reason));
    }
    throw error;
  }
  const tasks = parseStudyTasks(outcome.content);
  const result = { tasks, raw: outcome.content };
  hooks.onChunk({ type: 'response', text: JSON.stringify(tasks), result });
  return {
    result,
    usage: {
      inputTokens: outcome.usage?.inputTokens ?? 0, outputTokens: outcome.usage?.outputTokens ?? 0,
      estimated: Boolean(outcome.usage?.estimated), calls: 1,
    },
  };
}

/** Loads a live note in the caller's workspace and its ancestor title chain (root → parent). */
export async function loadNoteForStudyTasks(db: Database, workspaceId: string, noteId: string): Promise<{ note: { title: string; content: string; parentId: string | null }; ancestorTitles: string[] }> {
  const result = await db.query<{ id: string; title: string; content: string; parent_id: string | null; deleted_at: Date | null }>(
    'SELECT id, title, content, parent_id, deleted_at FROM notes WHERE workspace_id=$1 AND id=$2', [workspaceId, noteId]);
  const row = result.rows[0];
  if (!row || row.deleted_at !== null) throw new ApiError(404, 'not_found', '笔记不存在。');
  const ancestorTitles: string[] = [];
  let cursor = row.parent_id;
  const seen = new Set<string>([row.id]);
  while (cursor && !seen.has(cursor) && ancestorTitles.length < 30) {
    seen.add(cursor);
    const parent = await db.query<{ title: string; parent_id: string | null }>('SELECT title, parent_id FROM notes WHERE workspace_id=$1 AND id=$2 AND deleted_at IS NULL', [workspaceId, cursor]);
    if (!parent.rows[0]) break;
    ancestorTitles.unshift(parent.rows[0].title);
    cursor = parent.rows[0].parent_id;
  }
  return { note: { title: row.title, content: row.content, parentId: row.parent_id }, ancestorTitles };
}

export { CancelledError };
/** Input assembled for a validated workflow body; study-task input keeps optional hints but server note wins. */
export type { PlanGenerationInput, StudyTaskGenerationInput };
