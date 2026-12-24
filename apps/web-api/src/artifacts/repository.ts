import type { Sql } from '../db.js';
import type { LocalBlobStore } from '../storage/blobStore.js';
import { readArtifactPayload } from '../documents/artifacts.js';

export interface ArtifactRow {
  id: string;
  workspace_id: string;
  kind: string;
  schema_version: number;
  note_id: string | null;
  document_id: string | null;
  source_version: string | null;
  payload: unknown;
  blob_sha256: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ArtifactDto {
  id: string;
  kind: string;
  schemaVersion: number;
  noteId: string | null;
  documentId: string | null;
  sourceVersion: string | null;
  createdAt: string;
  updatedAt: string;
  /** True when the payload was externalized to BlobStore. */
  externalized: boolean;
  payload: unknown;
}

/** Phase 7 artifact kinds served to clients (Phase 5 structured_document stays internal). */
export const CLIENT_ARTIFACT_KINDS = ['textbook', 'textbook_chapter', 'progressive_course', 'progressive_page'] as const;

export async function listArtifacts(sql: Sql, workspaceId: string, filters: { noteId?: string; kind?: string }): Promise<ArtifactRow[]> {
  const clauses = ['workspace_id=$1'];
  const params: unknown[] = [workspaceId];
  if (filters.noteId !== undefined) { params.push(filters.noteId); clauses.push(`note_id=$${params.length}`); }
  if (filters.kind !== undefined) { params.push(filters.kind); clauses.push(`kind=$${params.length}`); }
  params.push([...CLIENT_ARTIFACT_KINDS]);
  clauses.push(`kind = ANY($${params.length}::text[])`);
  const result = await sql.query<ArtifactRow>(`SELECT * FROM generated_artifacts WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id`, params);
  return result.rows;
}

export async function getArtifact(sql: Sql, workspaceId: string, id: string): Promise<ArtifactRow | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  const result = await sql.query<ArtifactRow>('SELECT * FROM generated_artifacts WHERE workspace_id=$1 AND id=$2 AND kind = ANY($3::text[])',
    [workspaceId, id, [...CLIENT_ARTIFACT_KINDS]]);
  return result.rows[0] ?? null;
}

/** Converts an artifact row to its client DTO, transparently loading externalized payloads. */
export async function artifactDto(sql: Sql, blobStore: LocalBlobStore, row: ArtifactRow): Promise<ArtifactDto> {
  const payload = row.payload === null || row.payload === undefined
    ? (row.blob_sha256 ? await readArtifactPayload(sql, blobStore, row.id) : null)
    : row.payload;
  return {
    id: row.id, kind: row.kind, schemaVersion: row.schema_version, noteId: row.note_id, documentId: row.document_id,
    sourceVersion: row.source_version, createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
    externalized: row.blob_sha256 !== null, payload,
  };
}

export function isClientArtifactKind(kind: string): boolean { return (CLIENT_ARTIFACT_KINDS as readonly string[]).includes(kind); }
