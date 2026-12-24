import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Resolves python/pdf_extract.py for dev (tsx, repo root), built dist
 * (apps/web-api/dist/src/parsing → repo root) and container layouts
 * (/app/dist/src/parsing → /app/python). An explicit LOGINOTE_PYTHON_SCRIPT
 * override wins; otherwise the first existing candidate is used; when none
 * exist the repo-root candidate is returned so startup stays non-fatal (the
 * worker reports a safe parse failure per request).
 */
export function resolvePdfExtractScript(env: NodeJS.ProcessEnv = process.env, from = import.meta.url): string {
  const override = (env.LOGINOTE_PYTHON_SCRIPT ?? '').trim();
  if (override) return path.resolve(override);
  // src/parsing (tsx/dev) → ../../../python; dist/src/parsing → ../../../../python;
  // Docker runtime /app/dist/src/parsing → /app/python (also covered by the /app candidate).
  const candidates = [
    fileURLToPath(new URL('../../../python/pdf_extract.py', from)),
    fileURLToPath(new URL('../../../../python/pdf_extract.py', from)),
    fileURLToPath(new URL('../../../../../python/pdf_extract.py', from)),
    '/app/python/pdf_extract.py',
  ];
  return candidates.find(candidate => existsSync(candidate)) ?? candidates[0];
}

/** Absolute path to python/pdf_extract.py resolved for the current layout. */
export const PDF_EXTRACT_SCRIPT_PATH = resolvePdfExtractScript();
