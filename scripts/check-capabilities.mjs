#!/usr/bin/env node
/**
 * Phase 10 capability-gating audit (Q34).
 *
 * Asserts that the Web host enables only the migrated phases 1–9 capabilities, that no
 * Phase-6-advanced capability (Agent/community/resource-workbench/argument-editor/scene/
 * local-stt/h5p) is in the Web whitelist, that the Web bundle contains no entry points for
 * them, and that the Web API exposes no routes for them.
 *
 * Usage: node scripts/check-capabilities.mjs [--dist-web <dir>] [--source <ts file>]
 */
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('..', import.meta.url));

/** Capabilities the Web host is allowed to expose (phases 1–9). */
const REQUIRED_WEB_CAPABILITIES = [
  'platform-status', 'auth', 'settings', 'profile', 'knowledge_lifecycle', 'notes', 'note-backup',
  'llm-config', 'llm-preference', 'ai:plan-generation', 'ai:study-task-generation',
  'documents', 'documents:search', 'documents:reindex', 'textbook', 'progressive',
  'quick-check', 'review', 'cognition', 'read-models', 'report-export',
];
/** Advanced capabilities that must stay hidden/unreachable (phases beyond 9). */
const FORBIDDEN_WEB_CAPABILITIES = [
  'agent', 'community', 'resource-workbench', 'argument-editor', 'scene', 'local-stt', 'h5p',
];
/** Route/entry markers that would mean an advanced capability leaked into Web. */
const FORBIDDEN_ROUTE_MARKERS = [
  'api/v1/agent', 'api/v1/community', 'api/v1/scene', 'api/v1/h5p', 'api/v1/stt',
  'argument-editor.html', 'resource-workbench.html', 'cognition.html', 'mermaid-renderer.html',
];

/** Parses the `WEB_CAPABILITIES` array from src/host/capabilities.ts (source of truth). */
function parseWebCapabilities(source) {
  const match = /WEB_CAPABILITIES[^=]*=\s*\[([\s\S]*?)\]/.exec(source);
  if (!match) throw new Error('WEB_CAPABILITIES array not found in capabilities.ts');
  const values = [...match[1].matchAll(/'([^']+)'/g)].map(item => item[1]);
  return values;
}

function verifyCapabilities(input) {
  const findings = [];
  const web = new Set(input.webCapabilities);
  for (const capability of REQUIRED_WEB_CAPABILITIES) {
    if (!web.has(capability)) findings.push(`required Web capability missing: ${capability}`);
  }
  for (const capability of FORBIDDEN_WEB_CAPABILITIES) {
    if (web.has(capability)) findings.push(`advanced capability enabled on Web: ${capability}`);
  }
  for (const marker of FORBIDDEN_ROUTE_MARKERS) {
    if (input.bundleFiles?.some(file => file.includes(marker))) findings.push(`bundle contains forbidden entry ${marker}`);
    if (input.serverSource?.includes(marker)) findings.push(`server source registers forbidden route ${marker}`);
  }
  if (input.bundleHtmlEntries && (input.bundleHtmlEntries.length !== 1 || input.bundleHtmlEntries[0] !== 'index.html')) {
    findings.push(`dist-web must expose only index.html; found ${input.bundleHtmlEntries.join(', ') || '(none)'}`);
  }
  return { ok: findings.length === 0, findings };
}

async function listBundleFiles(distDir) {
  const entries = await fs.readdir(distDir, { recursive: true, withFileTypes: true });
  return entries.filter(entry => entry.isFile()).map(entry => path.relative(distDir, path.join(entry.parentPath ?? distDir, entry.name)).split(path.sep).join('/'));
}

function parseArgs(argv) {
  const options = { distWeb: path.join(repository, 'dist-web'), source: path.join(repository, 'src/host/capabilities.ts') };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dist-web') options.distWeb = path.resolve(argv[++index]);
    else if (arg === '--source') options.source = path.resolve(argv[++index]);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const source = await fs.readFile(options.source, 'utf8');
  const webCapabilities = parseWebCapabilities(source);
  let bundleFiles = [];
  let bundleHtmlEntries = undefined;
  try {
    bundleFiles = await listBundleFiles(options.distWeb);
    bundleHtmlEntries = bundleFiles.filter(file => file.endsWith('.html'));
  } catch { /* dist-web absent: source-only audit (CI builds it first) */ }
  // F9: read route file CONTENTS (route path literals), not just filenames, so an advanced endpoint
  // registered inside any route module is caught.
  const routesDir = path.join(repository, 'apps/web-api/src/routes');
  const serverRoutes = await fs.readdir(routesDir);
  const serverTexts = await Promise.all(serverRoutes.filter(file => file.endsWith('.ts'))
    .map(async file => `${file}\n${await fs.readFile(path.join(routesDir, file), 'utf8')}`));
  const serverSource = serverTexts.join('\n');
  const result = verifyCapabilities({ webCapabilities, bundleFiles, bundleHtmlEntries, serverSource });
  if (!result.ok) {
    console.error('[check-capabilities] FAILED');
    for (const finding of result.findings) console.error(`  - ${finding}`);
    process.exitCode = 1;
    return;
  }
  console.log(`[check-capabilities] OK: ${webCapabilities.length} Web capabilities; ${FORBIDDEN_WEB_CAPABILITIES.length} advanced capabilities hidden${bundleFiles.length ? `; ${bundleFiles.length} bundle files clean` : ''}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => { console.error(`[check-capabilities] FAILED: ${error.message}`); process.exitCode = 1; });
}

export { FORBIDDEN_WEB_CAPABILITIES, REQUIRED_WEB_CAPABILITIES, verifyCapabilities, parseWebCapabilities };
