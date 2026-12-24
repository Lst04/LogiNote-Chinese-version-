import { ConfigError } from '../errors.js';

export type LlmApiType = 'openai-compatible' | 'anthropic' | 'gemini' | 'ollama';

export interface LlmProviderConfig {
  id: string;
  name: string;
  apiType: LlmApiType;
  baseUrl: string;
  apiKey: string;
  models: string[];
  defaultModel: string;
  visionModels: string[];
}

export interface LlmWorkflowBinding { provider: string; model: string }

export interface LlmQuotaConfig {
  monthlyTokenQuota: number;
  maxConcurrentStreams: number;
  requestsPerMinute: number;
}

/** Upstream stream timeouts (ms); `totalMs: 0` disables the overall limit. */
export interface LlmTimeoutConfig {
  firstByteMs: number;
  idleMs: number;
  totalMs: number;
}

export interface ResolvedLlmConfig {
  available: boolean;
  defaultProvider?: string;
  providers: LlmProviderConfig[];
  workflowBindings: Record<string, LlmWorkflowBinding>;
  /** Workflow ids explicitly bound via LLM_WORKFLOW_BINDINGS_JSON (user llm_preference only applies to the rest). */
  explicitWorkflowBindings: string[];
  quota: LlmQuotaConfig;
  timeouts: LlmTimeoutConfig;
  /** Safe reason when AI is unavailable (contains no keys/baseURLs/raw env values). */
  missingReason?: string;
  /** Safe configuration warnings (no secret values). */
  warnings: string[];
}

export const DEFAULT_LLM_MONTHLY_TOKEN_QUOTA = 2_000_000;
export const DEFAULT_LLM_MAX_CONCURRENT_STREAMS = 2;
export const DEFAULT_LLM_REQUESTS_PER_MINUTE = 20;
export const DEFAULT_LLM_STREAM_FIRST_BYTE_TIMEOUT_MS = 60_000;
export const DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS = 120_000;
export const DEFAULT_LLM_STREAM_TOTAL_TIMEOUT_MS = 900_000;

const VALID_TYPES: readonly LlmApiType[] = ['openai-compatible', 'anthropic', 'gemini', 'ollama'];
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MODEL_NAME_PATTERN = /^[A-Za-z0-9._:/@+-]{1,200}$/;
const KNOWN_WORKFLOWS = new Set(['plan-generation', 'study-task-generation', 'textbook-blueprint', 'textbook-chapter', 'textbook-quality', 'progressive-plan', 'progressive-page', 'quick-check-generate', 'quick-check-evaluate', 'review-tutor', 'review-scoring']);

/** Provider id (`deepseek`, `my-proxy`) → env key prefix (`DEEPSEEK`, `MY_PROXY`). */
export function providerEnvKey(id: string): string {
  return id.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

function parseList(raw: string | undefined, max = 200): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(',').map(value => value.trim()).filter(Boolean))].slice(0, max);
}

function parseNonNegativeInt(raw: string | undefined, fallback: number, name: string, warnings: string[], positive = false): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 0 || (positive && value <= 0) || value > 1_000_000_000) {
    warnings.push(`${name} 无效，已使用默认值。`);
    return fallback;
  }
  return value;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

/**
 * Placeholder values shipped in examples (`CHANGE_ME`, `CHANGE_ME_*`, `REPLACE_ME*`,
 * including multi-segment and hyphen/underscore variants such as `CHANGE_ME_API_KEY`
 * or `REPLACE_ME-WITH-REAL-KEY`) are treated as missing keys. A real key never
 * starts with these tokens, while the optional `[_-].*` suffix keeps names like
 * `CHANGE_MEX` from being misclassified.
 */
export function isPlaceholderSecret(value: string): boolean {
  return /^(?:CHANGE_ME|REPLACE_ME)(?:[_-].*)?$/i.test(value.trim());
}

/**
 * Reads LLM_* configuration from the environment. Never throws for LLM problems:
 * missing/invalid provider configuration yields `available:false` with a safe
 * `missingReason` (no keys/baseURLs/raw values) so AI is disabled while notes work.
 * VITE_-prefixed variables are ignored entirely.
 */
export function readLlmConfig(env: NodeJS.ProcessEnv = process.env): ResolvedLlmConfig {
  const warnings: string[] = [];
  const timeouts = readTimeouts(env, warnings);
  const unavailable = (reason: string, quota?: LlmQuotaConfig): ResolvedLlmConfig => ({
    available: false,
    providers: [],
    workflowBindings: {},
    explicitWorkflowBindings: [],
    quota: quota ?? readQuota(env, warnings),
    timeouts,
    missingReason: reason,
    warnings,
  });
  const quota = readQuota(env, warnings);
  const ids = parseList(env.LLM_PROVIDERS, 20).map(value => value.trim().toLowerCase());
  if (ids.length === 0) return unavailable('服务端尚未配置模型供应商（LLM_PROVIDERS 为空）。', quota);
  for (const id of ids) {
    if (!PROVIDER_ID_PATTERN.test(id)) return unavailable('LLM_PROVIDERS 中的供应商标识无效（仅允许小写字母、数字、- 与 _）。', quota);
  }
  if (new Set(ids).size !== ids.length) return unavailable('LLM_PROVIDERS 包含重复的供应商标识。', quota);
  // Reject ids that differ only by `-`/`_` (or letter case): they share one env prefix and would read each other's keys.
  const prefixOwners = new Map<string, string>();
  for (const id of ids) {
    const prefix = providerEnvKey(id);
    const owner = prefixOwners.get(prefix);
    if (owner !== undefined) {
      return unavailable(`LLM_PROVIDERS 中的供应商 ${owner} 与 ${id} 仅相差 -/_ 大小写，会映射到同一环境变量前缀（LLM_${prefix}_*），无法区分配置。`, quota);
    }
    prefixOwners.set(prefix, id);
  }
  const defaultProviderRaw = (env.LLM_DEFAULT_PROVIDER || '').trim().toLowerCase();
  const defaultProvider = defaultProviderRaw || ids[0];
  if (!ids.includes(defaultProvider)) return unavailable('LLM_DEFAULT_PROVIDER 不在 LLM_PROVIDERS 列表中。', quota);

  const providers: LlmProviderConfig[] = [];
  for (const id of ids) {
    const prefix = `LLM_${providerEnvKey(id)}_`;
    const typeRaw = (env[`${prefix}TYPE`] || '').trim().toLowerCase();
    if (!VALID_TYPES.includes(typeRaw as LlmApiType)) return unavailable(`供应商 ${id} 的 TYPE 缺失或不受支持（仅支持 openai-compatible/anthropic/gemini/ollama）。`, quota);
    const apiType = typeRaw as LlmApiType;
    const name = (env[`${prefix}NAME`] || '').trim().slice(0, 80) || id;
    let baseUrl = (env[`${prefix}BASE_URL`] || '').trim();
    if (!baseUrl && apiType === 'ollama') baseUrl = 'http://localhost:11434';
    if (!baseUrl || !isHttpUrl(baseUrl)) return unavailable(`供应商 ${id} 的 BASE_URL 缺失或不是合法的 http(s) 地址。`, quota);
    baseUrl = baseUrl.replace(/\/+$/, '');
    const apiKey = (env[`${prefix}API_KEY`] || '').trim();
    if (!apiKey && apiType !== 'ollama') return unavailable(`供应商 ${id} 缺少 API_KEY。`, quota);
    if (apiKey && isPlaceholderSecret(apiKey)) {
      return unavailable(`供应商 ${id} 的 API_KEY 仍是示例占位值，请填写真实 Key。`, quota);
    }
    const models = parseList(env[`${prefix}MODELS`]).filter(model => MODEL_NAME_PATTERN.test(model));
    if (models.length === 0) return unavailable(`供应商 ${id} 未配置可用的模型白名单（${prefix}MODELS）。`, quota);
    const defaultModel = (env[`${prefix}DEFAULT_MODEL`] || '').trim() || models[0];
    if (!models.includes(defaultModel)) return unavailable(`供应商 ${id} 的 DEFAULT_MODEL 不在模型白名单中。`, quota);
    const visionModels = parseList(env[`${prefix}VISION_MODELS`]);
    if (visionModels.some(model => !models.includes(model))) return unavailable(`供应商 ${id} 的 VISION_MODELS 必须是 MODELS 的子集。`, quota);
    providers.push({ id, name, apiType, baseUrl, apiKey, models, defaultModel, visionModels });
  }
  const providerById = new Map(providers.map(provider => [provider.id, provider]));

  // Workflow bindings: {"workflowId":"providerId"} or {"workflowId":{"provider":"p","model":"m"}}.
  const workflowBindings: Record<string, LlmWorkflowBinding> = {};
  const explicitWorkflowBindings: string[] = [];
  for (const workflowId of KNOWN_WORKFLOWS) {
    const provider = providerById.get(defaultProvider) as LlmProviderConfig;
    workflowBindings[workflowId] = { provider: provider.id, model: provider.defaultModel };
  }
  const rawBindings = (env.LLM_WORKFLOW_BINDINGS_JSON || '').trim();
  if (rawBindings) {
    let parsed: unknown;
    try { parsed = JSON.parse(rawBindings); } catch { return unavailable('LLM_WORKFLOW_BINDINGS_JSON 不是有效的 JSON。', quota); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unavailable('LLM_WORKFLOW_BINDINGS_JSON 必须是 JSON 对象。', quota);
    for (const [workflowId, binding] of Object.entries(parsed as Record<string, unknown>)) {
      if (!KNOWN_WORKFLOWS.has(workflowId)) { warnings.push(`工作流绑定 ${workflowId} 当前未迁移，已忽略。`); continue; }
      let providerId: string, model: string | undefined;
      if (typeof binding === 'string') providerId = binding.trim().toLowerCase();
      else if (binding && typeof binding === 'object' && !Array.isArray(binding)) {
        const record = binding as Record<string, unknown>;
        if (Object.keys(record).some(key => !['provider', 'model'].includes(key)) || typeof record.provider !== 'string') {
          return unavailable(`LLM_WORKFLOW_BINDINGS_JSON 中 ${workflowId} 的绑定格式无效。`, quota);
        }
        providerId = record.provider.trim().toLowerCase();
        if (record.model !== undefined && typeof record.model !== 'string') return unavailable(`LLM_WORKFLOW_BINDINGS_JSON 中 ${workflowId} 的模型无效。`, quota);
        model = typeof record.model === 'string' ? record.model.trim() : undefined;
      } else return unavailable(`LLM_WORKFLOW_BINDINGS_JSON 中 ${workflowId} 的绑定格式无效。`, quota);
      const provider = providerById.get(providerId);
      if (!provider) return unavailable(`LLM_WORKFLOW_BINDINGS_JSON 中 ${workflowId} 绑定了未知供应商。`, quota);
      const resolvedModel = model || provider.defaultModel;
      if (!provider.models.includes(resolvedModel)) return unavailable(`LLM_WORKFLOW_BINDINGS_JSON 中 ${workflowId} 的模型不在供应商白名单内。`, quota);
      workflowBindings[workflowId] = { provider: provider.id, model: resolvedModel };
      explicitWorkflowBindings.push(workflowId);
    }
  }
  return {
    available: true,
    defaultProvider,
    providers,
    workflowBindings,
    explicitWorkflowBindings,
    quota,
    timeouts,
    warnings,
  };
}

function readQuota(env: NodeJS.ProcessEnv, warnings: string[]): LlmQuotaConfig {
  return {
    monthlyTokenQuota: parseNonNegativeInt(env.LLM_USER_MONTHLY_TOKEN_QUOTA, DEFAULT_LLM_MONTHLY_TOKEN_QUOTA, 'LLM_USER_MONTHLY_TOKEN_QUOTA', warnings),
    maxConcurrentStreams: parseNonNegativeInt(env.LLM_USER_MAX_CONCURRENT_STREAMS, DEFAULT_LLM_MAX_CONCURRENT_STREAMS, 'LLM_USER_MAX_CONCURRENT_STREAMS', warnings, true),
    requestsPerMinute: parseNonNegativeInt(env.LLM_USER_REQUESTS_PER_MINUTE, DEFAULT_LLM_REQUESTS_PER_MINUTE, 'LLM_USER_REQUESTS_PER_MINUTE', warnings, true),
  };
}

/**
 * Upstream timeout defaults: first byte (response headers), stream idle gap, and
 * overall stream duration. Invalid values fall back to defaults with a warning;
 * only the total timeout accepts 0 (= disabled).
 */
function readTimeouts(env: NodeJS.ProcessEnv, warnings: string[]): LlmTimeoutConfig {
  return {
    firstByteMs: parseNonNegativeInt(env.LLM_STREAM_FIRST_BYTE_TIMEOUT_MS, DEFAULT_LLM_STREAM_FIRST_BYTE_TIMEOUT_MS, 'LLM_STREAM_FIRST_BYTE_TIMEOUT_MS', warnings, true),
    idleMs: parseNonNegativeInt(env.LLM_STREAM_IDLE_TIMEOUT_MS, DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS, 'LLM_STREAM_IDLE_TIMEOUT_MS', warnings, true),
    totalMs: parseNonNegativeInt(env.LLM_STREAM_TOTAL_TIMEOUT_MS, DEFAULT_LLM_STREAM_TOTAL_TIMEOUT_MS, 'LLM_STREAM_TOTAL_TIMEOUT_MS', warnings),
  };
}

/** Public read-only metadata for GET /api/v1/llm/config (never includes apiKey/baseUrl/raw env). */
export interface PublicLlmConfig {
  available: boolean;
  defaultProvider: string | null;
  providers: Array<{ id: string; name: string; models: string[]; defaultModel: string; visionModels: string[] }>;
  workflows: Array<{ id: string; provider: string; model: string }>;
  defaultModelWhitelist: Array<{ provider: string; model: string }>;
  missingReason: string | null;
}

export function publicLlmConfig(llm: ResolvedLlmConfig): PublicLlmConfig {
  if (!llm.available) {
    return {
      available: false,
      defaultProvider: null,
      providers: [],
      workflows: [],
      defaultModelWhitelist: [],
      missingReason: llm.missingReason ?? '模型服务不可用。',
    };
  }
  const providers = llm.providers.map(provider => ({
    id: provider.id, name: provider.name, models: [...provider.models], defaultModel: provider.defaultModel, visionModels: [...provider.visionModels],
  }));
  const workflows = Object.entries(llm.workflowBindings)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([id, binding]) => ({ id, provider: binding.provider, model: binding.model }));
  const defaultModelWhitelist = llm.providers.flatMap(provider => provider.models.map(model => ({ provider: provider.id, model })));
  return { available: true, defaultProvider: llm.defaultProvider ?? null, providers, workflows, defaultModelWhitelist, missingReason: null };
}

/** True when (provider, model) is in the server whitelist. */
export function isLlmModelAllowed(llm: ResolvedLlmConfig, providerId: unknown, model: unknown): boolean {
  if (typeof providerId !== 'string' || typeof model !== 'string') return false;
  const provider = llm.providers.find(item => item.id === providerId);
  return Boolean(provider && provider.models.includes(model));
}

export type { ConfigError };
