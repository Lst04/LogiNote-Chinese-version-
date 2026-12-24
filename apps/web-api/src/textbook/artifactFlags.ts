import type { Database } from '../db.js';
import type { LocalBlobStore } from '../storage/blobStore.js';
import { readArtifactPayload } from '../documents/artifacts.js';

/**
 * Merges write-back flags into an artifact payload, including externalized (>256 KiB) payloads
 * stored in BlobStore: the blob JSON is rewritten with the flags and the row's blob_sha256 is
 * updated so the artifact DTO reflects the current pending state. Best-effort (never throws).
 */
export async function patchArtifactPayloadFlags(
  db: Database, blobStore: LocalBlobStore, artifactId: string,
  flags: { writeBackPending: boolean; hasPendingReference: boolean },
): Promise<void> {
  try {
    const row = (await db.query<{ payload: unknown; blob_sha256: string | null }>(
      'SELECT payload, blob_sha256 FROM generated_artifacts WHERE id=$1', [artifactId])).rows[0];
    if (!row) return;
    if (row.payload !== null && row.payload !== undefined) {
      await db.query(
        `UPDATE generated_artifacts SET payload = payload || $2::jsonb, updated_at=now() WHERE id=$1 AND payload IS NOT NULL`,
        [artifactId, JSON.stringify(flags)]);
      return;
    }
    if (!row.blob_sha256) return;
    const payload = await readArtifactPayload(db, blobStore, artifactId) as Record<string, unknown> | null;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const next = { ...payload, ...flags };
    const blob = await blobStore.put(Buffer.from(JSON.stringify(next), 'utf8'));
    await db.query(
      'UPDATE generated_artifacts SET blob_sha256=$2, updated_at=now() WHERE id=$1 AND blob_sha256 IS NOT NULL',
      [artifactId, blob.sha256]);
  } catch { /* flags are advisory; never fail the operation that produced the artifact */ }
}
