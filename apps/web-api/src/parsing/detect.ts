import path from 'node:path';
import { ApiError } from '../errors.js';

export type UploadFileType = 'txt' | 'md' | 'pdf' | 'docx' | 'pptx';

export interface UploadTypeRule {
  fileType: UploadFileType;
  extension: string;
  mimeType: string;
  indexable: boolean;
}

/** Phase 5 upload whitelist: only indexable types with a server-side parser. */
const RULES: Record<string, UploadTypeRule> = {
  '.txt': { fileType: 'txt', extension: '.txt', mimeType: 'text/plain; charset=utf-8', indexable: true },
  '.md': { fileType: 'md', extension: '.md', mimeType: 'text/markdown; charset=utf-8', indexable: true },
  '.markdown': { fileType: 'md', extension: '.markdown', mimeType: 'text/markdown; charset=utf-8', indexable: true },
  '.pdf': { fileType: 'pdf', extension: '.pdf', mimeType: 'application/pdf', indexable: true },
  '.docx': { fileType: 'docx', extension: '.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', indexable: true },
  '.pptx': { fileType: 'pptx', extension: '.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', indexable: true },
};

export const SUPPORTED_UPLOAD_TYPES: readonly UploadFileType[] = ['txt', 'md', 'pdf', 'docx', 'pptx'];

/** Server-owned MIME map for content downloads (never serve HTML/SVG/executables as active content). */
export const SAFE_CONTENT_TYPES: Record<string, string> = {
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  pdf: 'application/pdf',
  docx: RULES['.docx'].mimeType,
  pptx: RULES['.pptx'].mimeType,
};

/**
 * Strips directories/control characters from a client filename and enforces a
 * portable length bound. Returns null when nothing usable remains.
 */
export function sanitizeFilename(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') return null;
  let name = raw.replace(/\\/g, '/');
  name = name.split('/').pop() ?? '';
  name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!name || name === '.' || name === '..') return null;
  if (name.length > 255) {
    const ext = path.extname(name).slice(0, 16);
    name = name.slice(0, Math.max(1, 255 - ext.length)) + ext;
  }
  return name;
}

/** Checks the leading bytes for a text-like file (no NUL/control bytes besides tab/newline/CR). */
export function looksLikeText(head: Buffer): boolean {
  for (const byte of head) {
    if (byte === 0) return false;
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c) return false;
    if (byte === 0x7f) return false;
  }
  return true;
}

function isZipMagic(head: Buffer): boolean {
  return head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
}

function isPdfMagic(head: Buffer): boolean {
  return head.subarray(0, 1024).includes(Buffer.from('%PDF-'));
}

/**
 * Detects an upload's server-side file type from extension + magic bytes.
 * Client Content-Type is never trusted. Returns null for unsupported/forged files.
 */
export function detectUploadType(filename: string, head: Buffer): UploadTypeRule | null {
  const extension = path.extname(filename).toLocaleLowerCase();
  const rule = RULES[extension];
  if (!rule) return null;
  if (rule.fileType === 'txt' || rule.fileType === 'md') return looksLikeText(head) ? rule : null;
  if (rule.fileType === 'pdf') return isPdfMagic(head) ? rule : null;
  if (rule.fileType === 'docx' || rule.fileType === 'pptx') return isZipMagic(head) ? rule : null;
  return null;
}

export function unsupportedUploadError(): ApiError {
  return new ApiError(415, 'unsupported_media_type', '不支持的资料类型；当前仅支持 TXT、Markdown、PDF、DOCX、PPTX。');
}

export function contentTypeForFileType(fileType: string): string {
  return SAFE_CONTENT_TYPES[fileType] ?? 'application/octet-stream';
}
