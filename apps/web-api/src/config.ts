import path from 'node:path';
import { isIP } from 'node:net';
import { ConfigError } from './errors.js';
import { readLlmConfig, type ResolvedLlmConfig } from './llm/config.js';
import { resolvePdfExtractScript } from './parsing/paths.js';

export interface ApiConfig {
  publicUrl: string;
  publicOrigin: string;
  secureCookies: boolean;
  sessionSecret: Buffer;
  databaseUrl: string;
  maxUploadBytes: number;
  workspaceQuotaBytes: number;
  sessionTtlDays: number;
  activationTtlHours: number;
  host: string;
  port: number;
  filesDir: string;
  appVersion: string;
  /** Reverse proxies allowed to supply X-Forwarded-For (proxy-addr names or CIDRs). */
  trustedProxies: string[];
  /** JSON body limit for note import preview/restore (default 50 MiB). */
  importMaxBytes: number;
  /** Resolved LLM provider/workflow/quota configuration (AI unavailable when invalid; never fatal at startup). */
  llm: ResolvedLlmConfig;
  /** Python executable used by the worker for isolated PDF extraction (default `python3`). */
  pythonBin: string;
  /** Timeout for a single PDF extraction subprocess in ms (default 120000). */
  parseTimeoutMs: number;
  /** Maximum concurrent in-process document parses per worker (default 1). */
  parseConcurrency: number;
  /** Absolute path to python/pdf_extract.py (env override or layout-based resolution). */
  pdfExtractScriptPath: string;
  /** Soft memory cap for the PDF parse subprocess in MiB (default 512, ulimit -v best effort). */
  pdfMemoryLimitMb: number;
  /** Directory containing the pre-provisioned embedding model (`models` volume). */
  modelsDir: string;
  /**
   * Embedder selection: `onnx` (production; API delegates query embedding to the worker),
   * `fake` (test-only deterministic fixtures) or `worker` (API explicitly delegates to the
   * worker request/response queue, used by architecture tests).
   */
  embedder: 'onnx' | 'fake' | 'worker';
  /** Batch size for chunk embedding calls. */
  embeddingBatchSize: number;
  /** API-side timeout for the worker `embed.query` round-trip (default 10000). */
  embedQueryTimeoutMs: number;
}

export const DEFAULT_MAX_UPLOAD_BYTES = 209_715_200;
export const DEFAULT_WORKSPACE_QUOTA_BYTES = 5_368_709_120;
export const DEFAULT_SESSION_TTL_DAYS = 30;
export const DEFAULT_ACTIVATION_TTL_HOURS = 168;
export const DEFAULT_IMPORT_MAX_BYTES = 50 * 1024 * 1024;
export const DEFAULT_PYTHON_BIN = 'python3';
export const DEFAULT_PARSE_TIMEOUT_MS = 120_000;
export const DEFAULT_PARSE_CONCURRENCY = 1;
export const DEFAULT_PDF_MEMORY_LIMIT_MB = 512;
export const DEFAULT_MODELS_DIR = '/data/models';
export const DEFAULT_EMBEDDING_BATCH_SIZE = 8;
export const DEFAULT_EMBED_QUERY_TIMEOUT_MS = 10_000;
const MIN_SECRET_BYTES = 32;
export const DEFAULT_TRUSTED_PROXY_CIDRS = 'loopback,linklocal,uniquelocal';
const PROXY_ADDR_NAME = /^(?:loopback|linklocal|uniquelocal)$/;

/** Validates one trusted proxy entry: a proxy-addr range name, an IP, or an IP/prefix with valid bounds. */
function isValidTrustedProxyEntry(entry: string): boolean {
  if (PROXY_ADDR_NAME.test(entry)) return true;
  const slash = entry.indexOf('/');
  const address = slash === -1 ? entry : entry.slice(0, slash);
  const family = isIP(address);
  if (family === 0) return false;
  if (slash === -1) return true;
  const prefixText = entry.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixText)) return false;
  const prefix = Number(prefixText);
  return family === 4 ? prefix >= 0 && prefix <= 32 : prefix >= 0 && prefix <= 128;
}

/** Parses LOGINOTE_TRUSTED_PROXY_CIDRS (comma list of proxy-addr names or IP/CIDRs; empty = none). */
export function parseTrustedProxies(raw: string | undefined): string[] {
  const value = (raw === undefined ? DEFAULT_TRUSTED_PROXY_CIDRS : raw).trim();
  if (value === '' || value === 'none') return [];
  const entries = value.split(',').map(entry => entry.trim()).filter(Boolean);
  if (entries.length === 0 || entries.length > 32) throw new ConfigError('LOGINOTE_TRUSTED_PROXY_CIDRS 格式不正确。');
  for (const entry of entries) {
    if (entry.length > 64 || !isValidTrustedProxyEntry(entry)) {
      throw new ConfigError('LOGINOTE_TRUSTED_PROXY_CIDRS 只接受 loopback/linklocal/uniquelocal 或合法 IP/CIDR 列表。');
    }
  }
  return entries;
}

function parsePositiveInt(raw: string | undefined, fallback: number, name: string, allowZero = false): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^\d+$/.test(raw.trim())) throw new ConfigError(`${name} 必须是非负整数。`);
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || (!allowZero && value <= 0)) throw new ConfigError(`${name} 超出有效范围。`);
  return value;
}

/** Decode a session secret: accepts base64, base64url or hex; rejects short/ambiguous values. */
export function decodeSessionSecret(raw: string | undefined): Buffer {
  if (raw === undefined || raw.trim() === '') throw new ConfigError('LOGINOTE_SESSION_SECRET 未配置。');
  const value = raw.trim();
  if (value === 'CHANGE_ME' || value === 'CHANGE_ME_BASE64') throw new ConfigError('LOGINOTE_SESSION_SECRET 仍是示例占位值。');
  let decoded: Buffer | null = null;
  if (/^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0) decoded = Buffer.from(value, 'hex');
  else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) decoded = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (!decoded || decoded.length < MIN_SECRET_BYTES) throw new ConfigError(`LOGINOTE_SESSION_SECRET 至少需要 ${MIN_SECRET_BYTES} 字节随机值。`);
  return decoded;
}

/** Validates a PostgreSQL URL; rejects connection override parameters. */
export function validateDatabaseUrl(raw: string | undefined, name = 'DATABASE_URL'): URL {
  if (raw === undefined || raw.trim() === '') throw new ConfigError(`${name} 未配置。`);
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new ConfigError(`${name} 不是合法的 URL。`); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) throw new ConfigError(`${name} 必须使用 postgres:// 或 postgresql:// 地址。`);
  for (const key of url.searchParams.keys()) {
    if (!['options', 'sslmode'].includes(key)) throw new ConfigError(`${name} 只允许 options 和 sslmode 查询参数。`);
  }
  return url;
}

export function validatePublicUrl(raw: string | undefined): URL {
  const value = (raw === undefined || raw.trim() === '') ? 'http://localhost:8080' : raw.trim();
  let url: URL;
  try { url = new URL(value); } catch { throw new ConfigError('LOGINOTE_PUBLIC_URL 不是合法的 URL。'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) throw new ConfigError('LOGINOTE_PUBLIC_URL 必须使用 http:// 或 https:// 地址。');
  if (url.username || url.password) throw new ConfigError('LOGINOTE_PUBLIC_URL 不能包含凭据。');
  if (url.pathname !== '/' && url.pathname !== '') throw new ConfigError('LOGINOTE_PUBLIC_URL 只能包含协议、主机和可选端口。');
  if (url.search || url.hash) throw new ConfigError('LOGINOTE_PUBLIC_URL 不能包含查询参数或片段。');
  return new URL(url.origin);
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const publicOrigin = validatePublicUrl(env.LOGINOTE_PUBLIC_URL);
  const sessionSecret = decodeSessionSecret(env.LOGINOTE_SESSION_SECRET);
  const databaseUrl = validateDatabaseUrl(env.DATABASE_URL);
  const host = (env.LOGINOTE_API_HOST ?? '127.0.0.1').trim();
  if (!host || host.length > 255 || /[\s/\\]/.test(host)) throw new ConfigError('LOGINOTE_API_HOST 无效。');
  const port = parsePositiveInt(env.LOGINOTE_API_PORT, 3000, 'LOGINOTE_API_PORT', true);
  if (port > 65535) throw new ConfigError('LOGINOTE_API_PORT 超出有效范围。');
  const maxUploadBytes = parsePositiveInt(env.LOGINOTE_MAX_UPLOAD_BYTES, DEFAULT_MAX_UPLOAD_BYTES, 'LOGINOTE_MAX_UPLOAD_BYTES');
  const workspaceQuotaBytes = parsePositiveInt(env.LOGINOTE_WORKSPACE_QUOTA_BYTES, DEFAULT_WORKSPACE_QUOTA_BYTES, 'LOGINOTE_WORKSPACE_QUOTA_BYTES', true);
  const sessionTtlDays = parsePositiveInt(env.LOGINOTE_SESSION_TTL_DAYS, DEFAULT_SESSION_TTL_DAYS, 'LOGINOTE_SESSION_TTL_DAYS');
  const activationTtlHours = parsePositiveInt(env.LOGINOTE_ACTIVATION_TTL_HOURS, DEFAULT_ACTIVATION_TTL_HOURS, 'LOGINOTE_ACTIVATION_TTL_HOURS');
  const filesDir = path.resolve(env.LOGINOTE_FILES_DIR || '.data/files');
  const pythonBin = (env.LOGINOTE_PYTHON_BIN ?? DEFAULT_PYTHON_BIN).trim() || DEFAULT_PYTHON_BIN;
  if (pythonBin.length > 300 || /[\r\n\0]/.test(pythonBin)) throw new ConfigError('LOGINOTE_PYTHON_BIN 无效。');
  const parseTimeoutMs = parsePositiveInt(env.LOGINOTE_PARSE_TIMEOUT_MS, DEFAULT_PARSE_TIMEOUT_MS, 'LOGINOTE_PARSE_TIMEOUT_MS');
  if (parseTimeoutMs > 1_800_000) throw new ConfigError('LOGINOTE_PARSE_TIMEOUT_MS 超出有效范围。');
  const parseConcurrency = parsePositiveInt(env.LOGINOTE_PARSE_CONCURRENCY, DEFAULT_PARSE_CONCURRENCY, 'LOGINOTE_PARSE_CONCURRENCY');
  if (parseConcurrency > 8) throw new ConfigError('LOGINOTE_PARSE_CONCURRENCY 超出有效范围（1–8）。');
  const pdfMemoryLimitMb = parsePositiveInt(env.LOGINOTE_PDF_MEMORY_LIMIT_MB, DEFAULT_PDF_MEMORY_LIMIT_MB, 'LOGINOTE_PDF_MEMORY_LIMIT_MB');
  if (pdfMemoryLimitMb < 64 || pdfMemoryLimitMb > 4096) throw new ConfigError('LOGINOTE_PDF_MEMORY_LIMIT_MB 超出有效范围（64–4096）。');
  const pdfExtractScriptPath = resolvePdfExtractScript(env);
  const modelsDir = path.resolve((env.LOGINOTE_MODELS_DIR ?? DEFAULT_MODELS_DIR).trim() || DEFAULT_MODELS_DIR);
  const embedderRaw = (env.LOGINOTE_EMBEDDER ?? 'onnx').trim().toLowerCase();
  if (!['onnx', 'fake', 'worker'].includes(embedderRaw)) throw new ConfigError('LOGINOTE_EMBEDDER 只支持 onnx、fake 或 worker。');
  const embeddingBatchSize = parsePositiveInt(env.LOGINOTE_EMBED_BATCH_SIZE, DEFAULT_EMBEDDING_BATCH_SIZE, 'LOGINOTE_EMBED_BATCH_SIZE');
  if (embeddingBatchSize > 64) throw new ConfigError('LOGINOTE_EMBED_BATCH_SIZE 超出有效范围（1–64）。');
  const embedQueryTimeoutMs = parsePositiveInt(env.LOGINOTE_EMBED_QUERY_TIMEOUT_MS, DEFAULT_EMBED_QUERY_TIMEOUT_MS, 'LOGINOTE_EMBED_QUERY_TIMEOUT_MS');
  if (embedQueryTimeoutMs > 60_000) throw new ConfigError('LOGINOTE_EMBED_QUERY_TIMEOUT_MS 超出有效范围。');
  const trustedProxies = parseTrustedProxies(env.LOGINOTE_TRUSTED_PROXY_CIDRS);
  const importMaxBytes = parsePositiveInt(env.LOGINOTE_IMPORT_MAX_BYTES, DEFAULT_IMPORT_MAX_BYTES, 'LOGINOTE_IMPORT_MAX_BYTES');
  if (importMaxBytes > DEFAULT_IMPORT_MAX_BYTES) throw new ConfigError('LOGINOTE_IMPORT_MAX_BYTES 不能超过 50 MiB。');
  return {
    publicUrl: publicOrigin.origin,
    publicOrigin: publicOrigin.origin,
    secureCookies: publicOrigin.protocol === 'https:',
    sessionSecret,
    databaseUrl: databaseUrl.href,
    maxUploadBytes,
    workspaceQuotaBytes,
    sessionTtlDays,
    activationTtlHours,
    host,
    port,
    filesDir,
    appVersion: (env.LOGINOTE_APP_VERSION || '0.1.0').slice(0, 64),
    trustedProxies,
    importMaxBytes,
    llm: readLlmConfig(env),
    pythonBin,
    parseTimeoutMs,
    parseConcurrency,
    pdfExtractScriptPath,
    pdfMemoryLimitMb,
    modelsDir,
    embedder: embedderRaw as 'onnx' | 'fake' | 'worker',
    embeddingBatchSize,
    embedQueryTimeoutMs,
  };
}

/** Safe error text for startup failures: code + variable name only, never secret values. */
export function describeConfigFailure(error: unknown): string {
  if (error instanceof ConfigError) return `配置无效：${error.message}`;
  return '配置无效：请检查 .env 中的 LOGINOTE_SESSION_SECRET、LOGINOTE_PUBLIC_URL 与 DATABASE_URL。';
}
