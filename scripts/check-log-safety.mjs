#!/usr/bin/env node
/**
 * Phase 10 log-safety scanner: every JSON log line must only contain safe whitelisted
 * fields (request metadata, event names, safe ids/status/progress). It flags note
 * content, prompts, passwords, tokens, activation codes, keys, stack traces and paths.
 *
 * Usage:
 *   node scripts/check-log-safety.mjs <file...> | --stdin | --dir <dir> [--drill-report <file>]
 *   node scripts/check-log-safety.mjs --generate   # self-test with synthetic safe/unsafe lines
 */
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('..', import.meta.url));

/** Allowlisted top-level keys (structured request/event fields). */
const SAFE_KEYS = new Set([
  'event', 'code', 'requestId', 'method', 'route', 'status', 'durationMs', 'errorCode',
  'jobId', 'documentId', 'noteId', 'workspaceId', 'userId', 'kind', 'progress', 'port', 'host',
  'signal', 'retryCount', 'attempt', 'chapters', 'pages', 'chunks', 'externalized', 'beat',
  'writtenBack', 'artifactReady', 'parseConcurrency', 'heartbeats', 'jobs', 'embedder',
  'embeddingAvailable', 'embeddingReason', 'message', 'level', 'time', 'sequence', 'existed',
]);

/** Safe string values must be identifier-like (no prose, no credentials, no stack/paths). */
const SAFE_STRING = /^[A-Za-z0-9_@.:+/=-]{0,300}$/;
const SUSPECT_STRING_PATTERNS = [
  { name: 'newline/stack', expression: /[\r\n]/ },
  { name: 'absolute path', expression: /(?:^|[^A-Za-z0-9_])(?:\/home\/|\/data\/|\/app\/|\/root\/|\/tmp\/|[A-Za-z]:\\)/ },
  { name: 'prompt/content text', expression: /[\u4e00-\u9fff]{4,}/ },
];

const VALUE_SECRET_PATTERNS = [
  { name: 'api key (sk-…)', expression: /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/ },
  { name: 'google api key', expression: /AIza[0-9A-Za-z_-]{30,}/ },
  { name: 'private key PEM', expression: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'bearer token', expression: /Bearer [A-Za-z0-9._-]{24,}/ },
  { name: 'env assignment', expression: /(?:api[_-]?key|password|secret|token|authorization)\s*[:=]\s*["']?[^"'\s]{6,}/i },
  // Database-URL userinfo carriers (scheme, user, password, host) are flagged; documentation placeholders
  // such as angle-bracket or dollar-brace values are excluded so docs examples pass.
  { name: 'db url credentials', expression: /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s"'@/<>$]+:[^\s"'@/<>$]+@/i },
  // Activation codes are 3 groups of 4 upper-case alphanumerics (no I/O/0/1), never inside a UUID-like
  // hex/dash run (requestId/jobId are lowercase UUIDs and must not be flagged).
  { name: 'activation code', expression: /(?<![0-9A-Fa-f-])[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}(?![0-9A-Fa-f-])/ },
];

function inspectLine(line, source, lineNumber, findings) {
  let entry;
  try { entry = JSON.parse(line); } catch { findings.push(`${source}:${lineNumber}: non-JSON log line`); return false; }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { findings.push(`${source}:${lineNumber}: log entry is not an object`); return false; }
  for (const [key, value] of Object.entries(entry)) {
    if (!SAFE_KEYS.has(key)) findings.push(`${source}:${lineNumber}: unsafe log field "${key}"`);
    if (typeof value === 'string') {
      const suspects = SUSPECT_STRING_PATTERNS.find(pattern => pattern.expression.test(value));
      if (suspects) findings.push(`${source}:${lineNumber}: unsafe value in "${key}" (${suspects.name})`);
    }
    if (typeof value === 'object' && value !== null) findings.push(`${source}:${lineNumber}: nested object in "${key}" (logs must be flat)`);
  }
  const text = line;
  const secret = VALUE_SECRET_PATTERNS.find(pattern => pattern.expression.test(text));
  if (secret) findings.push(`${source}:${lineNumber}: secret-like value (${secret.name})`);
  return true;
}

async function scanFile(file, findings, counters) {
  let content;
  try { content = await fs.readFile(file, 'utf8'); } catch { findings.push(`${file}: unreadable`); return; }
  for (const [index, raw] of content.split('\n').entries()) {
    const line = raw.trim();
    if (!line) continue;
    counters.lines += 1;
    inspectLine(line, file, index + 1, findings);
  }
}

/** Structured logs are api.log/worker.log JSON lines; side logs (fake upstream, server, psql dumps) are not API logs. */
const STRUCTURED_LOG_NAMES = /^(api|worker|migrate|doctor|drill)\.log$/;
async function scanDirectory(directory, findings, counters) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'node_modules') await scanDirectory(full, findings, counters); continue; }
    if (STRUCTURED_LOG_NAMES.test(entry.name) || entry.name.endsWith('.jsonl')) await scanFile(full, findings, counters);
  }
}

function generateSelfTest() {
  const safe = [
    { event: 'http_request', requestId: 'req-1', method: 'POST', route: '/api/v1/notes/delta', status: 200, durationMs: 12 },
    { event: 'document_parse_completed', jobId: 'a1b2c3d4', documentId: 'doc-1', externalized: false },
    { event: 'worker_ready', embedder: 'fake', embeddingAvailable: true, parseConcurrency: 1 },
  ];
  // UUID requestId/jobId must never be mistaken for activation codes.
  const uuidSafe = { event: 'http_request', requestId: '84697eb9-2705-4464-9645-ec93d680d9d8', jobId: '6a495b50-ee12-4a1c-8353-8adc0ce0a464', status: 200, durationMs: 11 };
  const unsafe = [
    { event: 'http_request', body: '用户正文内容' },
    { event: 'x', apiKey: 'sk-' + 'abcdefghijklmnopqrstuvwxyz012345' },
    { event: 'x', message: 'Error: stack\n  at /home/user/app/file.js:1' },
    { event: 'admin_activation', activationCode: 'ABCD-EFGH-JKLM' },
    { event: 'config', database: 'postgres://loginote:secretpw@db:5432/loginote' },
  ];
  const findings = [];
  const counters = { lines: 0 };
  for (const [index, entry] of [...safe, uuidSafe].entries()) inspectLine(JSON.stringify(entry), 'safe', index, findings);
  const safeOk = findings.length === 0;
  findings.length = 0;
  for (const [index, entry] of unsafe.entries()) inspectLine(JSON.stringify(entry), 'unsafe', index, findings);
  return { ok: safeOk && findings.length > 0, safeOk, unsafeFindings: findings.length, counters };
}

function parseArgs(argv) {
  const options = { files: [], dirs: [], stdin: false, generate: false, drillReport: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--stdin') options.stdin = true;
    else if (arg === '--generate') options.generate = true;
    else if (arg === '--dir') options.dirs.push(path.resolve(argv[++index]));
    else if (arg === '--drill-report') options.drillReport = path.resolve(argv[++index]);
    else if (arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
    else options.files.push(path.resolve(arg));
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.generate && !options.drillReport) {
    const result = generateSelfTest();
    if (!result.ok) { console.error('[check-log-safety] self-test FAILED'); process.exitCode = 1; return; }
    console.log('[check-log-safety] self-test OK (safe entries pass, unsafe entries flagged)');
    return;
  }
  const findings = [];
  const counters = { lines: 0 };
  for (const file of options.files) await scanFile(file, findings, counters);
  for (const directory of options.dirs) await scanDirectory(directory, findings, counters);
  if (options.stdin) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    for (const [index, raw] of chunks.join('').split('\n').entries()) {
      const line = raw.trim();
      if (!line) continue;
      counters.lines += 1;
      inspectLine(line, '<stdin>', index + 1, findings);
    }
  }
  if (options.drillReport) {
    // Drill reports are operator reports, not logs: only assert they never contain secrets/content.
    const text = await fs.readFile(options.drillReport, 'utf8');
    const secret = VALUE_SECRET_PATTERNS.find(pattern => pattern.expression.test(text));
    if (secret) findings.push(`${options.drillReport}: secret-like value (${secret.name})`);
  }
  if (counters.lines === 0 && !options.drillReport) {
    console.error('[check-log-safety] FAILED: no log lines provided (use <file>, --dir or --stdin)');
    process.exitCode = 1;
    return;
  }
  if (findings.length) {
    console.error(`[check-log-safety] FAILED (${findings.length} findings across ${counters.lines} lines)`);
    for (const finding of findings.slice(0, 40)) console.error(`  - ${finding}`);
    process.exitCode = 1;
    return;
  }
  console.log(`[check-log-safety] OK: ${counters.lines} log lines${options.drillReport ? ' + drill report' : ''} contain only safe fields`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => { console.error(`[check-log-safety] FAILED: ${error.message}`); process.exitCode = 1; });
}

export { inspectLine, generateSelfTest, SAFE_KEYS };
