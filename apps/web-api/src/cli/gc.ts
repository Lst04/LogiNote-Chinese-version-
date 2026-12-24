import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { allowOptions, boolOption, CliExit, CliUsageError, invokedDirectly, parseArgs, stringOption } from './index.js';
import { openCliContext, closeCliContext } from './context.js';

const DEFAULT_GRACE = '7d';
const SECOND = 1000;

export interface GcCandidate { sha256: string; size: number; ageMs: number }
export interface GcResult { candidates: GcCandidate[]; removed: number; bytes: number; dryRun: boolean; graceMs: number }

export function parseDuration(value: string): number | null {
  const match = /^(\d{1,6})([smhd])$/u.exec(value.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2]!;
  return amount * ({ s: SECOND, m: 60 * SECOND, h: 3600 * SECOND, d: 86_400 * SECOND } as Record<string, number>)[unit]!;
}

/**
 * Blob GC: scans every `sha256/<xx>/<sha>` object referenced by files (live and soft-deleted,
 * so retention outlives deletion), generated_artifacts and document_chunks/note_chunks-adjacent
 * text references are not blob references. Only unreferenced objects older than the grace
 * period are removed; `--dry-run` reports without deleting. Audit output is a plain stdout
 * summary (hashes are content identifiers, not user data).
 */
export async function runGc(context: { db: import('../db.js').Database; blobStore: import('../storage/blobStore.js').LocalBlobStore; config: import('../config.js').ApiConfig },
  options: { olderThan: string; dryRun: boolean }): Promise<GcResult> {
  const graceMs = parseDuration(options.olderThan);
  if (graceMs === null) throw new CliUsageError('--older-than 需形如 30d / 12h / 30m / 90s。');
  const referenced = new Set<string>();
  // Every files row (including soft-deleted, retention) protects its bytes until physically collected.
  for (const row of (await context.db.query<{ sha256: string }>('SELECT sha256 FROM files')).rows) referenced.add(row.sha256);
  const artifacts = await context.db.query<{ sha256: string | null }>('SELECT blob_sha256 AS sha256 FROM generated_artifacts WHERE blob_sha256 IS NOT NULL');
  for (const row of artifacts.rows) if (row.sha256) referenced.add(row.sha256);
  const root = path.resolve(context.config.filesDir, 'sha256');
  const candidates: GcCandidate[] = [];
  const now = Date.now();
  let shards: string[] = [];
  try { shards = await readdir(root); } catch { shards = []; }
  for (const shard of shards) {
    if (!/^[0-9a-f]{2}$/u.test(shard)) continue;
    const shardPath = path.join(root, shard);
    let entries: string[] = [];
    try { entries = await readdir(shardPath); } catch { continue; }
    for (const name of entries) {
      if (!/^[0-9a-f]{64}$/u.test(name) || referenced.has(name)) continue;
      const filePath = path.join(shardPath, name);
      const info = await lstat(filePath).catch(() => null);
      if (!info || !info.isFile() || info.isSymbolicLink()) continue;
      if (now - info.mtimeMs < graceMs) continue;
      candidates.push({ sha256: name, size: info.size, ageMs: now - info.mtimeMs });
    }
  }
  let removed = 0, bytes = 0;
  for (const candidate of candidates) {
    if (!options.dryRun) await context.blobStore.delete(candidate.sha256);
    removed += 1; bytes += candidate.size;
  }
  return { candidates, removed, bytes, dryRun: options.dryRun, graceMs };
}

async function main(): Promise<void> {
  const { command, options } = parseArgs(process.argv.slice(2), 'gc');
  if (command !== 'gc') throw new CliUsageError('入口仅支持 gc；请使用 cli/gc.js。');
  allowOptions(options, ['older-than', 'dry-run']);
  const olderThan = stringOption(options, 'older-than') ?? DEFAULT_GRACE;
  const dryRun = boolOption(options, 'dry-run');
  const context = await openCliContext();
  try {
    const result = await runGc(context, { olderThan, dryRun });
    process.stdout.write(`${dryRun ? '待回收' : '已回收'}无引用 Blob：${result.removed} 个（${result.bytes} 字节），宽限期 ${olderThan}。\n`);
    if (dryRun && result.candidates.length) {
      for (const candidate of result.candidates.slice(0, 30)) process.stdout.write(`  ${candidate.sha256.slice(0, 12)}… ${candidate.size} bytes\n`);
    }
  } finally { await closeCliContext(context); }
}

if (invokedDirectly(import.meta.url)) {
  main().catch(error => {
    if (error instanceof CliExit) return;
    process.stderr.write(`${error instanceof CliUsageError ? error.message : '回收失败：请检查数据库与文件卷访问。'}\n`);
    process.exitCode = 1;
  });
}
