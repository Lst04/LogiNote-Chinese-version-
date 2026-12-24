import type { Database } from '../db.js';
import { buildSearchSnippet } from '../shared/retrieval/snippet.js';

export type SearchScope = 'documents' | 'notes' | 'all';

export interface SearchRequest {
  workspaceId: string;
  query: string;
  scope: SearchScope;
  documentIds?: string[];
  noteIds?: string[];
  limit?: number;
}

export interface SearchResultItem {
  kind: 'document' | 'note';
  documentId?: string;
  noteId?: string;
  chunkId: string;
  chunkIndex: number;
  title: string | null;
  text: string;
  snippet: string;
  snippetHitStart?: number;
  score: number;
  semanticScore: number;
  keywordScore: number;
  sectionPath: string;
  locator: unknown;
  sourceVersion: string;
}

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
/** Keyword channel weight in the fusion (semantic similarity occupies 1 - weight). */
const KEYWORD_WEIGHT = 0.25;

function vectorLiteral(values: number[]): string {
  return `[${values.join(',')}]`;
}

/** Cosine similarity from pgvector's cosine distance (<=>), clamped to [0,1] for scoring. */
function semanticFromDistance(distance: number): number {
  const similarity = 1 - Number(distance);
  if (!Number.isFinite(similarity)) return 0;
  return Math.max(0, Math.min(1, similarity));
}

interface ChunkRow {
  chunk_id: string;
  chunk_index: number;
  text_content: string;
  section_path: string;
  locator: unknown;
  source_version: string;
  document_id?: string;
  note_id?: string;
  title: string | null;
  distance: number;
  keyword_score: number;
}

async function searchDocuments(db: Database, input: SearchRequest, queryVector: number[], model: { model: string; version: string }): Promise<SearchResultItem[]> {
  if (input.documentIds && input.documentIds.length === 0) return [];
  const result = await db.query<ChunkRow>(
    `SELECT c.id::text AS chunk_id, c.chunk_index, c.text_content, c.section_path, c.locator, c.source_version,
            c.document_id, d.title,
            (c.embedding <=> $2::vector) AS distance,
            similarity(c.text_content, $3) AS keyword_score
       FROM document_chunks c
       JOIN documents d ON d.workspace_id = c.workspace_id AND d.id = c.document_id
      WHERE c.workspace_id=$1
        AND c.embedding_model=$4 AND c.embedding_version=$5
        AND d.deleted_at IS NULL
        AND ($6::text[] IS NULL OR c.document_id = ANY($6::text[]))
      ORDER BY (c.embedding <=> $2::vector) ASC
      LIMIT $7`,
    [input.workspaceId, vectorLiteral(queryVector), input.query, model.model, model.version,
      input.documentIds ?? null,
      Math.max(MAX_LIMIT * 3, MAX_LIMIT)]);
  return result.rows.map(row => {
    const semanticScore = semanticFromDistance(row.distance);
    const keywordScore = Math.max(0, Math.min(1, Number(row.keyword_score) || 0));
    const score = (1 - KEYWORD_WEIGHT) * semanticScore + KEYWORD_WEIGHT * keywordScore;
    const snippet = buildSearchSnippet(row.text_content, input.query);
    return {
      kind: 'document' as const,
      documentId: row.document_id,
      chunkId: row.chunk_id,
      chunkIndex: row.chunk_index,
      title: row.title,
      text: row.text_content,
      snippet: snippet.text,
      ...(snippet.hitStart !== undefined ? { snippetHitStart: snippet.hitStart } : {}),
      score, semanticScore, keywordScore,
      sectionPath: row.section_path,
      locator: row.locator,
      sourceVersion: row.source_version,
    };
  });
}

async function searchNotes(db: Database, input: SearchRequest, queryVector: number[], model: { model: string; version: string }): Promise<SearchResultItem[]> {
  if (input.noteIds && input.noteIds.length === 0) return [];
  const result = await db.query<ChunkRow>(
    `SELECT c.id::text AS chunk_id, c.chunk_index, c.text_content, c.section_path, c.locator, c.source_version,
            c.note_id, n.title,
            (c.embedding <=> $2::vector) AS distance,
            similarity(c.text_content, $3) AS keyword_score
       FROM note_chunks c
       JOIN notes n ON n.workspace_id = c.workspace_id AND n.id = c.note_id
      WHERE c.workspace_id=$1
        AND c.embedding_model=$4 AND c.embedding_version=$5
        AND n.deleted_at IS NULL
        AND ($6::text[] IS NULL OR c.note_id = ANY($6::text[]))
      ORDER BY (c.embedding <=> $2::vector) ASC
      LIMIT $7`,
    [input.workspaceId, vectorLiteral(queryVector), input.query, model.model, model.version,
      input.noteIds ?? null,
      Math.max(MAX_LIMIT * 3, MAX_LIMIT)]);
  return result.rows.map(row => {
    const semanticScore = semanticFromDistance(row.distance);
    const keywordScore = Math.max(0, Math.min(1, Number(row.keyword_score) || 0));
    const score = (1 - KEYWORD_WEIGHT) * semanticScore + KEYWORD_WEIGHT * keywordScore;
    const snippet = buildSearchSnippet(row.text_content, input.query);
    return {
      kind: 'note' as const,
      noteId: row.note_id,
      chunkId: row.chunk_id,
      chunkIndex: row.chunk_index,
      title: row.title,
      text: row.text_content,
      snippet: snippet.text,
      ...(snippet.hitStart !== undefined ? { snippetHitStart: snippet.hitStart } : {}),
      score, semanticScore, keywordScore,
      sectionPath: row.section_path,
      locator: row.locator,
      sourceVersion: row.source_version,
    };
  });
}

export interface SearchOutcome { results: SearchResultItem[]; total: number }

/**
 * Hybrid retrieval over the caller's workspace: cosine vector similarity plus
 * pg_trgm keyword similarity, fused by a weighted sum (semantic 0.75 / keyword
 * 0.25). The caller supplies the query vector + model/version produced by the
 * worker (or the fake in-process embedder for tests); rows from other embedding
 * versions are ignored (rebuild required).
 */
export async function searchWorkspace(db: Database, input: SearchRequest & { queryVector: number[]; embeddingModel: string; embeddingVersion: string }): Promise<SearchOutcome> {
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.round(input.limit ?? DEFAULT_LIMIT)));
  const query = input.query.trim();
  if (!query) return { results: [], total: 0 };
  const model = { model: input.embeddingModel, version: input.embeddingVersion };
  const queryVector = input.queryVector;
  const parts: SearchResultItem[] = [];
  if (input.scope === 'documents' || input.scope === 'all') parts.push(...await searchDocuments(db, input, queryVector, model));
  if (input.scope === 'notes' || input.scope === 'all') parts.push(...await searchNotes(db, input, queryVector, model));
  const sorted = parts
    .filter(item => item.score > 0)
    .sort((left, right) => right.score - left.score || (left.kind === right.kind ? 0 : left.kind === 'document' ? -1 : 1));
  return { results: sorted.slice(0, limit), total: sorted.length };
}

