import { inflateSync, unzipSync, type Unzipped } from 'fflate';
import { DocumentParseError } from './errors.js';

export const ZIP_LIMITS = {
  maxArchiveBytes: 100 * 1024 * 1024,
  maxEntries: 5000,
  maxCentralDirectoryBytes: 20 * 1024 * 1024,
  maxEntryUncompressedBytes: 50 * 1024 * 1024,
  maxTotalUncompressedBytes: 200 * 1024 * 1024,
  maxCompressionRatio: 100,
  ratioCheckMinBytes: 64 * 1024,
} as const;

export interface ZipInspectionEntry {
  name: string;
  uncompressedSize: number;
  compressedSize: number;
  /** Absolute offset of the local file header. */
  localHeaderOffset: number;
  /** ZIP compression method (0 = stored, 8 = deflate). */
  method: number;
}
export interface ZipInspection { entryCount: number; totalUncompressed: number; names: string[]; entries: ZipInspectionEntry[] }

function fail(message = '资料文件结构异常。'): never { throw new DocumentParseError('parse_failed', message); }

function decodeName(bytes: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: false }).decode(bytes); } catch { return ''; }
}

function validateEntryName(name: string): void {
  if (!name) fail();
  if (name.includes('\0') || name.includes('\\')) fail();
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) fail();
  for (const segment of name.split('/')) {
    if (segment === '..' || segment === '.') fail();
    if (segment.length > 255) fail();
  }
}

/**
 * Validates an OOXML/ZIP archive's central directory before any decompression:
 * entry paths (no absolute/`..`/backslash), entry count, central directory size,
 * per-entry/total uncompressed size, compression ratio (zip-bomb guard) and
 * encryption/unsupported compression flags. Throws a safe DocumentParseError.
 */
export function inspectZip(buffer: Uint8Array): ZipInspection {
  if (buffer.byteLength > ZIP_LIMITS.maxArchiveBytes) fail('资料文件超过大小限制。');
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let eocd = -1;
  const start = Math.max(0, buffer.byteLength - 65_557);
  for (let offset = buffer.byteLength - 22; offset >= start; offset -= 1) {
    if (offset >= 0 && view.getUint32(offset, true) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) fail('资料文件不是有效的 OOXML/ZIP 文档。');
  const entries = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  let offset = view.getUint32(eocd + 16, true);
  if (entries > ZIP_LIMITS.maxEntries) fail('资料文档条目过多。');
  if (centralSize > ZIP_LIMITS.maxCentralDirectoryBytes) fail('资料文档中央目录过大。');
  if (offset + centralSize > buffer.byteLength) fail('资料文档中央目录损坏。');
  let totalUncompressed = 0;
  const names: string[] = [];
  const entryDetails: ZipInspectionEntry[] = [];
  for (let index = 0; index < entries; index += 1) {
    if (offset + 46 > buffer.byteLength || view.getUint32(offset, true) !== 0x02014b50) fail('资料文档中央目录损坏。');
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const compressed = view.getUint32(offset + 20, true);
    const uncompressed = view.getUint32(offset + 24, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    if ((flags & 0x0001) !== 0) fail('不支持加密的资料文档。');
    if (method !== 0 && method !== 8) fail('资料文档使用了不支持的压缩方式。');
    if (offset + 46 + nameLength > buffer.byteLength) fail('资料文档中央目录损坏。');
    // Local header must precede its data inside the archive (prevents out-of-range reads/decompression).
    if (localHeaderOffset + 30 > buffer.byteLength || view.getUint32(localHeaderOffset, true) !== 0x04034b50) fail('资料文档本地文件头损坏。');
    const name = decodeName(buffer.subarray(offset + 46, offset + 46 + nameLength));
    validateEntryName(name);
    if (uncompressed > ZIP_LIMITS.maxEntryUncompressedBytes) fail('资料文档解压后体积过大。');
    if (uncompressed >= ZIP_LIMITS.ratioCheckMinBytes && (compressed === 0 || uncompressed / compressed > ZIP_LIMITS.maxCompressionRatio)) {
      fail('资料文档压缩比异常，已拒绝解压。');
    }
    totalUncompressed += uncompressed;
    if (totalUncompressed > ZIP_LIMITS.maxTotalUncompressedBytes) fail('资料文档解压后体积过大。');
    names.push(name);
    entryDetails.push({ name, uncompressedSize: uncompressed, compressedSize: compressed, localHeaderOffset, method });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return { entryCount: entries, totalUncompressed, names, entries: entryDetails };
}

/** Extracts one entry's raw compressed bytes via its local file header (no reliance on declared sizes). */
function entryCompressedData(buffer: Uint8Array, entry: ZipInspectionEntry): Uint8Array {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const local = entry.localHeaderOffset;
  const nameLength = view.getUint16(local + 26, true);
  const extraLength = view.getUint16(local + 28, true);
  const start = local + 30 + nameLength + extraLength;
  const end = start + entry.compressedSize;
  if (start >= buffer.byteLength || end > buffer.byteLength || end < start) fail('资料文档条目数据越界。');
  return buffer.subarray(start, end);
}

/**
 * Safely unzips only entries matching `accept` after central-directory validation.
 * Central-directory sizes are untrusted: decompression runs on the raw local-entry
 * bytes (inflateSync/stored) and the actual output length must equal the declared
 * uncompressed size and stay within the per-entry/total caps. A mismatch (including
 * "declared smaller than actual", where fflate's unzipSync would silently truncate)
 * is treated as a corrupt/zip-bomb archive and rejected.
 */
export function unzipOfficeSafe(buffer: Uint8Array, accept: (name: string) => boolean): Unzipped {
  const inspection = inspectZip(buffer);
  const output: Unzipped = {};
  let actualTotal = 0;
  for (const entry of inspection.entries) {
    if (entry.name.endsWith('/') || !accept(entry.name)) continue;
    if (entry.uncompressedSize > ZIP_LIMITS.maxEntryUncompressedBytes) fail('资料文档解压后体积过大。');
    const raw = entryCompressedData(buffer, entry);
    let data: Uint8Array;
    try {
      data = entry.method === 0 ? new Uint8Array(raw) : inflateSync(raw);
    } catch {
      fail('资料文档解压失败。');
    }
    // Enforce the real decompressed length, never the untrusted central-directory declaration.
    if (data.byteLength !== entry.uncompressedSize) fail('资料文档条目大小与声明不一致。');
    actualTotal += data.byteLength;
    if (actualTotal > ZIP_LIMITS.maxTotalUncompressedBytes) fail('资料文档解压后体积过大。');
    output[entry.name] = data;
  }
  return output;
}
