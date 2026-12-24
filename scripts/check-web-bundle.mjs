import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('..', import.meta.url));
const dist = path.resolve(process.argv[2] ? path.resolve(process.argv[2]) : path.join(repository, 'dist-web'));

/** Forbidden runtime tokens: Electron bridge, offline storage fallbacks, server-only env. */
const FORBIDDEN_TOKENS = [
  'electronAPI',
  'isElectron',
  'LogiNoteVaultDB',
  'indexedDB',
  'indexedDB.open',
  'loginote_vault_notes',
  'loginote_vault_settings_v1',
  'localStorage',
  'sessionStorage',
  'argument-editor.html',
  'resource-workbench.html',
  'cognition.html',
  'mermaid-renderer.html',
  'webSecurity',
  'ipcRenderer',
  'node:fs',
  'process.env',
  'DATABASE_URL',
  'LOGINOTE_SESSION_SECRET',
  'LLM_DEEPSEEK_API_KEY',
  'LLM_PROVIDERS',
];

/** Generic secret/key patterns scanned in every emitted text asset. */
const SECRET_PATTERNS = [
  { name: 'openai-like sk key', expression: /sk-[A-Za-z0-9_-]{20,}/ },
  { name: 'anthropic key', expression: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: 'google api key', expression: /AIza[0-9A-Za-z_-]{30,}/ },
  { name: 'private key PEM', expression: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'VITE_ secret-named variable', expression: /\bVITE_[A-Z0-9_]*(?:SECRET|KEY|PASSWORD|TOKEN)[A-Z0-9_]*\b/ },
  { name: 'api-key flag', expression: /--api-key(?:\s|=)/ },
  { name: 'bearer token literal', expression: /Bearer [A-Za-z0-9._-]{24,}/ },
];

const TEXT_EXTENSIONS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.txt', '.map', '.webmanifest']);

async function walk(directory, prefix = '') {
  const result = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) result.push(...await walk(path.join(directory, entry.name), relative));
    else result.push(relative);
  }
  return result;
}

async function main() {
  const files = await walk(dist);
  const htmlEntries = files.filter(file => file.endsWith('.html'));
  if (htmlEntries.length !== 1 || htmlEntries[0] !== 'index.html') {
    throw new Error(`dist-web must contain only index.html HTML entry; found: ${htmlEntries.join(', ') || '(none)'}`);
  }
  if (files.some(file => file.startsWith('licenses/') || file.startsWith('scene-interaction-packs/'))) {
    throw new Error('dist-web unexpectedly contains desktop-only assets');
  }
  const findings = [];
  let scanned = 0;
  for (const file of files) {
    const extension = path.extname(file).toLowerCase();
    if (!TEXT_EXTENSIONS.has(extension)) continue;
    scanned += 1;
    const content = await fs.readFile(path.join(dist, file), 'utf8');
    for (const token of FORBIDDEN_TOKENS) {
      // Word-boundary match for identifier-like tokens; plain includes for dotted paths.
      const found = /^[A-Za-z0-9_]+$/.test(token)
        ? new RegExp(`(^|[^A-Za-z0-9_$])${token.replace(/[$]/g, '\\$')}([^A-Za-z0-9_$]|$)`).test(content)
        : content.includes(token);
      if (found) findings.push(`${file}: forbidden token ${token}`);
    }
    for (const { name, expression } of SECRET_PATTERNS) {
      const match = content.match(expression);
      if (match) findings.push(`${file}: secret pattern (${name})`);
    }
  }
  if (findings.length) {
    console.error('[check-web-bundle] FAILED');
    for (const finding of findings) console.error(`  - ${finding}`);
    process.exitCode = 1;
    return;
  }
  const totalBytes = (await Promise.all(files.map(async file => (await fs.stat(path.join(dist, file))).size))).reduce((sum, size) => sum + size, 0);
  console.log(`[check-web-bundle] OK: ${files.length} files (${scanned} text scanned, ${(totalBytes / 1024).toFixed(1)} KiB), entries: index.html`);
}

main().catch(error => {
  console.error(`[check-web-bundle] ${error.message}`);
  process.exitCode = 1;
});
