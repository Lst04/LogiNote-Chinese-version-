import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runViteBuild } from './build-vite.mjs';

const repository = fileURLToPath(new URL('..', import.meta.url));

/** Web target build: `dist-web` must contain only the main entry page and assets. */
async function verifyWebOutput() {
  const dist = path.join(repository, 'dist-web');
  const entries = await fs.readdir(dist);
  if (!entries.includes('index.html')) throw new Error('dist-web is missing index.html');
  const htmlEntries = entries.filter(name => name.endsWith('.html'));
  if (htmlEntries.length !== 1 || htmlEntries[0] !== 'index.html') {
    throw new Error(`dist-web must contain only index.html entry, found: ${htmlEntries.join(', ')}`);
  }
  const index = await fs.readFile(path.join(dist, 'index.html'), 'utf8');
  if (/src="\/src\/main\.tsx"|argument-editor\.html|resource-workbench\.html|cognition\.html|mermaid-renderer\.html/.test(index)) {
    throw new Error('dist-web index.html references desktop entries');
  }
  return { entries, index };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const code = await runViteBuild({
      args: ['--mode', 'web', ...process.argv.slice(2)],
      env: { ...process.env, LOGINOTE_HOST_TARGET: 'web' },
    });
    if (code !== 0) { process.exitCode = code || 1; }
    else {
      const { entries } = await verifyWebOutput();
      console.log(`[build-web] dist-web ready: ${entries.sort().join(', ')}`);
    }
  } catch (error) {
    console.error(`[build-web] ${error.message}`);
    process.exitCode = 1;
  }
}
