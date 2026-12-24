/**
 * Backend copy of the shared user-state kind contract.
 * Canonical shared version for the Web client: packages/core/src/userStateKinds.ts.
 * Keep both files in sync (whitelist/defaults/validation are asserted by tests).
 */
/**
 * User-state aggregate kinds enabled per phase (Q17/ADR-0008, Phase 2 plan §3).
 * Later phases append kinds here; the API rejects anything not in this list.
 */
export const USER_STATE_KINDS = ['settings', 'profile', 'knowledge_lifecycle', 'llm_preference', 'resource_state', 'style_raw', 'style_snapshot', 'style_trend', 'wordcloud'] as const;
export type UserStateKind = (typeof USER_STATE_KINDS)[number];

/** Fields stripped from `settings` on both read and write (Q27: Web/local-only settings never stored). */
export const FORBIDDEN_SETTINGS_FIELDS = ['localOnly', 'enableEncryption', 'encryptionPassword', 'cloudSyncEnabled'] as const;

export type UserStateIssue = { path: string; message: string };

const plainRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/** Default aggregate values returned with version 0 when no row exists. */
export const DEFAULT_USER_STATE: Record<UserStateKind, Record<string, unknown>> = {
  settings: {
    theme: 'system',
    accentColor: 'emerald',
    fontSize: 16,
    resourceCollectionMode: 'review',
    autoAiSegment: false,
    dueNotification: false,
  },
  profile: { profile: null, conceptAliasMap: {} },
  knowledge_lifecycle: { version: 1, entries: [] },
  llm_preference: { provider: null, model: null },
  resource_state: {},
  style_raw: {},
  style_snapshot: {},
  style_trend: {},
  wordcloud: {},
};

export function isUserStateKind(value: string): value is UserStateKind {
  return (USER_STATE_KINDS as readonly string[]).includes(value);
}

export function defaultUserStateValue(kind: UserStateKind): Record<string, unknown> {
  return structuredClone(DEFAULT_USER_STATE[kind]);
}

/** Top-level strip of forbidden local-only settings keys; returns a new object. */
export function stripForbiddenSettingsFields(value: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const forbidden = new Set<string>(FORBIDDEN_SETTINGS_FIELDS);
  for (const [key, field] of Object.entries(value)) {
    if (forbidden.has(key)) continue;
    result[key] = field;
  }
  return result;
}

/** Rejects prototype-pollution keys and excessive nesting anywhere in a JSON value. */
export function checkJsonSafety(value: unknown, path = 'value', depth = 0): UserStateIssue[] {
  if (depth > 24) return [{ path, message: 'JSON 嵌套层数过深。' }];
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return [];
  if (typeof value === 'number') return Number.isFinite(value) ? [] : [{ path, message: 'JSON 数值必须有限。' }];
  if (Array.isArray(value)) {
    if (value.length > 20_000) return [{ path, message: '数组项数过多。' }];
    const issues: UserStateIssue[] = [];
    for (let index = 0; index < value.length; index += 1) {
      issues.push(...checkJsonSafety(value[index], `${path}[${index}]`, depth + 1));
      if (issues.length > 20) return issues;
    }
    return issues;
  }
  if (typeof value === 'object') {
    const issues: UserStateIssue[] = [];
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        issues.push({ path: `${path}.${key}`, message: '包含不支持的对象字段。' });
        continue;
      }
      issues.push(...checkJsonSafety((value as Record<string, unknown>)[key], `${path}.${key}`, depth + 1));
      if (issues.length > 20) return issues;
    }
    return issues;
  }
  return [{ path, message: '包含无法序列化的值。' }];
}

function validateKnowledgeLifecycle(value: Record<string, unknown>): UserStateIssue[] {
  if (value.version !== 1 || !Array.isArray(value.entries) || value.entries.length > 20_000) {
    return [{ path: 'value', message: '知识点整理记录格式无效。' }];
  }
  const ids = new Set<string>();
  for (let index = 0; index < value.entries.length; index += 1) {
    const row = value.entries[index] as Record<string, unknown>;
    if (!plainRecord(row) || typeof row.id !== 'string' || !row.id
      || typeof row.title !== 'string' || !Array.isArray(row.aliases) || row.aliases.some(alias => typeof alias !== 'string')
      || typeof row.at !== 'string'
      || (row.targetId !== undefined && (typeof row.targetId !== 'string' || !row.targetId || row.targetId === row.id))) {
      return [{ path: `value.entries[${index}]`, message: '知识点整理记录无效。' }];
    }
    if (ids.has(row.id)) return [{ path: `value.entries[${index}].id`, message: '知识点记录编号重复。' }];
    ids.add(row.id);
  }
  return [];
}

/** IANA time zone identifier (e.g. Asia/Shanghai, America/New_York, UTC). */
const IANA_TIMEZONE = /^[A-Za-z][A-Za-z0-9_+-]{0,63}(?:\/[A-Za-z0-9_+-]{1,64}){0,2}$/u;

export function isValidIanaTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 100 || !IANA_TIMEZONE.test(value)) return false;
  try {
    // The IANA database rejects unknown zones; reject them on write so read models never silently fall back.
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch { return false; }
}

/** settings gains an optional IANA `timezone` (missing → server treats as UTC). */
function validateSettings(value: Record<string, unknown>): UserStateIssue[] {
  const issues: UserStateIssue[] = [];
  if (value.timezone !== undefined && value.timezone !== null && !isValidIanaTimezone(value.timezone)) {
    issues.push({ path: 'value.timezone', message: '时区必须是有效的 IANA 时区名称（如 Asia/Shanghai）。' });
  }
  return issues;
}

/** Style aggregates mirror the desktop style-*.json serializers; the top level stays versioned records. */
function validateStyleDocument(value: Record<string, unknown>, kind: 'raw' | 'snapshot' | 'trend'): UserStateIssue[] {
  const issues: UserStateIssue[] = [];
  const maxKeys = kind === 'raw' ? 64 : 16;
  if (Object.keys(value).length > maxKeys) issues.push({ path: 'value', message: '风格数据字段过多。' });
  if (value.version !== undefined && value.version !== 1 && value.version !== 2) issues.push({ path: 'value.version', message: '风格数据版本无效。' });
  for (const key of ['analysisCount', 'sampleSize', 'updatedAt'] as const) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' && !(typeof value[key] === 'number' && Number.isFinite(value[key])))) {
      issues.push({ path: `value.${key}`, message: '风格数据字段类型无效。' });
    }
  }
  return issues;
}

function validateWordCloud(value: Record<string, unknown>): UserStateIssue[] {
  const issues: UserStateIssue[] = [];
  if (Object.keys(value).length > 16) issues.push({ path: 'value', message: '词云数据字段过多。' });
  const items = value.items ?? value.words;
  if (items !== undefined && (!Array.isArray(items) || items.length > 5000
    || items.some(item => !plainRecord(item) || typeof (item as Record<string, unknown>).text !== 'string'))) {
    issues.push({ path: 'value.items', message: '词云条目格式无效。' });
  }
  return issues;
}

function validateProfile(value: Record<string, unknown>): UserStateIssue[] {
  const issues: UserStateIssue[] = [];
  if (value.profile !== undefined && value.profile !== null && !plainRecord(value.profile)) {
    issues.push({ path: 'value.profile', message: '画像格式不正确。' });
  }
  if (value.conceptAliasMap !== undefined) {
    if (!plainRecord(value.conceptAliasMap)) issues.push({ path: 'value.conceptAliasMap', message: '概念别名映射格式不正确。' });
    else if (Object.values(value.conceptAliasMap).some(entry => typeof entry !== 'string')) {
      issues.push({ path: 'value.conceptAliasMap', message: '概念别名映射必须是文字映射。' });
    }
  }
  return issues;
}

/** llm_preference shape only; server-side whitelist validation happens in the API. */
/** resource_state accepts the desktop ResourceStateFile shape ({version:1, feedback, health, discoveryPreferences}) or an empty object. */
const RESOURCE_STATE_KEYS = new Set(['version', 'feedback', 'health', 'discoveryPreferences']);
function validateResourceState(value: Record<string, unknown>): UserStateIssue[] {
  const issues: UserStateIssue[] = [];
  for (const key of Object.keys(value)) {
    if (!RESOURCE_STATE_KEYS.has(key)) issues.push({ path: `value.${key}`, message: '资源状态只接受 version/feedback/health/discoveryPreferences 字段。' });
  }
  if (value.version !== undefined && value.version !== 1) issues.push({ path: 'value.version', message: '资源状态版本必须为 1。' });
  for (const key of ['feedback', 'health', 'discoveryPreferences'] as const) {
    if (value[key] !== undefined && !plainRecord(value[key])) {
      issues.push({ path: `value.${key}`, message: '资源状态映射格式不正确。' });
    }
  }
  return issues;
}

function validateLlmPreference(value: Record<string, unknown>): UserStateIssue[] {
  const issues: UserStateIssue[] = [];
  for (const key of Object.keys(value)) {
    if (key !== 'provider' && key !== 'model') issues.push({ path: `value.${key}`, message: '默认模型偏好只接受 provider 与 model 字段。' });
  }
  if (value.provider !== null && (typeof value.provider !== 'string' || !value.provider || value.provider.length > 80)) {
    issues.push({ path: 'value.provider', message: 'provider 必须是供应商标识或 null。' });
  }
  if (value.model !== null && (typeof value.model !== 'string' || !value.model || value.model.length > 200)) {
    issues.push({ path: 'value.model', message: 'model 必须是模型名称或 null。' });
  }
  if ((value.provider === null) !== (value.model === null)) issues.push({ path: 'value', message: 'provider 与 model 必须同时设置或同时为 null。' });
  return issues;
}

export type UserStateValidation =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; issues: UserStateIssue[] };

/** Validates and normalizes a user-state value for the given kind (strips settings fields). */
export function validateUserStateValue(kind: UserStateKind, value: unknown): UserStateValidation {
  if (!plainRecord(value)) return { ok: false, issues: [{ path: 'value', message: 'value 必须是 JSON 对象。' }] };
  const safety = checkJsonSafety(value);
  if (safety.length) return { ok: false, issues: safety };
  let normalized: Record<string, unknown>;
  if (kind === 'settings') normalized = stripForbiddenSettingsFields(value);
  else if (kind === 'llm_preference') {
    // Validate the raw object first so unknown/sensitive keys (e.g. apiKey/baseUrl) are rejected, not silently dropped.
    const issues = validateLlmPreference(value);
    if (issues.length > 0) return { ok: false, issues };
    normalized = { provider: value.provider ?? null, model: value.model ?? null };
  } else normalized = value;
  const issues = kind === 'knowledge_lifecycle' ? validateKnowledgeLifecycle(normalized)
    : kind === 'profile' ? validateProfile(normalized)
      : kind === 'llm_preference' ? validateLlmPreference(normalized)
        : kind === 'resource_state' ? validateResourceState(normalized)
          : kind === 'settings' ? validateSettings(normalized)
            : kind === 'style_raw' ? validateStyleDocument(normalized, 'raw')
              : kind === 'style_snapshot' ? validateStyleDocument(normalized, 'snapshot')
                : kind === 'style_trend' ? validateStyleDocument(normalized, 'trend')
                  : kind === 'wordcloud' ? validateWordCloud(normalized) : [];
  if (issues.length) return { ok: false, issues };
  return { ok: true, value: normalized };
}
