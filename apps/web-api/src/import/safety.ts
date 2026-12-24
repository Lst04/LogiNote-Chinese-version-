/** Phase 9 sensitive/skip list (docs/web-platform/data-mapping.md §7 and migration-dry-run.md §2). */

export type SkipCategory = 'secret' | 'device' | 'transaction-log' | 'runtime' | 'cache';

export interface SkipRule {
  /** Exact relative path (from the data root, lowercase) or prefix ending in '/'. */
  path: string;
  category: SkipCategory;
  /** Report label; never contains values. */
  reason: string;
}

export const SKIP_RULES: readonly SkipRule[] = [
  { path: 'user-state/llm.json', category: 'secret', reason: '模型 Key 不导入（仅列出供应商/模型名）' },
  { path: 'user-state/community-device.json', category: 'device', reason: '社区设备秘密不导入' },
  { path: 'user-state/community-templates.json', category: 'device', reason: '社区模板引用不导入' },
  { path: 'user-state/community-references.json', category: 'device', reason: '社区引用不导入' },
  { path: 'user-state/resource-auth-containers.json', category: 'device', reason: '浏览器认证容器不导入' },
  { path: 'storage-config.json', category: 'device', reason: '桌面数据根配置废弃（由部署卷取代）' },
  { path: 'user-state/vault-pending-snapshot.json', category: 'transaction-log', reason: '桌面崩溃恢复日志不导入' },
  { path: 'user-state/pending-note-index-cleanup.json', category: 'transaction-log', reason: '桌面索引清理日志不导入' },
  { path: 'models/', category: 'runtime', reason: '模型运行环境由 Worker 提供' },
  { path: 'python/', category: 'runtime', reason: 'Python 运行环境由镜像提供' },
  { path: 'node_modules/', category: 'runtime', reason: '依赖目录不属于用户数据' },
  { path: 'logs/', category: 'cache', reason: '日志不导入' },
  { path: 'cache/', category: 'cache', reason: '缓存不导入' },
  { path: 'tmp/', category: 'cache', reason: '临时目录不导入' },
  { path: 'user-state/personal-cognition-vectors.json', category: 'runtime', reason: '认知向量索引可重建，不作为权威数据' },
  { path: 'note-embeddings.json', category: 'runtime', reason: '笔记向量索引可重建，不作为权威数据' },
  { path: 'textbook-reference-embeddings.json', category: 'runtime', reason: '教材引用向量可重建，不作为权威数据' },
];

/**
 * Electron/Chromium storage directories *anywhere* in the data root (case-insensitive).
 * userData contains these next to `vault/` and `user-state/`; they are browser state, never
 * user data, and change constantly (so they must never affect the import fingerprint).
 */
const BROWSER_STORAGE_DIRS = new Set([
  'local storage', 'session storage', 'indexeddb', 'cache', 'code cache', 'gpucache',
  'gpu cache', 'service worker', 'cachestorage', 'cookies', 'network', 'shadercache',
  'grshadercache', 'blob storage', 'dawncache', 'dawnwebgpu cache', 'webrtc',
]);
/** Electron window/GPU bookkeeping files at the data root (Chromium profile state). */
const BROWSER_STATE_FILES = new Set([
  'cookies', 'cookies-journal', 'network persistent state', 'transportsecurity',
  'preferences', 'secure preferences', 'local state', 'session data', 'web data',
  'history', 'history-journal', 'favicons', 'favicons-journal', 'top sites',
  'top sites-journal', 'shortcuts', 'shortcuts-journal', 'visited links',
]);

const SECRET_FILENAMES = ['.env', 'storage-config.json', 'llm.json', 'cookies', 'cookies-journal', 'local storage', 'indexeddb'];

/**
 * Returns the matching rule for a relative path, or undefined when the file is importable.
 * Matching is case-insensitive (desktop vendors/directories differ by platform).
 */
export function skipRuleFor(relative: string): SkipRule | undefined {
  const normalized = relative.replace(/\\/g, '/').toLowerCase();
  for (const rule of SKIP_RULES) {
    if (rule.path.endsWith('/') ? normalized.startsWith(rule.path) : normalized === rule.path) return rule;
  }
  const segments = normalized.split('/');
  const base = segments[segments.length - 1]!;
  // Chromium profile directories anywhere in the tree (Local Storage/leveldb, IndexedDB, Cache, GPUCache, ...).
  const browserSegment = segments.find(segment => BROWSER_STORAGE_DIRS.has(segment));
  if (browserSegment) return { path: relative, category: 'device', reason: '浏览器/Electron 存储不导入' };
  // Electron top-level state files (Cookies, Preferences, Local State, History, ...).
  if (segments.length === 1 && BROWSER_STATE_FILES.has(base)) return { path: relative, category: 'device', reason: '浏览器/Electron 状态文件不导入' };
  // Credential/dotenv files anywhere in the tree are sensitive.
  if (SECRET_FILENAMES.some(name => base === name || base.startsWith(`${name}.`) || base.startsWith(`${name}-`))) {
    return { path: relative, category: 'secret', reason: '凭据/环境文件不导入' };
  }
  // Temporary files anywhere.
  if (segments.some(segment => segment.startsWith('.tmp-') || segment.endsWith('.tmp') || segment.startsWith('tmp-')) || base.endsWith('~')) {
    return { path: relative, category: 'cache', reason: '临时文件不导入' };
  }
  return undefined;
}

/**
 * True when the directory itself is on a skip prefix (models/, python/, node_modules/, logs/,
 * cache/, tmp/ and Chromium profile directories): the traversal prunes it instead of stat-ing
 * every child, and a symlink inside it is ignored rather than aborting the whole import.
 */
export function skippedDirectory(relative: string): boolean {
  const normalized = relative.replace(/\\/g, '/').toLowerCase();
  if (!normalized) return false;
  for (const rule of SKIP_RULES) {
    if (!rule.path.endsWith('/')) continue;
    if (`${normalized}/`.startsWith(rule.path)) return true;
  }
  return normalized.split('/').some(segment => BROWSER_STORAGE_DIRS.has(segment));
}

/** True for skips that must be called out in reports (sensitive/device/transaction-log, never runtime/cache noise). */
export function isSensitiveSkip(rule: SkipRule | undefined): boolean {
  return Boolean(rule && rule.category !== 'cache' && rule.category !== 'runtime');
}

/** llm.json provider/model names only (never keys/baseURLs/workflow bodies). */
export function sanitizedLlmSummary(raw: unknown): { providers: string[]; models: string[] } {
  const result = { providers: [] as string[], models: [] as string[] };
  try {
    const value = raw as { providers?: Array<Record<string, unknown>>; settings?: { providers?: Array<Record<string, unknown>> }; workflowBindings?: Record<string, unknown> };
    // Desktop llm.json wraps the settings ({version, settings:{providers}}); accept both shapes.
    const providers = value?.providers ?? value?.settings?.providers;
    if (Array.isArray(providers)) {
      for (const provider of providers.slice(0, 40)) {
        if (!provider || typeof provider !== 'object') continue;
        if (typeof provider.id === 'string' && provider.id.length <= 60) result.providers.push(provider.id.slice(0, 60));
        const models = Array.isArray(provider.models) ? provider.models : [];
        for (const model of models.slice(0, 20)) if (typeof model === 'string' && model.length <= 120) result.models.push(model.slice(0, 120));
        if (typeof provider.selectedModel === 'string' && provider.selectedModel.length <= 120) result.models.push(provider.selectedModel.slice(0, 120));
      }
    }
  } catch { /* malformed llm.json: no summary */ }
  return { providers: [...new Set(result.providers)].slice(0, 40), models: [...new Set(result.models)].slice(0, 40) };
}
