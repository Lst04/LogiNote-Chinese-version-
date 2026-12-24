import { randomUUID } from 'node:crypto';
import type { Database, Sql } from '../db.js';
import { ApiError } from '../errors.js';
import type { ApiConfig } from '../config.js';
import { LlmUpstreamError, streamProvider, type ProviderCallRequest } from '../llm/providers/stream.js';
import { reserveMonthlyQuota, releaseMonthlyQuota, reserveUsage, settleUsage, QUOTA_RESERVATION_TTL_MS } from '../ai/usage.js';
import { readArtifactPayload, storeArtifact } from '../documents/artifacts.js';
import type { LocalBlobStore } from '../storage/blobStore.js';
import type { SafeLogger } from '../log.js';
import type { JobService, JobData } from '../jobs/jobService.js';
import { resolveWorkflowRoute } from '../workflows/executor.js';
import { TEXTBOOK_BLUEPRINT_PROMPT, TEXTBOOK_CHAPTER_PROMPT, TEXTBOOK_QUALITY_PROMPT } from '../shared/workflows/textbookPrompts.js';
import {
  TEXTBOOK_ARTIFACT_KIND, TEXTBOOK_CHAPTER_KIND, TEXTBOOK_PLAN_KIND, TEXTBOOK_ARTIFACT_SCHEMA_VERSION,
  textbookBlueprintInputSchema, textbookChapterInputSchema, textbookQualityInputSchema,
} from '../shared/workflows/textbookSchemas.js';
import { buildTextbookSources, type TextbookSourcePacket } from './sourceSelection.js';
import { getNoteForTextbook, writeTextbookBackReference } from './noteWriteBack.js';
import { patchArtifactPayloadFlags } from './artifactFlags.js';
import { createHashHex } from './hash.js';

export const TEXTBOOK_JOB_KIND = 'textbook.generate';
export const PROGRESSIVE_JOB_KIND = 'progressive.generate';
export const TEXTBOOK_JOB_RETRY_LIMIT = 1;
export const TEXTBOOK_MAX_CHAPTERS = 6;
export const TEXTBOOK_SECTIONS = ['explanation', 'boundaries', 'workedExample', 'practice', 'answer', 'selfCheck', 'summary'] as const;

export type TextbookPipelineErrorCode = 'cancelled' | 'quota_exceeded' | 'invalid_input' | 'model_not_configured' | 'upstream';

export interface TextbookChapterBody { id: string; title: string; sections: Record<string, string> }
export interface TextbookPlan { title: string; objectives: Array<{ id: string; text: string }>; chapters: Array<{ id: string; title: string; sourceIds: string[] }> }

export interface TextbookPipelineDeps {
  db: Database;
  blobStore: LocalBlobStore;
  jobs: JobService;
  config: ApiConfig;
  log?: SafeLogger;
  cancelPollMs?: number;
}

export class TextbookPipelineError extends Error {
  constructor(message: string, public readonly safeMessage = '教材生成失败，请稍后重试。', public readonly code: TextbookPipelineErrorCode = 'upstream') {
    super(message); this.name = 'TextbookPipelineError';
  }
}

export function isPipelineCancellation(error: unknown): boolean {
  return error instanceof TextbookPipelineError && error.code === 'cancelled';
}

/** Text of all sections joined for quality review (bounded). */
export function chapterPlainText(chapter: TextbookChapterBody): string {
  return TEXTBOOK_SECTIONS.map(section => chapter.sections[section] ?? '').filter(Boolean).join('\n\n').slice(0, 12_000);
}

/** Strips model-added metadata from chapter output (only known sections survive). */
export function normalizeChapter(value: unknown, id: string, title: string): TextbookChapterBody | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const sectionsSource = record.sections && typeof record.sections === 'object' ? record.sections as Record<string, unknown> : record;
  const sections: Record<string, string> = {};
  for (const section of TEXTBOOK_SECTIONS) {
    const text = sectionsSource[section];
    if (typeof text === 'string' && text.trim()) sections[section] = text.trim().slice(0, 12_000);
  }
  if (!sections.explanation && !sections.practice && !sections.workedExample) return null;
  sections.explanation ??= sections.workedExample ?? sections.practice!;
  sections.summary ??= sections.explanation;
  if (sections.answer && !sections.practice) delete sections.answer;
  return { id, title, sections };
}

/** Normalizes the blueprint: stable ids, bounded chapters/objectives, source ids restricted to provided sources. */
export function normalizePlan(value: unknown, sources: TextbookSourcePacket[], fallbackTitle: string): TextbookPlan | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const title = typeof record.title === 'string' && record.title.trim() ? record.title.trim().slice(0, 500) : fallbackTitle;
  const allowed = new Set(sources.map(source => source.sourceId));
  const objectives = (Array.isArray(record.objectives) ? record.objectives : []).flatMap((item, index) => {
    if (typeof item === 'string') return [{ id: `O${index + 1}`, text: item.trim().slice(0, 1000) }];
    if (!item || typeof item !== 'object') return [];
    const text = typeof (item as Record<string, unknown>).text === 'string' ? String((item as Record<string, unknown>).text).trim() : '';
    if (!text) return [];
    return [{ id: `O${index + 1}`, text: text.slice(0, 1000) }];
  }).slice(0, 8);
  let chapters = (Array.isArray(record.chapters) ? record.chapters : []).flatMap((item, index) => {
    if (!item || typeof item !== 'object') return [];
    const chapter = item as Record<string, unknown>;
    const chapterTitle = typeof chapter.title === 'string' && chapter.title.trim() ? chapter.title.trim().slice(0, 500) : '';
    if (!chapterTitle) return [];
    const sourceIds = Array.isArray(chapter.sourceIds) ? chapter.sourceIds.filter((id): id is string => typeof id === 'string' && allowed.has(id)) : [];
    return [{ id: `C${index + 1}`, title: chapterTitle, sourceIds }];
  }).slice(0, TEXTBOOK_MAX_CHAPTERS);
  if (chapters.length === 0) return null;
  if (chapters.every(chapter => chapter.sourceIds.length === 0)) {
    chapters = chapters.map(chapter => ({ ...chapter, sourceIds: [...allowed] }));
  }
  return { title, objectives: objectives.length ? objectives : [{ id: 'O1', text: title }], chapters };
}

function buildSourceBlock(sources: TextbookSourcePacket[], ids?: string[]): string {
  const selected = ids && ids.length ? sources.filter(source => ids.includes(source.sourceId)) : sources;
  const list = selected.length ? selected : sources;
  return list.map(source => `[${source.sourceId}]《${source.title}》\n${source.text}`).join('\n\n');
}

/** Short typed source packet for workflow input schemas. */
export function typedSources(sources: TextbookSourcePacket[]) {
  return sources.slice(0, 16).map(source => ({
    sourceId: source.sourceId, title: source.title, text: source.text.slice(0, 6000),
    ...(source.locator ? { locator: source.locator } : {}),
  }));
}

/** Validates a typed workflow input with its Zod schema; invalid input is a terminal typed failure. */
export function validateWorkflowInput<T>(schema: { safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ path: Array<string | number>; message: string }> } } }, input: unknown, label: string): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const detail = issue ? `${issue.path.join('.') || 'input'}: ${issue.message}`.slice(0, 200) : 'schema';
  throw new TextbookPipelineError(`typed input invalid (${label}): ${detail}`, '生成输入无效，请检查项目笔记与来源资料后重试。', 'invalid_input');
}

/** Loads the user's whitelisted default model preference (user_settings llm_preference). */
export async function loadLlmPreference(db: Sql, userId: string, workspaceId: string): Promise<{ provider: string | null; model: string | null } | null> {
  try {
    const result = await db.query<{ value: Record<string, unknown> }>(
      'SELECT value FROM user_settings WHERE user_id=$1 AND workspace_id=$2 AND kind=$3', [userId, workspaceId, 'llm_preference']);
    const value = result.rows[0]?.value;
    if (!value || typeof value !== 'object') return null;
    const provider = typeof value.provider === 'string' ? value.provider : null;
    const model = typeof value.model === 'string' ? value.model : null;
    return provider || model ? { provider, model } : null;
  } catch { return null; }
}

export interface CallContext {
  deps: TextbookPipelineDeps;
  jobId: string;
  userId: string;
  workspaceId: string;
  requestId: string;
  preference: { provider: string | null; model: string | null } | null;
  cancelSafeMessage: string;
  signal: AbortSignal;
  /** Monotonic call counter per job requestId (llm_usage unique (user, request_id, call_index)). */
  nextCallIndex: () => number;
  isCancelled(): Promise<boolean>;
}

export interface WorkflowCallRequest {
  workflowId: string;
  systemPrompt: string;
  userInput: string;
  temperature: number;
  maxTokens: number;
}

function quotaSafeMessage(): string { return '本月模型用量配额已用尽，请稍后（下月）重试。'; }

/**
 * One workflow model call: resolves the route per workflow id (explicit binding → user
 * llm_preference → default provider/model), enforces the monthly token quota under the
 * per-user advisory lock (per-call held reservation, released after settlement), records
 * llm_usage under the actual workflow id and the job requestId.
 */
export async function callModel(ctx: CallContext, call: WorkflowCallRequest, onProgress: (message: string) => void): Promise<{ text: string; finishReason?: string }> {
  const { deps } = ctx;
  const route = resolveWorkflowRoute(deps.config.llm, call.workflowId, ctx.preference);
  if (!route) throw new TextbookPipelineError('model not configured', '模型服务尚未配置可用的供应商或模型。', 'model_not_configured');
  if (await ctx.isCancelled()) throw new TextbookPipelineError('cancelled', ctx.cancelSafeMessage, 'cancelled');
  const quota = deps.config.llm.quota;
  const quotaUnlimited = quota.monthlyTokenQuota === 0;
  const reservationRequestId = randomUUID();
  let quotaChargeRemaining: number | undefined;
  let quotaReserved = false;
  if (!quotaUnlimited) {
    const estimate = Math.max(1, Math.ceil((call.systemPrompt.length + call.userInput.length) / 4) + Math.max(1, call.maxTokens));
    try {
      const outcome = await reserveMonthlyQuota(deps.db, {
        userId: ctx.userId, requestId: reservationRequestId, quota, now: new Date(), estimatedTokens: estimate,
        reservationTtlMs: QUOTA_RESERVATION_TTL_MS,
      });
      quotaChargeRemaining = outcome.reservedTokens;
      quotaReserved = outcome.reservedTokens > 0;
    } catch (error) {
      if (error instanceof ApiError && error.code === 'quota_exceeded') {
        throw new TextbookPipelineError('monthly quota exceeded', quotaSafeMessage(), 'quota_exceeded');
      }
      throw error;
    }
  }
  const reservation = await reserveUsage(deps.db, {
    userId: ctx.userId, workspaceId: ctx.workspaceId, workflowId: call.workflowId, providerId: route.provider.id,
    model: route.model, requestId: ctx.requestId, callIndex: ctx.nextCallIndex(),
  });
  const started = Date.now();
  let content = '';
  const charge = (inputTokens: number, outputTokens: number): { input: number; output: number; capped: boolean } => {
    if (quotaChargeRemaining === undefined) return { input: inputTokens, output: outputTokens, capped: false };
    const allowed = Math.max(0, Math.floor(quotaChargeRemaining));
    const input = Math.min(inputTokens, allowed);
    const output = Math.min(outputTokens, allowed - input);
    quotaChargeRemaining = allowed - input - output;
    return { input, output, capped: input < inputTokens || output < outputTokens };
  };
  try {
    const request: Omit<ProviderCallRequest, 'model'> = {
      systemPrompt: call.systemPrompt, userInput: call.userInput, temperature: call.temperature, maxTokens: call.maxTokens,
    };
    const result = await streamProvider(route.provider, { ...request, model: route.model }, ctx.signal, text => { content += text; onProgress('正在生成'); }, deps.config.llm.timeouts);
    const charged = charge(result.usage.inputTokens, result.usage.outputTokens);
    await settleUsage(deps.db, reservation.id, {
      status: 'succeeded', inputTokens: charged.input, outputTokens: charged.output,
      latencyMs: Date.now() - started, estimated: result.usage.estimated || charged.capped,
    });
    return { text: result.content || content, finishReason: result.finishReason };
  } catch (error) {
    const cancelled = ctx.signal.aborted || await ctx.isCancelled().catch(() => false);
    await settleUsage(deps.db, reservation.id, {
      status: cancelled ? 'cancelled' : 'failed', inputTokens: 0, outputTokens: 0, latencyMs: Date.now() - started,
      errorCode: cancelled ? 'cancelled' : (error instanceof LlmUpstreamError ? error.reason : 'unknown'), estimated: cancelled,
    }).catch(() => undefined);
    if (cancelled) throw new TextbookPipelineError('cancelled', ctx.cancelSafeMessage, 'cancelled');
    throw error instanceof LlmUpstreamError ? new TextbookPipelineError(error.reason, upstreamText(error.reason), 'upstream') : error;
  } finally {
    if (quotaReserved) await releaseMonthlyQuota(deps.db, ctx.userId, reservationRequestId).catch(() => undefined);
  }
}

function upstreamText(reason: LlmUpstreamError['reason']): string {
  switch (reason) {
    case 'timeout': return '模型服务响应超时，请稍后重试。';
    case 'rate_limit': return '模型服务当前请求过多，请稍后重试。';
    case 'network': return '无法连接模型服务，请稍后重试。';
    case 'server': return '模型服务暂时无法处理请求，请稍后重试。';
    default: return '模型服务拒绝了本次教材生成请求。';
  }
}

/** Extracts the first balanced JSON object from arbitrary text (string/escape aware). */
function extractFirstJsonObject(raw: string): string | null {
  const start = raw.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < raw.length; index += 1) {
    const ch = raw[index];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return raw.slice(start, index + 1);
    }
  }
  return null;
}

/** Parses the first JSON object from model output (direct JSON, fenced JSON with embedded ```mermaid
 * code fences inside strings, or prose-wrapped JSON). */
export function parseJsonObject(text: string): unknown {
  const raw = String(text || '').trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { /* fall through */ }
  // Whole-output code fence: strip the leading ```json/``` line and the trailing ``` fence.
  if (raw.startsWith('```') || raw.startsWith('~~~')) {
    const firstNewline = raw.indexOf('\n');
    if (firstNewline !== -1) {
      let body = raw.slice(firstNewline + 1);
      // Strip only a closing fence that occupies its own final line: embedded ```mermaid fences inside JSON
      // strings must never be mistaken for the outer wrapper's end.
      const outerClose = /(?:\r?\n)?(`{3,}|~{3,})[ \t]*$/u.exec(body);
      if (outerClose) body = body.slice(0, outerClose.index).trimEnd();
      try { return JSON.parse(body); } catch { /* fall through */ }
      const extractedInner = extractFirstJsonObject(body);
      if (extractedInner) { try { return JSON.parse(extractedInner); } catch { /* fall through */ } }
    }
  }
  // First balanced object from the raw output (handles prose and embedded fences inside JSON strings).
  const candidate = extractFirstJsonObject(raw);
  if (candidate) { try { return JSON.parse(candidate); } catch { /* fall through */ } }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
}

/** Extracts chapter text from JSON output (sections object or raw markdown object). */
function parseChapterOutput(text: string): unknown {
  const parsed = parseJsonObject(text);
  if (parsed) return parsed;
  const body = String(text || '').trim();
  return body ? { sections: { explanation: body, summary: '（本节由模型输出）' } } : null;
}

export interface TextbookJobPayload {
  projectNoteId: string;
  sourceDocumentIds: string[];
  goal?: string;
  chapterCount?: number;
}

const NON_RETRYABLE_CODES: ReadonlySet<TextbookPipelineErrorCode> = new Set(['quota_exceeded', 'invalid_input', 'model_not_configured']);

/** Shared worker setup: cancellation polling + call context (route preference per user, quota per call). */
export async function createPipelineContext(deps: TextbookPipelineDeps, job: { id: string; data: JobData }, cancelSafeMessage: string) {
  const { db, jobs } = deps;
  const data = job.data ?? ({} as JobData);
  const workspaceId = typeof data.workspaceId === 'string' ? data.workspaceId : '';
  const userId = typeof data.userId === 'string' ? data.userId : '';
  const projectNoteId = typeof data.projectNoteId === 'string' ? data.projectNoteId : '';
  const jobId = job.id;
  const requestId = typeof data.requestId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data.requestId) ? data.requestId : jobId;
  const pollMs = Math.max(10, deps.cancelPollMs ?? 250);
  let cancelled = false;
  const controller = new AbortController();
  const cancelTimer = setInterval(() => {
    void jobs.isCancelRequested(jobId).then(value => {
      if (!value) return;
      cancelled = true;
      if (!controller.signal.aborted) controller.abort(new Error('cancelled'));
    }).catch(() => undefined);
  }, pollMs);
  cancelTimer.unref?.();
  const isCancelled = async (): Promise<boolean> => cancelled || await jobs.isCancelRequested(jobId).catch(() => false);
  const previousCalls = await db.query<{ max_index: number | null }>(
    'SELECT max(call_index) AS max_index FROM llm_usage WHERE user_id=$1 AND request_id=$2', [userId, requestId]);
  let callCounter = Number(previousCalls.rows[0]?.max_index ?? -1) + 1;
  const preference = await loadLlmPreference(db, userId, workspaceId);
  const ctx: CallContext = {
    deps, jobId, userId, workspaceId, requestId, preference, cancelSafeMessage,
    signal: controller.signal, isCancelled,
    nextCallIndex: () => { const index = callCounter; callCounter += 1; return index; },
  };
  return { data, workspaceId, userId, projectNoteId, jobId, requestId, ctx, controller, isCancelled, clearTimers: () => clearInterval(cancelTimer), wasCancelled: () => cancelled };
}

/** Classifies a pipeline failure: cancelled / non-retryable (terminal) / retryable. */
export async function handlePipelineFailure(
  deps: TextbookPipelineDeps, kind: string, jobId: string, job: { retryCount: number }, error: unknown,
  state: { wasCancelled: () => boolean; controller: AbortController }, options: { retryLimit: number; defaultSafe: string; logPrefix: string },
): Promise<'cancelled' | 'terminal' | 'retry' | 'throw'> {
  if (isPipelineCancellation(error) || state.wasCancelled() || state.controller.signal.aborted) {
    await deps.jobs.updateProgress(jobId, { error: null }).catch(() => undefined);
    await deps.jobs.cancelActiveJob(kind, jobId);
    deps.log?.({ event: `${options.logPrefix}_job_cancelled`, jobId } as Record<string, unknown>);
    return 'cancelled';
  }
  const safe = error instanceof TextbookPipelineError ? error.safeMessage : options.defaultSafe;
  const code = error instanceof TextbookPipelineError ? error.code : undefined;
  if (code && NON_RETRYABLE_CODES.has(code)) {
    await deps.jobs.updateProgress(jobId, { error: safe, errorCode: code }).catch(() => undefined);
    await deps.jobs.failActiveJob(kind, jobId, { error: safe, errorCode: code });
    deps.log?.({ event: `${options.logPrefix}_job_failed`, jobId, attempt: job.retryCount + 1 } as Record<string, unknown>);
    return 'terminal';
  }
  if (job.retryCount >= options.retryLimit) {
    await deps.jobs.updateProgress(jobId, { error: safe }).catch(() => undefined);
    deps.log?.({ event: `${options.logPrefix}_job_failed`, jobId, attempt: job.retryCount + 1 } as Record<string, unknown>);
    throw new TextbookPipelineError(`${options.logPrefix} job failed`, safe);
  }
  deps.log?.({ event: `${options.logPrefix}_job_retry`, jobId, attempt: job.retryCount + 1 } as Record<string, unknown>);
  throw error instanceof TextbookPipelineError ? error : new TextbookPipelineError(`${options.logPrefix} job failed`, safe);
}

/**
 * Textbook generation pipeline: blueprint → chapters (one model call each, checkpointed
 * as artifacts) → quality review. Completed chapters are stored as `textbook_chapter`
 * artifacts keyed by (note, source version = hash of blueprint+chapter), so retries/restarts
 * skip them. A final `textbook` artifact holds the outline; the desktop-compatible
 * TextbookManifest reference is written back only when the note version is unchanged
 * (otherwise the artifact is marked writeBackPending for explicit merge).
 */
export async function runTextbookJob(deps: TextbookPipelineDeps, job: { id: string; data: JobData; retryCount: number }): Promise<void> {
  const { db, blobStore } = deps;
  const state = await createPipelineContext(deps, job, '已停止教材生成。');
  const { data, workspaceId, projectNoteId, jobId, ctx, isCancelled } = state;
  const progress = async (value: number, message?: string): Promise<void> => { await deps.jobs.updateProgress(jobId, { progress: value }).catch(() => undefined); void message; };
  try {
    const note = await getNoteForTextbook(db, workspaceId, projectNoteId);
    if (!note) throw new TextbookPipelineError('project note missing', '项目笔记不存在。', 'invalid_input');
    const sourceIds = Array.isArray(data.sourceDocumentIds) ? data.sourceDocumentIds.filter((id): id is string => typeof id === 'string') : [];
    const sources = await buildTextbookSources(db, blobStore, workspaceId, sourceIds);
    if (!deps.config.llm.available) throw new TextbookPipelineError('model not configured', '模型服务尚未配置。', 'model_not_configured');
    // Progress is updated at explicit checkpoints; the streaming callback only refreshes `updatedAt`
    // (never writes the stale job-start progress captured in `data`).
    const onProgress = (_message: string): void => { void deps.jobs.updateProgress(jobId, {}).catch(() => undefined); };

    await progress(5, '准备教材资料');
    const noteVersion = note.version;
    const blueprintHash = hashText(`${projectNoteId}:${note.title}:${sources.map(source => source.sourceId + source.text.slice(0, 200)).join('|')}`);
    await progress(10);
    if (await isCancelled()) throw new TextbookPipelineError('cancelled', '已停止教材生成。', 'cancelled');
    let plan: TextbookPlan | null = null;
    const savedPlanRow = (await db.query<{ id: string; payload: { chapters?: unknown } | null }>(
      `SELECT id, payload FROM generated_artifacts
        WHERE workspace_id=$1 AND kind=$2 AND note_id=$3 AND source_version=$4 AND document_id IS NULL LIMIT 1`,
      [workspaceId, TEXTBOOK_PLAN_KIND, projectNoteId, blueprintHash])).rows[0];
    if (savedPlanRow) {
      try {
        const payload = savedPlanRow.payload !== null && savedPlanRow.payload !== undefined
          ? savedPlanRow.payload
          : await readArtifactPayload(db, blobStore, savedPlanRow.id) as { chapters?: unknown } | null;
        plan = normalizePlan(payload, sources, note.title);
      } catch { plan = null; }
    }
    if (!plan) {
      if (await isCancelled()) throw new TextbookPipelineError('cancelled', '已停止教材生成。', 'cancelled');
      const blueprintInput = validateWorkflowInput(textbookBlueprintInputSchema, {
        projectTitle: note.title,
        goal: typeof data.goal === 'string' ? data.goal.slice(0, 4000) : note.title,
        sources: typedSources(sources),
        ...(typeof data.chapterCount === 'number' ? { chapterCount: Math.max(1, Math.min(6, Math.round(data.chapterCount))) } : {}),
      }, 'textbook-blueprint');
      const blueprintResult = await callModel(ctx, {
        workflowId: 'textbook-blueprint',
        systemPrompt: TEXTBOOK_BLUEPRINT_PROMPT,
        userInput: `项目：${note.title}\n学习目标：${String(blueprintInput.goal ?? note.title ?? '')}\n期望章节数：${Number(blueprintInput.chapterCount ?? 3)}\n\n来源原文：\n${buildSourceBlock(sources)}\n\n只输出 JSON：{"title":"教材标题","objectives":[{"text":"目标"}],"chapters":[{"title":"章节标题","sourceIds":["来源编号"]}]}`,
        temperature: 0.2, maxTokens: 5000,
      }, onProgress);
      plan = normalizePlan(parseJsonObject(blueprintResult.text), sources, note.title) ?? (() => { throw new TextbookPipelineError('blueprint invalid', '教材蓝图生成失败，请稍后重试。'); })();
      await storeArtifact(db, blobStore, {
        workspaceId, kind: TEXTBOOK_PLAN_KIND, schemaVersion: TEXTBOOK_ARTIFACT_SCHEMA_VERSION,
        noteId: projectNoteId, sourceVersion: blueprintHash,
        payload: { schemaVersion: TEXTBOOK_ARTIFACT_SCHEMA_VERSION, projectNoteId, title: plan.title, objectives: plan.objectives, chapters: plan.chapters },
      });
    }
    await progress(20, '蓝图完成');

    const completed: Array<{ id: string; title: string; artifactId: string }> = [];
    // Honor the requested chapterCount (clamped to the generated plan and the hard maximum).
    const chapterCount = Math.max(1, Math.min(
      TEXTBOOK_MAX_CHAPTERS, plan.chapters.length,
      typeof data.chapterCount === 'number' ? Math.round(data.chapterCount) : plan.chapters.length,
    ));
    for (let index = 0; index < chapterCount; index += 1) {
      if (await isCancelled()) throw new TextbookPipelineError('cancelled', '已停止教材生成。', 'cancelled');
      const chapter = plan.chapters[index];
      const chapterHash = hashText(`${blueprintHash}:${chapter.id}:${chapter.title}`);
      const existing = await db.query<{ id: string }>(
        `SELECT id FROM generated_artifacts WHERE workspace_id=$1 AND kind=$2 AND note_id=$3 AND source_version=$4 AND document_id IS NULL`,
        [workspaceId, TEXTBOOK_CHAPTER_KIND, projectNoteId, chapterHash]);
      if (existing.rows[0]) {
        completed.push({ id: chapter.id, title: chapter.title, artifactId: existing.rows[0].id });
        await progress(20 + Math.round(((index + 1) / chapterCount) * 55));
        continue;
      }
      await progress(20 + Math.round((index / chapterCount) * 55), `生成第 ${index + 1} 章`);
      const previous = completed.length ? await readChapterSummary(db, blobStore, completed[completed.length - 1].artifactId) : '';
      if (await isCancelled()) throw new TextbookPipelineError('cancelled', '已停止教材生成。', 'cancelled');
      const chapterInput = validateWorkflowInput(textbookChapterInputSchema, {
        projectTitle: note.title,
        blueprint: {
          title: plan.title,
          objectives: plan.objectives,
          chapters: plan.chapters.map(item => ({ id: item.id, title: item.title, sourceIds: item.sourceIds })),
        },
        chapterId: chapter.id,
        chapterIndex: index,
        sources: typedSources(sources.filter(source => chapter.sourceIds.includes(source.sourceId)).length ? sources.filter(source => chapter.sourceIds.includes(source.sourceId)) : sources),
        ...(previous ? { previousSummary: previous.slice(0, 2000) } : {}),
      }, 'textbook-chapter');
      const chapterResult = await callModel(ctx, {
        workflowId: 'textbook-chapter',
        systemPrompt: TEXTBOOK_CHAPTER_PROMPT,
        userInput: `项目：${note.title}\n教材：${plan.title}\n蓝图章节：${JSON.stringify(chapterInput.blueprint.chapters)}\n当前章节：${JSON.stringify(chapter)}\n${previous ? `上一章摘要：${previous}\n` : ''}来源原文：\n${buildSourceBlock(sources, chapter.sourceIds)}\n\n只输出 JSON：{"sections":{"explanation":"…","boundaries":"…","workedExample":"…","practice":"…","answer":"…","selfCheck":"…","summary":"…"}}`,
        temperature: 0.3, maxTokens: 7500,
      }, onProgress);
      const body = normalizeChapter(parseChapterOutput(chapterResult.text), chapter.id, chapter.title);
      if (!body) throw new TextbookPipelineError('chapter invalid', '章节内容生成失败，请稍后重试。');
      const stored = await storeArtifact(db, blobStore, {
        workspaceId, kind: TEXTBOOK_CHAPTER_KIND, schemaVersion: TEXTBOOK_ARTIFACT_SCHEMA_VERSION,
        noteId: projectNoteId, sourceVersion: chapterHash,
        payload: { schemaVersion: TEXTBOOK_ARTIFACT_SCHEMA_VERSION, projectNoteId, chapterIndex: index, chapter: body, sourceVersion: chapterHash },
      });
      completed.push({ id: chapter.id, title: chapter.title, artifactId: stored.artifactId });
    }
    await progress(80, '质量复核');
    let quality: { passed: boolean; issues: string[] } = { passed: true, issues: [] };
    if (await isCancelled()) throw new TextbookPipelineError('cancelled', '已停止教材生成。', 'cancelled');
    try {
      const bodies: Array<{ id: string; title: string; body: string }> = [];
      for (const entry of completed) {
        const artifact = await readChapterBody(db, blobStore, entry.artifactId);
        if (artifact) bodies.push({ id: entry.id, title: entry.title, body: chapterPlainText(artifact) });
      }
      const qualityInput = validateWorkflowInput(textbookQualityInputSchema, {
        projectTitle: note.title,
        blueprint: { title: plan.title, objectives: plan.objectives },
        chapters: bodies,
      }, 'textbook-quality');
      const qualityResult = await callModel(ctx, {
        workflowId: 'textbook-quality',
        systemPrompt: TEXTBOOK_QUALITY_PROMPT,
        userInput: `教材：${qualityInput.blueprint.title}\n目标：${JSON.stringify(qualityInput.blueprint.objectives)}\n章节正文：${JSON.stringify(qualityInput.chapters)}\n\n只输出 JSON：{"passed":true|false,"issues":["问题"]}`,
        temperature: 0.1, maxTokens: 3000,
      }, onProgress);
      const parsed = parseJsonObject(qualityResult.text) as { passed?: unknown; issues?: unknown } | null;
      if (parsed && typeof parsed.passed === 'boolean') {
        quality = { passed: parsed.passed, issues: Array.isArray(parsed.issues) ? parsed.issues.filter((issue): issue is string => typeof issue === 'string').slice(0, 10) : [] };
      }
    } catch (error) {
      if (isPipelineCancellation(error) || (error instanceof TextbookPipelineError && error.code === 'quota_exceeded')) throw error;
      // Review failure is not fatal for the delivered book; record it in the outline.
      quality = { passed: true, issues: ['质量复核暂不可用，已保留章节内容。'] };
    }
    await progress(92, '保存教材');
    const sourceRefs = sources.map(source => ({ sourceId: source.sourceId, title: source.title, ...(source.documentId ? { documentId: source.documentId } : {}), ...(source.version ? { version: source.version } : {}) }));
    const bookArtifact = await storeArtifact(db, blobStore, {
      workspaceId, kind: TEXTBOOK_ARTIFACT_KIND, schemaVersion: TEXTBOOK_ARTIFACT_SCHEMA_VERSION,
      noteId: projectNoteId, sourceVersion: blueprintHash,
      payload: {
        schemaVersion: TEXTBOOK_ARTIFACT_SCHEMA_VERSION, projectNoteId, generationJobId: jobId, title: plan.title, objectives: plan.objectives,
        chapters: plan.chapters.map(chapter => ({ ...chapter, artifactId: completed.find(item => item.id === chapter.id)?.artifactId ?? null })),
        sources: sourceRefs, status: 'published', quality,
        writeBackPending: false, hasPendingReference: false,
      },
    });
    const writeBack = await writeTextbookBackReference(db, workspaceId, projectNoteId, noteVersion, {
      jobId, artifactId: bookArtifact.artifactId, sourceVersion: blueprintHash, title: plan.title,
      chapters: completed.map(item => ({ id: item.id, title: item.title })),
      sources: sources.map(source => ({ sourceId: source.sourceId, title: source.title, documentId: source.documentId, version: source.version })),
    });
    if (writeBack.writeBackPending) {
      await patchArtifactPayloadFlags(db, blobStore, bookArtifact.artifactId, { writeBackPending: true, hasPendingReference: true });
    }
    await deps.jobs.updateProgress(jobId, {
      progress: 100, resultRef: `artifact:${bookArtifact.artifactId}`,
      ...(writeBack.writeBackPending ? { writeBackPending: true } : {}),
    }).catch(() => undefined);
    deps.log?.({ event: 'textbook_job_completed', jobId, noteId: projectNoteId, chapters: completed.length, writtenBack: writeBack.writtenBack, artifactReady: writeBack.artifactReady });
  } catch (error) {
    const outcome = await handlePipelineFailure(deps, TEXTBOOK_JOB_KIND, jobId, job, error, state, {
      retryLimit: TEXTBOOK_JOB_RETRY_LIMIT, defaultSafe: '教材生成失败，请稍后重试。', logPrefix: 'textbook',
    });
    void outcome;
  } finally {
    state.clearTimers();
  }
}

function hashText(text: string): string { return createHashHex(text); }

async function readChapterSummary(db: Database, blobStore: LocalBlobStore, artifactId: string): Promise<string> {
  const body = await readChapterBody(db, blobStore, artifactId);
  return body?.sections.summary ?? '';
}

async function readChapterBody(db: Database, blobStore: LocalBlobStore, artifactId: string): Promise<TextbookChapterBody | null> {
  const result = await db.query<{ payload: { chapter?: TextbookChapterBody } | null; blob_sha256: string | null }>(
    'SELECT payload, blob_sha256 FROM generated_artifacts WHERE id=$1', [artifactId]);
  const row = result.rows[0];
  if (!row) return null;
  if (row.payload?.chapter) return row.payload.chapter;
  if (row.blob_sha256) {
    const payload = await readArtifactPayload(db, blobStore, artifactId) as { chapter?: TextbookChapterBody };
    return payload?.chapter ?? null;
  }
  return null;
}

export { TextbookPipelineError as PipelineError };
