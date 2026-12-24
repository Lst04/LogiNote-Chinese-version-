import type { Sql } from '../db.js';
import { readArtifactPayload, findArtifactRow } from '../documents/artifacts.js';
import type { LocalBlobStore } from '../storage/blobStore.js';
import type { StructuredDocument } from '../shared/retrieval/types.js';

export interface TextbookSourcePacket { sourceId: string; title: string; text: string; locator?: string; documentId?: string; version?: string }

/** Max characters of a document excerpt passed to a workflow call (cost/context bound). */
export const SOURCE_TEXT_MAX = 6000;

/**
 * Builds bounded source packets from the caller's selected documents using their
 * structured_document artifacts (parse output). Never reads user-local paths and
 * never fetches network evidence. Documents must belong to the workspace.
 */
export async function buildTextbookSources(sql: Sql, blobStore: LocalBlobStore, workspaceId: string, documentIds: string[]): Promise<TextbookSourcePacket[]> {
  const sources: TextbookSourcePacket[] = [];
  const ids = [...new Set(documentIds)].slice(0, 8);
  for (const documentId of ids) {
    const doc = await sql.query<{ id: string; title: string; sha256: string }>(
      `SELECT d.id, d.title, f.sha256 FROM documents d JOIN files f ON f.id=d.file_id
        WHERE d.workspace_id=$1 AND d.id=$2 AND d.deleted_at IS NULL`, [workspaceId, documentId]);
    const row = doc.rows[0];
    if (!row) continue;
    const artifact = await findArtifactRow(sql, { workspaceId, kind: 'structured_document', documentId: row.id, sourceVersion: row.sha256 });
    let text = '';
    if (artifact) {
      try {
        const payload = await readArtifactPayload(sql, blobStore, artifact.id) as StructuredDocument | null;
        text = String(payload?.normalizedText ?? '');
      } catch { text = ''; }
    }
    if (!text.trim()) continue;
    sources.push({
      sourceId: `doc-${row.id}`,
      title: row.title,
      text: text.slice(0, SOURCE_TEXT_MAX),
      locator: `document:${row.id}`,
      documentId: row.id,
      version: row.sha256,
    });
  }
  return sources;
}
