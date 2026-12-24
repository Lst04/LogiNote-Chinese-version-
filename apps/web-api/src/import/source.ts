import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { skipRuleFor, skippedDirectory } from './safety.js';

/** Thrown for source trees that cannot be read safely (exit code 1 in the CLI). */
export class ImportSourceError extends Error {
  constructor(message: string) { super(message); this.name = 'ImportSourceError'; }
}

export interface SourceFile { relative: string; absolute: string; size: number; mode: number }
export interface SourceTree {
  root: string;
  label: string;
  files: SourceFile[];
  fingerprint: string;
  /** sha256 per importable relative path, computed once during the read-only scan (never re-read for hashing). */
  hashes: Map<string, string>;
  /** Skip-prefix directories pruned during traversal (reported as skipped, e.g. Chromium Local Storage). */
  prunedDirectories: string[];
}

const MAX_DEPTH = 64;
const MAX_FILES = 200_000;
const MAX_FINGERPRINT_BYTES = 8 * 1024 * 1024 * 1024;

function assertInside(root: string, target: string): string {
  const relative = path.relative(root, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) throw new ImportSourceError('源路径超出只读根目录');
  return relative.split(path.sep).join('/');
}

/**
 * Read-only traversal of a desktop data copy: normalizes paths, refuses symlinks
 * and escapes, never opens files for writing. Produces a deterministic file list
 * and a content fingerprint (relative path + size + sha256) used for import_runs
 * idempotency. Sensitive/runtime files are listed but excluded from the
 * fingerprint (they are never imported, so a rotated model key must not force a
 * full re-import), while all importable file contents are hashed exactly once.
 *
 * Skip prefixes (models/, python/, node_modules/, logs/, cache/, tmp/ and Chromium
 * profile directories) are pruned before descent: a symlink inside them is
 * ignored (never followed), matching data-mapping.md §7 rather than aborting the
 * whole import because a dependency tree contains links.
 */
export async function scanSourceTree(sourceArgument: string): Promise<SourceTree> {
  let root: string;
  try {
    root = await realpath(path.resolve(sourceArgument));
  } catch {
    throw new ImportSourceError('源目录不存在或不可读');
  }
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new ImportSourceError('源目录必须是普通目录');
  const files: SourceFile[] = [];
  const prunedDirectories: string[] = [];
  const visit = async (directory: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) throw new ImportSourceError('源目录嵌套过深');
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => { throw new ImportSourceError('源目录无法读取'); });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(directory, entry.name);
      const relative = assertInside(root, absolute);
      if (entry.isDirectory()) {
        if (skippedDirectory(relative)) { prunedDirectories.push(relative); continue; } // prune skip prefixes (reported, never walked)
        await visit(absolute, depth + 1);
        continue;
      }
      if (entry.isSymbolicLink()) {
        // Importable symlinks are refused; links under a skipped prefix are unreachable above.
        throw new ImportSourceError(`拒绝符号链接：${relative}`);
      }
      if (!entry.isFile()) throw new ImportSourceError(`拒绝非普通文件：${relative}`);
      const fileInfo = await stat(absolute);
      if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) throw new ImportSourceError(`拒绝非普通文件：${relative}`);
      files.push({ relative, absolute, size: fileInfo.size, mode: fileInfo.mode });
      if (files.length > MAX_FILES) throw new ImportSourceError('源目录文件数量过多');
    }
  };
  await visit(root, 0);
  const hashes = new Map<string, string>();
  let hashedBytes = 0;
  for (const file of files) {
    if (skipRuleFor(file.relative)) continue;
    hashedBytes += file.size;
    if (hashedBytes > MAX_FINGERPRINT_BYTES) throw new ImportSourceError('源目录可导入文件总量过大');
    hashes.set(file.relative, await fileHash(file.absolute));
  }
  const fingerprint = fingerprintFiles(files, hashes);
  return { root, label: path.basename(root), files, fingerprint, hashes, prunedDirectories };
}

function fingerprintFiles(files: SourceFile[], hashes: Map<string, string>): string {
  const hash = createHash('sha256');
  for (const file of files) {
    const contentHash = hashes.get(file.relative);
    if (contentHash === undefined) continue; // skipped sensitive/runtime file: never part of the import fingerprint
    hash.update(file.relative);
    hash.update('\0');
    hash.update(String(file.size));
    hash.update('\0');
    hash.update(contentHash);
    hash.update('\n');
  }
  return hash.digest('hex');
}

/** sha256 of file bytes, computed by streaming (no large buffers). */
export async function fileHash(absolute: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(absolute, { highWaterMark: 1 << 16 });
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** sha256 of a source file, reusing the hash computed during the read-only scan. */
export async function sourceFileHash(tree: SourceTree, relative: string): Promise<string> {
  const cached = tree.hashes.get(relative);
  if (cached !== undefined) return cached;
  return fileHash(sourcePath(tree, relative));
}

/** Resolves a relative source path to its absolute path, verifying containment. */
export function sourcePath(tree: SourceTree, relative: string): string {
  const absolute = path.resolve(tree.root, relative);
  assertInside(tree.root, absolute);
  return absolute;
}

/** Reads a UTF-8 text file from the source tree (callers enforce size bounds first). */
export async function readSourceText(tree: SourceTree, relative: string): Promise<string> {
  return readFile(sourcePath(tree, relative), 'utf8');
}

/** Streams a source file into a Buffer (used only for document originals/artifacts). */
export async function readSourceBuffer(tree: SourceTree, relative: string): Promise<Buffer> {
  return readFile(sourcePath(tree, relative));
}

export function sourceHas(tree: SourceTree, relative: string): boolean {
  return tree.files.some(file => file.relative === relative);
}

export function sourceFile(tree: SourceTree, relative: string): SourceFile | undefined {
  return tree.files.find(file => file.relative === relative);
}

/** Lists direct child files of a directory (non-recursive). */
export function sourceChildren(tree: SourceTree, directory: string): SourceFile[] {
  const prefix = directory.endsWith('/') ? directory : `${directory}/`;
  return tree.files.filter(file => file.relative.startsWith(prefix) && !file.relative.slice(prefix.length).includes('/'));
}
