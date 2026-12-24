#!/usr/bin/env node
/**
 * Secret pattern scanner for CI (web platform).
 *
 * Usage:
 *   node scripts/check-secrets.mjs <path> [<path>...]
 *       Recursively scans text files under the given paths (directories or files).
 *   node scripts/check-secrets.mjs --diff <git-rev>
 *       Scans added lines in `git diff --unified=0 <git-rev>` (e.g. HEAD~1 or origin/main...HEAD).
 *   node scripts/check-secrets.mjs --forbid-env-files <dir> [...]
 *       Additionally fails when any file named `.env` or `.env.*` (except `.env.example`) exists.
 *   node scripts/check-secrets.mjs --archive <backup.tar.gz> [...]
 *       Extracts a backup/workspace archive to a temp dir, scans its manifest/files databases and
 *       rejects archives that contain `.env`/credential files or secret-like content (Phase 10).
 *
 * Matched values are never printed; only file location and pattern name are reported.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PATTERNS = [
  { name: 'api key (sk-...)', expression: /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/ },
  { name: 'google api key (AIza...)', expression: /AIza[0-9A-Za-z_-]{30,}/ },
  { name: 'private key PEM', expression: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'VITE_ secret-named variable', expression: /\bVITE_[A-Z0-9_]*(?:SECRET|KEY|PASSWORD|TOKEN)[A-Z0-9_]*\b/ },
  // Built at runtime so this scanner's own source never matches its patterns.
  { name: 'api-key flag', expression: new RegExp(['--', 'api-key'].join('') + '(?:\\s|=)') },
  { name: 'bearer token literal', expression: /Bearer [A-Za-z0-9._-]{24,}/ },
  // Credential-bearing URLs (database URL userinfo) are detected by a validated predicate below:
  // documentation placeholders (apppw, <pw>, ${...}, CHANGE_ME) and comment lines never match.
  { name: 'db url credentials', test: line => findDbUrlCredential(line) },
  // password=value style literals (env-file/query/DSN forms).
  { name: 'password literal', expression: /\b(?:password|passwd|pwd)=[^\s"'&]{6,}/i },
];

/** Placeholder/test passwords that must never be reported (docs, CI scripts, .env templates). */
const DB_URL_PLACEHOLDER_PASSWORDS = new Set([
  'apppw', 'adminpw', 'pw', 'password', 'pass', 'passwd', 'secret', 'changeme', 'change_me',
  'replace_me', 'placeholder', 'test', 'example', 'demo', 'dummy', 'fake', 'hunter2',
]);

/**
 * True when `user:password@` looks like a REAL credential (not a doc/CI placeholder).
 * Heuristics: >=8 chars, no <>/$, not a placeholder word, not a pw-suffixed CI secret
 * (`loginote_ci_pw`), and mixed character classes (digit or symbol). A real value with a digit or
 * symbol (the drill test's runtime-built control) is still detected.
 */
function isRealDbUrlCredential(user, password) {
  const lower = String(password).toLowerCase();
  if (!lower || lower.length < 8) return false;
  if (/[<>$]/.test(password)) return false; // <pw>, ${POSTGRES_PASSWORD}
  if (lower.endsWith('pw') || lower.endsWith('pwd')) return false; // apppw/adminpw/loginote_ci_pw
  if (DB_URL_PLACEHOLDER_PASSWORDS.has(lower)) return false;
  if (/(?:test|example|demo|dummy|fake|placeholder|changeme|change_me|replace_me)/u.test(lower)) return false;
  // Documentation pattern words ("user:password@host") are placeholders, not credentials.
  if (['user', 'username', 'u'].includes(String(user).toLowerCase()) && ['password', 'pass', 'pw'].includes(lower)) return false;
  return /[0-9]/u.test(password) || /[^A-Za-z0-9]/u.test(password);
}

function findDbUrlCredential(text) {
  const pattern = /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/([^\s"'@/<>$]+):([^\s"'@/<>$]+)@/giu;
  for (const match of text.matchAll(pattern)) {
    if (isRealDbUrlCredential(match[1], match[2])) return true;
  }
  return false;
}

/** Comment/JSDoc/markdown-heading lines are documentation; never report secrets from them. */
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#|<!--)/;

const SKIP_DIRS = new Set(['.git', 'node_modules']);
// The scanner's own source documents the patterns; never report it as a finding.
const SELF_PATH = path.resolve(fileURLToPath(import.meta.url));
const TEXT_EXTENSIONS = new Set([
  '.html', '.htm', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.json', '.jsonl', '.svg', '.txt', '.md',
  '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.sh', '.sql', '.py', '.env', '.example', '.map', '.xml', '.pem', '.key',
]);
const BINARY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.pdf', '.zip', '.gz', '.tgz', '.tar', '.wasm', '.mp3', '.mp4', '.onnx', '.bin', '.so', '.a', '.o']);

function matchesPattern(pattern, content) {
  return pattern.test ? pattern.test(content) : pattern.expression.test(content);
}

function scanText(content) {
  const findings = [];
  for (const line of content.split('\n')) {
    if (COMMENT_LINE.test(line)) continue;
    for (const pattern of PATTERNS) if (matchesPattern(pattern, line)) findings.push(pattern.name);
  }
  return [...new Set(findings)];
}

async function fileIsText(file, stat, maxBytes = 8 * 1024 * 1024) {
  if (stat.size > maxBytes) return false;
  const extension = path.extname(file).toLowerCase();
  if (BINARY_EXTENSIONS.has(extension)) return false;
  if (TEXT_EXTENSIONS.has(extension) || path.basename(file).startsWith('.env')) return true;
  try {
    const handle = await fs.open(file, 'r');
    try {
      const buffer = Buffer.alloc(1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return !buffer.subarray(0, bytesRead).includes(0);
    } finally { await handle.close(); }
  } catch { return false; }
}

async function scanPath(target, options, findings, counters) {
  if (path.resolve(target) === SELF_PATH) return;
  let stat;
  try { stat = await fs.lstat(target); } catch { return; }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    for (const entry of await fs.readdir(target)) {
      if (SKIP_DIRS.has(entry)) continue;
      await scanPath(path.join(target, entry), options, findings, counters);
    }
    return;
  }
  if (!stat.isFile()) return;
  const base = path.basename(target);
  if (options.forbidEnvFiles && (base === '.env' || base.startsWith('.env.')) && base !== '.env.example') {
    findings.push(`${target}: forbidden env file`);
    return;
  }
  const largeText = stat.size > 8 * 1024 * 1024 && TEXT_EXTENSIONS.has(path.extname(target).toLowerCase());
  if (!largeText && !(await fileIsText(target, stat))) return;
  counters.files += 1;
  // Always scan streamed chunks: large logical dumps (workspace/backup JSON >8 MiB) must not be skipped.
  const stream = (await import('node:fs')).createReadStream(target, { highWaterMark: 64 * 1024, encoding: 'utf8' });
  let tail = '';
  let found = new Set();
  for await (const chunk of stream) {
    const window = tail + chunk;
    for (const name of scanText(window)) found.add(name);
    tail = window.slice(-4096);
  }
  for (const name of found) findings.push(`${target}: secret pattern (${name})`);
}

function scanDiff(rev) {
  const findings = [];
  let output;
  try {
    output = execFileSync('git', ['diff', '--unified=0', '--no-color', '--no-ext-diff', rev], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    throw new Error(`git diff failed for ${rev}: ${error.message}`);
  }
  let currentFile = '(unknown)';
  let added = 0;
  for (const line of output.split('\n')) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6);
      if (path.resolve(currentFile) === SELF_PATH) { currentFile = '(self)'; }
      continue;
    }
    if (line.startsWith('+++ /dev/null')) { currentFile = '(deleted)'; continue; }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    added += 1;
    if (currentFile === '(self)') continue;
    const content = line.slice(1);
    // Added comment/JSDoc lines are documentation (examples/patterns), never reported.
    if (COMMENT_LINE.test(content)) continue;
    const matched = PATTERNS.find(pattern => matchesPattern(pattern, content));
    if (matched) {
      // Report only file + pattern name; never echo the secret-bearing line.
      findings.push(`${currentFile}: secret pattern (${matched.name})`);
    }
  }
  return { findings, added };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('Usage: check-secrets.mjs <path>... | --diff <git-rev> [paths...] | --forbid-env-files <path>...');
    process.exitCode = 2;
    return;
  }
  let diffRev;
  let forbidEnvFiles = false;
  const archives = [];
  const paths = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--diff') { diffRev = args[++index]; continue; }
    if (arg === '--forbid-env-files') { forbidEnvFiles = true; continue; }
    if (arg === '--archive') { archives.push(args[++index]); continue; }
    paths.push(arg);
  }
  const findings = [];
  let scannedFiles = 0;
  // Phase 10: scan backup/workspace archives (manifest + logical dumps) for env files and secrets.
  if (archives.length) {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const os = await import('node:os');
    const { execFileSync } = await import('node:child_process');
    for (const archive of archives) {
      const temp = await mkdtemp(path.join(os.tmpdir(), 'loginote-secrets-archive-'));
      try {
        const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).split('\n').filter(Boolean);
        for (const entry of entries) {
          const normalized = entry.replace(/^\.\//, '');
          const base = path.basename(normalized);
          if ((base === '.env' || base.startsWith('.env.')) && base !== '.env.example') findings.push(`${archive}:${normalized}: forbidden env file`);
          if (/^(cookies|llm\.json)$/i.test(base)) findings.push(`${archive}:${normalized}: forbidden credential file`);
        }
        execFileSync('tar', ['-xzf', archive, '-C', temp, '--no-same-owner', '--no-same-permissions']);
        const counters = { files: 0 };
        await scanPath(temp, { forbidEnvFiles: true }, findings, counters);
        scannedFiles += counters.files;
      } catch (error) {
        findings.push(`${archive}: unreadable archive (${error.message.slice(0, 80)})`);
      } finally {
        await rm(temp, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
  if (diffRev) {
    const result = scanDiff(diffRev);
    findings.push(...result.findings);
    scannedFiles += result.added;
  }
  for (const target of paths) {
    const counters = { files: 0 };
    await scanPath(path.resolve(target), { forbidEnvFiles }, findings, counters);
    scannedFiles += counters.files;
  }
  const unique = [...new Set(findings)];
  if (unique.length) {
    console.error('[check-secrets] FAILED');
    for (const finding of unique) console.error(`  - ${finding}`);
    process.exitCode = 1;
    return;
  }
  console.log(`[check-secrets] OK: scanned ${scannedFiles} file(s)/line(s), 0 findings`);
}

// Only run the CLI when this module is the entry point (imports by tests must not execute main()).
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    console.error(`[check-secrets] ${error.message}`);
    process.exitCode = 1;
  });
}

export { findDbUrlCredential, isRealDbUrlCredential, scanText, COMMENT_LINE };
