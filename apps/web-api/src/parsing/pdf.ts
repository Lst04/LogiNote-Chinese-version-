import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DocumentParseError } from './errors.js';
import { preprocessPdfBlocks, type PdfRawBlock } from './pdfPreprocessing.js';
import { sanitizePdfText } from './pdfText.js';
import type { DocumentPreprocessingMetadata, SourceBlockFragment, SourceBlockKind } from './types.js';

const MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
export const DEFAULT_PDF_MEMORY_LIMIT_MB = 512;
const RESTRICTED_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'PYTHONIOENCODING', 'PYTHONDONTWRITEBYTECODE', 'HOME', 'TMPDIR'] as const;

/**
 * Minimal PATH for the parse subprocess. Keeps absolute PATH directories from
 * the worker runtime (e.g. /opt/venv/bin in the worker image, where python3
 * with PyMuPDF lives) plus standard system dirs; relative/empty entries are
 * dropped and the configured python binary's directory is always included.
 */
function restrictedPath(pythonBin: string): string {
  const dirs: string[] = [];
  const add = (entry: string): void => {
    if (!entry || !path.isAbsolute(entry) || entry.length > 300) return;
    if (!dirs.includes(entry)) dirs.push(entry);
  };
  if (pythonBin.includes('/')) add(path.dirname(pythonBin));
  for (const entry of (process.env.PATH ?? '').split(':')) add(entry);
  for (const entry of ['/usr/local/bin', '/usr/bin', '/bin']) add(entry);
  return dirs.join(':');
}

interface PymupdfBlock {
  id?: string;
  page?: number;
  blockIndex?: number;
  bbox?: number[];
  pageHeight?: number;
  tableIndex?: number;
  kind?: SourceBlockKind;
  rawText?: string;
  text?: string;
  formulaEvidence?: import('./types.js').FormulaEvidence;
  layoutRole?: SourceBlockFragment['layoutRole'];
}

interface PymupdfResult {
  ok: boolean;
  totalPages?: number;
  text?: string;
  blocks?: PymupdfBlock[];
  engine?: string;
  warnings?: string[];
  error?: string;
}

export interface PdfStructuredBlock {
  page: number;
  blockIndex: number;
  bbox?: [number, number, number, number];
  kind: SourceBlockKind;
  text: string;
  sourceFragments: SourceBlockFragment[];
}

export interface PdfStructuredResult {
  totalPages: number;
  text: string;
  blocks: PdfStructuredBlock[];
  preprocessing: DocumentPreprocessingMetadata;
}

export interface PdfRunnerOptions {
  pythonBin: string;
  pdfScriptPath: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Soft `ulimit -v` cap for the subprocess in MiB (best effort; default 512). */
  memoryLimitMb?: number;
  /** Optional concurrency semaphore acquisition; returns a release callback. */
  acquireParseSlot?: () => Promise<() => void>;
}

/** Maps PyMuPDF JSON output into projected blocks (same conversion as the desktop parser). */
function convertPymupdfResult(result: PymupdfResult): PdfStructuredResult {
  const rawBlocks = (result.blocks || []).flatMap((block, index): PdfRawBlock[] => {
    const rawText = String(block.rawText ?? block.text ?? '');
    const text = sanitizePdfText(String(block.text ?? rawText));
    const bbox = Array.isArray(block.bbox) && block.bbox.length === 4
      ? block.bbox.map(value => Number(value)) as [number, number, number, number]
      : undefined;
    if (!text) return [];
    const page = Math.max(1, Math.floor(Number(block.page) || 1));
    const blockIndex = typeof block.blockIndex === 'number' && Number.isSafeInteger(block.blockIndex) && block.blockIndex >= 0 ? block.blockIndex : index;
    return [{
      id: String(block.id || `p${page}:b${blockIndex}`),
      page,
      blockIndex,
      bbox,
      pageHeight: Number.isFinite(Number(block.pageHeight)) ? Number(block.pageHeight) : undefined,
      tableIndex: Number.isSafeInteger(block.tableIndex) ? block.tableIndex : undefined,
      kind: ['heading', 'paragraph', 'list', 'table', 'code', 'caption', 'notes'].includes(String(block.kind))
        ? block.kind as SourceBlockKind : 'paragraph',
      rawText,
      text,
      ...(block.layoutRole ? { layoutRole: block.layoutRole } : {}),
      ...(block.formulaEvidence ? { formulaEvidence: block.formulaEvidence } : {}),
    }];
  });
  const projection = preprocessPdfBlocks(rawBlocks, result.engine || 'pymupdf', result.warnings || []);
  const blocks: PdfStructuredBlock[] = projection.blocks.map(block => ({
    page: block.page,
    blockIndex: block.blockIndex,
    bbox: block.bbox,
    kind: block.kind,
    text: block.text,
    sourceFragments: block.sourceFragments,
  }));
  const text = blocks.length > 0 ? blocks.map(block => block.text).join('\n\n') : sanitizePdfText(result.text ?? '');
  return {
    totalPages: Math.max(0, Number(result.totalPages) || 0),
    text,
    blocks,
    preprocessing: projection.metadata,
  };
}

/**
 * Runs `python/pdf_extract.py` in a restricted child process: fresh temp cwd,
 * minimal environment (no secrets), shell `ulimit` memory/CPU caps, hard timeout,
 * output size caps, process-group kill on timeout/cancel. Never exposes raw
 * stderr/paths; failures map to safe DocumentParseError codes.
 */
export async function extractPdfStructured(filePath: string, options: PdfRunnerOptions): Promise<PdfStructuredResult> {
  if (options.signal?.aborted) throw new DocumentParseError('cancelled', '解析已取消。');
  const release = options.acquireParseSlot ? await options.acquireParseSlot() : undefined;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'loginote-parse-'));
  try {
    if (options.signal?.aborted) throw new DocumentParseError('cancelled', '解析已取消。');
    const env: Record<string, string> = {};
    for (const key of RESTRICTED_ENV_KEYS) {
      if (key === 'PATH') env.PATH = restrictedPath(options.pythonBin);
      else if (key === 'LANG' || key === 'LC_ALL') env[key] = 'C.UTF-8';
      else if (key === 'PYTHONIOENCODING') env[key] = 'utf-8';
      else if (key === 'PYTHONDONTWRITEBYTECODE') env[key] = '1';
      else env[key] = tempDir;
    }
    const cpuSeconds = Math.max(1, Math.ceil(options.timeoutMs / 1000) + 5);
    const memoryLimitKb = Math.max(64, Math.floor(options.memoryLimitMb ?? DEFAULT_PDF_MEMORY_LIMIT_MB)) * 1024;
    const shellScript = 'ulimit -v "$1" 2>/dev/null; ulimit -t "$2" 2>/dev/null; shift 2; exec "$@"';
    const child = spawn('/bin/sh', ['-c', shellScript, 'loginote-parse', String(memoryLimitKb), String(cpuSeconds), options.pythonBin, options.pdfScriptPath, filePath], {
      cwd: tempDir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    });
    const killTree = (): void => {
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
      }
    };
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let failure: DocumentParseError | undefined;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      if (failure) return;
      failure = new DocumentParseError('cancelled', '解析已取消。');
      killTree();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const result = await new Promise<PymupdfResult>((resolve, reject) => {
      const failWith = (error: DocumentParseError): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        killTree();
        reject(error);
      };
      timer = setTimeout(() => failWith(new DocumentParseError('parse_timeout', '资料解析超时。')), options.timeoutMs);
      timer.unref?.();
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_STDOUT_BYTES) { failWith(new DocumentParseError('parse_failed', '资料解析输出过大。')); return; }
        stdoutChunks.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes > MAX_STDERR_BYTES) { failWith(new DocumentParseError('parse_failed', '资料解析失败。')); }
        // stderr content is intentionally discarded (never logged or exposed).
      });
      child.on('error', () => failWith(new DocumentParseError('parse_failed', '资料解析失败。')));
      child.on('close', (code, signal) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (failure) { reject(failure); return; }
        if (code !== 0 || signal) { reject(new DocumentParseError('parse_failed', '资料解析失败。')); return; }
        try {
          const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
          const parsed = JSON.parse(stdout) as PymupdfResult;
          if (!parsed || typeof parsed !== 'object' || parsed.ok !== true) {
            reject(new DocumentParseError('parse_failed', '资料解析失败。'));
            return;
          }
          resolve(parsed);
        } catch {
          reject(new DocumentParseError('parse_failed', '资料解析失败。'));
        }
      });
    });
    return convertPymupdfResult(result);
  } catch (error) {
    if (error instanceof DocumentParseError) throw error;
    throw new DocumentParseError('parse_failed', '资料解析失败。');
  } finally {
    release?.();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
