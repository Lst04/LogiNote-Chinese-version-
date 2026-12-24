import type { Database } from '../db.js';
import type { LocalBlobStore } from '../storage/blobStore.js';
import { EMBEDDING_DIM } from '../shared/retrieval/model.js';
import { chunkStructuredDocument, type SemanticChunk } from '../shared/retrieval/chunking.js';
import type { StructuredDocument } from '../shared/retrieval/types.js';
import { findArtifactRow, readArtifactPayload } from '../documents/artifacts.js';

export const DOCUMENT_INDEX_KIND = 'document.index';
export const NOTE_INDEX_KIND = 'note.index';
export const DOCUMENT_INDEX_RETRY_LIMIT = 2;
const STRUCTURED_KIND = 'structured_document';

export function documentIndexQueueOptions(parseTimeoutMs: number): { retryLimit: number; retryDelay: number; retryBackoff: boolean; expireInSeconds: number } {
  return {
    retryLimit: DOCUMENT_INDEX_RETRY_LIMIT,
    retryDelay: 1,
    retryBackoff: false,
    expireInSeconds: Math.max(300, Math.ceil((parseTimeoutMs * 2) / 1000) + 60),
  };
}

function vectorLiteral(values: number[]): string {
  return `[${values.join(',')}]`;
}

/** Builds chunk rows for a structured document with locator info (text offsets + source locator). */
export function buildDocumentChunkRows(document: StructuredDocument): Array<{
  chunkIndex: number; text: string; sectionPath: string;
  locator: { kind: 'text'; charStart: number; charEnd: number; blockIds: string[]; sourceLocator?: unknown };
}> {
  const chunks = chunkStructuredDocument(document);
  return chunks.map((chunk: SemanticChunk, chunkIndex: number) => {
    const blockIds = document.blocks
      .filter(block => block.textEnd > chunk.textStart && block.textStart < chunk.textEnd)
      .map(block => block.id).slice(0, 50);
    const sourceLocator = document.blocks.find(block => block.textEnd > chunk.textStart && block.textStart < chunk.textEnd)?.locator;
    return {
      chunkIndex,
      text: chunk.content,
      sectionPath: chunk.sectionPath,
      locator: {
        kind: 'text' as const, charStart: chunk.textStart, charEnd: chunk.textEnd, blockIds,
        ...(sourceLocator ? { sourceLocator } : {}),
      },
    };
  });
}

export interface IndexChunkInput {
  documentId: string;
  chunks: Array<{ chunkIndex: number; text: string; sectionPath: string; locator: Record<string, unknown> }>;
  model: string;
  version: string;
  dim: number;
  sourceVersion: string;
  embeddings: number[][];
}

/** Atomically replaces all chunks for one document/source version (old versions deleted first). */
export async function replaceDocumentChunks(db: Database, workspaceId: string, input: IndexChunkInput): Promise<number> {
  if (input.embeddings.length !== input.chunks.length) throw new Error('chunk/embedding count mismatch');
  return db.transaction(async sql => {
    await sql.query('DELETE FROM document_chunks WHERE workspace_id=$1 AND document_id=$2', [workspaceId, input.documentId]);
    let inserted = 0;
    for (const [index, chunk] of input.chunks.entries()) {
      const embedding = input.embeddings[index];
      if (embedding.length !== EMBEDDING_DIM) throw new Error('embedding dimension mismatch');
      await sql.query(
        `INSERT INTO document_chunks(workspace_id, document_id, chunk_index, text_content, section_path, locator,
           embedding, embedding_model, embedding_version, embedding_dim, source_version)
         VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::vector,$8,$9,$10,$11)
         ON CONFLICT (workspace_id, document_id, source_version, chunk_index) DO NOTHING`,
        [workspaceId, input.documentId, chunk.chunkIndex, chunk.text, chunk.sectionPath, JSON.stringify(chunk.locator),
          vectorLiteral(embedding), input.model, input.version, input.dim, input.sourceVersion]);
      inserted += 1;
    }
    return inserted;
  });
}

export async function deleteDocumentChunks(db: Database, workspaceId: string, documentId: string, sourceVersion?: string): Promise<number> {
  const result = sourceVersion === undefined
    ? await db.query('DELETE FROM document_chunks WHERE workspace_id=$1 AND document_id=$2', [workspaceId, documentId])
    : await db.query('DELETE FROM document_chunks WHERE workspace_id=$1 AND document_id=$2 AND source_version=$3', [workspaceId, documentId, sourceVersion]);
  return result.rowCount ?? 0;
}

/** True when the document's current source version is already indexed with the current model/version. */
export async function documentIndexed(db: Database, workspaceId: string, documentId: string, sourceVersion: string, model: string, version: string): Promise<boolean> {
  const result = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM document_chunks
     WHERE workspace_id=$1 AND document_id=$2 AND source_version=$3 AND embedding_model=$4 AND embedding_version=$5`,
    [workspaceId, documentId, sourceVersion, model, version]);
  return Number(result.rows[0]?.n ?? 0) > 0;
}

export async function noteIndexed(db: Database, workspaceId: string, noteId: string, sourceVersion: string, model: string, version: string): Promise<boolean> {
  const result = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM note_chunks
     WHERE workspace_id=$1 AND note_id=$2 AND source_version=$3 AND embedding_model=$4 AND embedding_version=$5`,
    [workspaceId, noteId, sourceVersion, model, version]);
  return Number(result.rows[0]?.n ?? 0) > 0;
}

/** Loads the structured artifact payload (JSONB or externalized blob) for a document source version. */
export async function loadStructuredDocument(db: Database, blobStore: LocalBlobStore, workspaceId: string, documentId: string, sourceVersion: string): Promise<StructuredDocument | null> {
  const artifact = await findArtifactRow(db, { workspaceId, kind: STRUCTURED_KIND, documentId, sourceVersion });
  if (!artifact) return null;
  const payload = await readArtifactPayload(db, blobStore, artifact.id);
  if (!payload || typeof payload !== 'object') return null;
  return payload as StructuredDocument;
}
