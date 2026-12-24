import { fileHash, sourceFileHash, readSourceText, sourcePath, type SourceTree, type SourceFile } from '../source.js';
import { skipRuleFor } from '../safety.js';
import type { ImportReport } from '../report.js';
import type { LocalBlobStore } from '../../storage/blobStore.js';
import { detectUploadType, sanitizeFilename } from '../../parsing/detect.js';

export interface ManifestRow {
  id: string; fileName: string; category?: string; fileType?: string; extension?: string; indexable?: boolean; size?: number;
  status?: string; parseStatus?: string; parseError?: string; parsedAt?: string; sourceUrl?: string; chunkCount?: number;
  totalChars?: number; uploadAt?: string; projectNoteIds?: unknown; needsReindex?: boolean; [key: string]: unknown;
}
export interface PlannedDocument {
  id: string; fileName: string; category: string; fileType: string; mimeType: string; size: number; sha256: string;
  sourceRelative: string; bindings: string[]; status: 'queued'; uploadAt?: string;
  /** Desktop `rag-index/structured-<id>.json` usable as the parsed body (seeded keyed by document sha256). */
  structuredRelative?: string;
}
export interface PlannedArtifact {
  kind: string; schemaVersion: number; noteId?: string; documentId?: string; sourceVersion?: string; sourceLabel: string;
  payload?: unknown; blob?: { sha256: string; size: number };
}

export interface DocumentsPlan {
  documents: PlannedDocument[];
  bindings: Array<{ documentId: string; noteIds: string[] }>;
  artifacts: PlannedArtifact[];
  counts: { count: number; totalBytes: number; hashMismatch: number; missingOriginal: number };
  rag: { rebuildable: number; preservedArtifacts: number; unknownFiles: number };
  unknownRagFiles: string[];
  /** Manifest ids whose original file is missing on disk (not imported; reported). */
  missingOriginals: string[];
  /** Manifest ids whose bytes changed between scan and plan (hash mismatch; skipped). */
  hashMismatches: string[];
  /** Manifest ids whose original is not a supported server file type (not imported; original is still preserved as a blob artifact). */
  unsupportedOriginals: string[];
}

const MAX_DOCUMENT_BYTES = 512 * 1024 * 1024;

/** rag-index files that are expensive results worth preserving instead of rebuilding. */
const RAG_ARTIFACT_PATTERNS: Array<{ pattern: RegExp; kind: string; schemaVersion: number }> = [
  { pattern: /^rag-index\/structured-[^/]*\.json$/, kind: 'structured_document', schemaVersion: 1 },
  { pattern: /^rag-index\/knowledge-settings\.json$/, kind: 'knowledge_settings', schemaVersion: 1 },
  { pattern: /^rag-index\/knowledge-job-[^/]*\.json$/, kind: 'knowledge_job', schemaVersion: 1 },
  { pattern: /^rag-index\/knowledge-[^/]*\.json$/, kind: 'knowledge_extraction', schemaVersion: 1 },
  { pattern: /^rag-index\/entity-catalog\.json$/, kind: 'entity_catalog', schemaVersion: 1 },
  { pattern: /^rag-index\/argument-graph-v5-[^/]*\.json$/, kind: 'document_argument_v5', schemaVersion: 1 },
  { pattern: /^rag-index\/argument-graph-[^/]*\.json$/, kind: 'document_graph', schemaVersion: 1 },
  { pattern: /^rag-index\/argument-rebuild-[^/]*\.json$/, kind: 'argument_rebuild', schemaVersion: 1 },
  { pattern: /^rag-index\/entity-graph-[^/]*\.json$/, kind: 'entity_graph', schemaVersion: 1 },
  { pattern: /^rag-index\/argument-response-v5-[^/]*\.json$/, kind: 'argument_response_v5', schemaVersion: 1 },
  { pattern: /^rag-index\/flow-review-arguments\.json$/, kind: 'flow_review_arguments', schemaVersion: 1 },
  { pattern: /^cognition-materials\/flow-review-arguments\.json$/, kind: 'flow_review_arguments', schemaVersion: 1 },
  { pattern: /^rag-index\/.+\.json$/, kind: 'imported_rag_file', schemaVersion: 1 },
];

/** Derivable indexes: never imported as authority; rebuilt through document.index / note.index jobs. */
export function isRebuildableRagFile(relative: string): boolean {
  return /^rag-index\/chunks-[^/]*\.json$/.test(relative)
    || relative === 'note-embeddings.json' || relative === 'textbook-reference-embeddings.json'
    || /^rag-index\/argument-graph-v5-[^/]*\.archive-[^/]*\.json$/.test(relative);
}

function documentIdFromRagFile(relative: string): string | undefined {
  const name = relative.slice(relative.indexOf('/') + 1);
  const patterns = [/^(?:structured|chunks)-(.+)\.json$/, /^argument-graph-v5-(.+)\.json$/, /^argument-graph-(.+)\.json$/,
    /^entity-graph-(.+)\.json$/, /^argument-rebuild-(.+)\.json$/, /^knowledge-shard-(.+)\.json$/, /^knowledge-(?!settings|job)(.+)\.json$/];
  for (const pattern of patterns) {
    const match = pattern.exec(name);
    if (match?.[1] && match[1].length <= 300) return match[1];
  }
  return undefined;
}

/**
 * Plans document originals (hashed + copied into BlobStore at apply time), manifest rows and
 * bindings from `rag-index/manifest.json`, and preserves expensive rag results as versioned
 * artifacts. Chunks/vector files are counted as rebuildable and never imported as authority.
 * Hashes reuse the read-only scan (no second source read).
 */
export async function planDocuments(tree: SourceTree, options: { now: string }, blobStore?: LocalBlobStore): Promise<DocumentsPlan> {
  const plan: DocumentsPlan = {
    documents: [], bindings: [], artifacts: [],
    counts: { count: 0, totalBytes: 0, hashMismatch: 0, missingOriginal: 0 },
    rag: { rebuildable: 0, preservedArtifacts: 0, unknownFiles: 0 }, unknownRagFiles: [], missingOriginals: [], hashMismatches: [], unsupportedOriginals: [],
  };
  const { readSourceText, sourceHas } = await import('../source.js');
  let manifest: ManifestRow[] = [];
  if (sourceHas(tree, 'rag-index/manifest.json')) {
    try {
      const parsed = JSON.parse(await readSourceText(tree, 'rag-index/manifest.json'));
      const rowsOf = (value: unknown): ManifestRow[] => Array.isArray(value)
        ? value.filter((row): row is ManifestRow => Boolean(row) && typeof row === 'object'
          && typeof (row as ManifestRow).id === 'string' && typeof (row as ManifestRow).fileName === 'string'
          && (row as ManifestRow).id!.length <= 300 && (row as ManifestRow).fileName!.length <= 255)
        : [];
      if (Array.isArray(parsed)) manifest = rowsOf(parsed);
      else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { documents?: unknown[] }).documents)) {
        manifest = rowsOf((parsed as { documents: unknown[] }).documents);
      }
      if (manifest.length > 20_000) manifest = manifest.slice(0, 20_000);
    } catch { plan.unknownRagFiles.push('manifest.json'); }
  }
  const documentFiles = tree.files.filter(file => file.relative.startsWith('documents/') && !skipRuleFor(file.relative));
  const seenIds = new Set<string>();
  for (const row of manifest) {
    if (seenIds.has(row.id)) continue;
    seenIds.add(row.id);
    const sourceRelative = findOriginal(documentFiles, row.id);
    if (!sourceRelative) {
      plan.counts.missingOriginal += 1;
      if (plan.missingOriginals.length < 500) plan.missingOriginals.push(row.id);
      continue;
    }
    const file = tree.files.find(item => item.relative === sourceRelative)!;
    if (file.size > MAX_DOCUMENT_BYTES) { plan.counts.missingOriginal += 1; continue; }
    const sha256 = await sourceFileHash(tree, sourceRelative);
    const verified = await verifyReadable(file.absolute, sha256);
    if (!verified) {
      plan.counts.hashMismatch += 1;
      if (plan.hashMismatches.length < 500) plan.hashMismatches.push(row.id);
      continue;
    }
    const filename = sanitizeFilename(row.fileName) ?? sanitizeFilename(sourceRelative.slice('documents/'.length)) ?? 'document';
    const type = detectUploadType(filename, await readHead(file.absolute));
    if (!type) {
      // Desktop-only formats have no server parser: preserve the original bytes/listing as artifacts, never fake a document row.
      plan.unsupportedOriginals.push(row.id);
      plan.artifacts.push({ kind: 'desktop_document_original', schemaVersion: 1, sourceLabel: sourceRelative, blob: { sha256, size: file.size } });
      continue;
    }
    void blobStore; // blob writes happen at apply time (planning must stay read-only)
    plan.documents.push({
      id: row.id,
      structuredRelative: await usableStructuredFile(tree, row.id),
      fileName: filename,
      category: typeof row.category === 'string' ? row.category.slice(0, 120) : '',
      fileType: type.fileType,
      mimeType: type.mimeType,
      size: file.size, sha256, sourceRelative, bindings: [], status: 'queued',
      uploadAt: typeof row.uploadAt === 'string' && Number.isFinite(Date.parse(row.uploadAt)) ? row.uploadAt : undefined,
    });
    plan.counts.count += 1;
    plan.counts.totalBytes += file.size;
    // Manifest-declared project bindings (desktop keeps these on the uploaded document row).
    const declared: unknown = Array.isArray(row.projectNoteIds) ? row.projectNoteIds
      : Array.isArray(row.projectIds) ? row.projectIds : undefined;
    if (Array.isArray(declared)) {
      const noteIds = declared.filter((value): value is string => typeof value === 'string' && value.length <= 300);
      if (noteIds.length) plan.bindings.push({ documentId: row.id, noteIds });
    }
  }
  // Preserve expensive structured/extraction results as artifacts (versioned, never dropped).
  // Structured bodies that are seeded keyed by document sha256 (usableStructuredFile) are not
  // duplicated here: the seeded artifact is the authoritative parse output for that document.
  const seededStructured = new Set(plan.documents.map(document => document.structuredRelative).filter((value): value is string => Boolean(value)));
  for (const file of tree.files) {
    if (skipRuleFor(file.relative)) continue;
    if (isRebuildableRagFile(file.relative)) { plan.rag.rebuildable += 1; continue; }
    if (!file.relative.startsWith('rag-index/') && !file.relative.startsWith('cognition-materials/')) continue;
    if (file.relative === 'rag-index/manifest.json') continue;
    if (!file.relative.endsWith('.json')) continue; // non-JSON index intermediates are regenerated from source; counted below
    if (seededStructured.has(file.relative)) continue;
    const matched = RAG_ARTIFACT_PATTERNS.find(({ pattern }) => pattern.test(file.relative));
    if (!matched) continue;
    const documentId = documentIdFromRagFile(file.relative);
    const sha256 = await sourceFileHash(tree, file.relative);
    const knownDocument = documentId !== undefined && plan.documents.some(document => document.id === documentId);
    plan.artifacts.push({
      kind: matched.kind, schemaVersion: matched.schemaVersion, sourceLabel: file.relative,
      ...(knownDocument ? { documentId } : {}),
      sourceVersion: `import:${file.relative}:${sha256}`.slice(0, 300),
      blob: { sha256, size: file.size },
    });
    plan.rag.preservedArtifacts += 1;
    if (matched.kind === 'imported_rag_file') {
      plan.rag.unknownFiles += 1;
      if (plan.unknownRagFiles.length < 100) plan.unknownRagFiles.push(file.relative.slice(file.relative.indexOf('/') + 1).slice(0, 200));
    }
  }
  // Non-JSON files under rag-index (web snapshots/intermediates) are regenerated from source; count them.
  const rebuildableNonJson = tree.files.filter(file => file.relative.startsWith('rag-index/') && !file.relative.endsWith('.json')
    && (file.relative !== 'rag-index/manifest.json') && !skipRuleFor(file.relative)).length;
  plan.rag.rebuildable += rebuildableNonJson;
  plan.bindings = dedupeBindings(plan.bindings);
  return plan;
}

function dedupeBindings(bindings: Array<{ documentId: string; noteIds: string[] }>): Array<{ documentId: string; noteIds: string[] }> {
  const byDocument = new Map<string, Set<string>>();
  for (const binding of bindings) {
    if (!byDocument.has(binding.documentId)) byDocument.set(binding.documentId, new Set());
    for (const noteId of binding.noteIds) byDocument.get(binding.documentId)!.add(noteId);
  }
  return [...byDocument.entries()].map(([documentId, noteIds]) => ({ documentId, noteIds: [...noteIds] }));
}

/** Desktop stores originals as `<documents>/<docId><extension>`; never trust a manifest path component. */
function findOriginal(files: SourceFile[], documentId: string, fileName?: string): string | undefined {
  if (!documentId || documentId.length > 300 || /[\\/]/u.test(documentId)) return undefined;
  for (const file of files) {
    const base = file.relative.slice('documents/'.length);
    if (base === documentId) return file.relative;
    const withoutExtension = base.slice(0, base.lastIndexOf('.'));
    if (withoutExtension === documentId) return file.relative;
  }
  void fileName;
  return undefined;
}

/** Validates a desktop structured-extraction file for direct seeding (cheap shape check only). */
async function usableStructuredFile(tree: SourceTree, documentId: string): Promise<string | undefined> {
  const relative = `rag-index/structured-${documentId}.json`;
  const file = tree.files.find(item => item.relative === relative);
  if (!file || file.size > 64 * 1024 * 1024) return undefined;
  try {
    const parsed = JSON.parse(await readSourceText(tree, relative)) as { schemaVersion?: unknown; normalizedText?: unknown; blocks?: unknown };
    return parsed && typeof parsed === 'object' && parsed.schemaVersion === 1
      && typeof parsed.normalizedText === 'string' && Array.isArray(parsed.blocks) ? relative : undefined;
  } catch { return undefined; }
}

async function readHead(absolute: string, length = 1024): Promise<Buffer> {
  const { open } = await import('node:fs/promises');
  const handle = await open(absolute, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

async function verifyReadable(absolute: string, expectedSha256: string): Promise<boolean> {
  try {
    const info = await import('node:fs/promises').then(fs => fs.lstat(absolute));
    if (!info.isFile() || info.isSymbolicLink()) return false;
    return (await fileHash(absolute)) === expectedSha256;
  } catch { return false; }
}

export { sourcePath, fileHash };
