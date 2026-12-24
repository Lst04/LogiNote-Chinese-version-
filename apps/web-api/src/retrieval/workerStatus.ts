import type { Database } from '../db.js';
import type { EmbeddingService } from './embedding.js';

/** Single-row worker embedding health (id = "embedding"), refreshed by the worker every ~30s. */
export const WORKER_STATUS_ID = 'embedding';
/** API tolerance for slightly stale worker status (seconds). */
export const WORKER_STATUS_MAX_AGE_SECONDS = 120;

export async function publishWorkerStatus(db: Database, embedding: EmbeddingService, embedder: string): Promise<void> {
  await db.query(
    `INSERT INTO worker_status(id, embedding_model, embedding_version, embedding_dim, embedder, available, checked_at)
     VALUES($1,$2,$3,$4,$5,$6,now())
     ON CONFLICT (id) DO UPDATE SET embedding_model=EXCLUDED.embedding_model, embedding_version=EXCLUDED.embedding_version,
       embedding_dim=EXCLUDED.embedding_dim, embedder=EXCLUDED.embedder, available=EXCLUDED.available, checked_at=now()`,
    [WORKER_STATUS_ID, embedding.status.model, embedding.status.version, embedding.status.dim, embedder, embedding.status.available]);
}

export interface WorkerStatusRow {
  embeddingModel: string | null;
  embeddingVersion: string | null;
  embeddingDim: number | null;
  embedder: string | null;
  available: boolean;
  checkedAt: string | null;
  stale: boolean;
}

/** Reads worker-published model health; a missing/stale row counts as unavailable. */
export async function readWorkerStatus(db: Database): Promise<WorkerStatusRow> {
  const result = await db.query<{ embedding_model: string; embedding_version: string; embedding_dim: number; embedder: string; available: boolean; checked_at: Date; age_seconds: number }>(
    `SELECT embedding_model, embedding_version, embedding_dim, embedder, available, checked_at,
            EXTRACT(EPOCH FROM (now() - checked_at)) AS age_seconds
       FROM worker_status WHERE id=$1`, [WORKER_STATUS_ID]);
  const row = result.rows[0];
  if (!row) {
    return { embeddingModel: null, embeddingVersion: null, embeddingDim: null, embedder: null, available: false, checkedAt: null, stale: true };
  }
  const stale = Number(row.age_seconds) > WORKER_STATUS_MAX_AGE_SECONDS;
  return {
    embeddingModel: row.embedding_model, embeddingVersion: row.embedding_version, embeddingDim: row.embedding_dim,
    embedder: row.embedder, available: Boolean(row.available) && !stale,
    checkedAt: new Date(row.checked_at).toISOString(), stale,
  };
}
