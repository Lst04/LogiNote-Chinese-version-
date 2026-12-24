import { createHash } from 'node:crypto';
import type { ApiConfig } from '../config.js';
import type { Database } from '../db.js';
import type { JobData, JobService } from '../jobs/jobService.js';
import type { LocalBlobStore } from '../storage/blobStore.js';
import type { SafeLogger } from '../log.js';
import type { EmbeddingService } from './embedding.js';
import { EMBED_QUERY_KIND } from './queryEmbedding.js';
import { getDocument } from '../documents/repository.js';
import { buildDocumentChunkRows, documentIndexed, DOCUMENT_INDEX_KIND, NOTE_INDEX_KIND, noteIndexed, loadStructuredDocument, replaceDocumentChunks } from './indexService.js';
import { buildTextStructuredDocument } from '../parsing/structuredDocument.js';

export interface RetrievalWorkerDeps {
  db: Database;
  blobStore: LocalBlobStore;
  jobs: JobService;
  config: ApiConfig;
  embedding: EmbeddingService;
  log?: SafeLogger;
  cancelPollMs?: number;
}

const SAFE_INDEX_ERROR = '索引构建失败，请稍后重试。';
const SAFE_MODEL_ERROR = '嵌入模型尚未预置，暂时无法建立索引。';
const MAX_EMBED_INPUT_CHARS = 8_000;

async function embedBatches(embedding: EmbeddingService, texts: string[], batchSize: number, isCancelled: () => Promise<boolean>): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += batchSize) {
    if (await isCancelled()) throw new IndexCancelledError();
    const batch = texts.slice(start, start + batchSize).map(text => text.slice(0, MAX_EMBED_INPUT_CHARS));
    vectors.push(...await embedding.embed(batch));
  }
  return vectors;
}

class IndexCancelledError extends Error { constructor() { super('index cancelled'); this.name = 'IndexCancelledError'; } }
class EmbeddingFailureError extends Error { constructor() { super(SAFE_MODEL_ERROR); this.name = 'EmbeddingFailureError'; } }

/**
 * Note chunk source version: a server-side content hash of the indexed fields (title +
 * content + note type + links), NOT the client-supplied updatedAt. A delta that changes
 * content with the same/older updatedAt still produces a new source version, so stale
 * chunks are replaced instead of skipped.
 */
export function noteSourceVersion(note: {
  title: string; content: string; noteType: string; data?: Record<string, unknown> | null;
}): string {
  const links = Array.isArray(note.data?.links) ? note.data?.links : [];
  return createHash('sha256')
    .update(JSON.stringify([note.title, note.content, note.noteType, links]), 'utf8')
    .digest('hex');
}

export async function processDocumentIndexJob(deps: RetrievalWorkerDeps, job: { id: string; data: JobData; retryCount: number }): Promise<void> {
  const { db, blobStore, jobs, config, embedding, log } = deps;
  const data = job.data ?? ({} as JobData);
  const workspaceId = typeof data.workspaceId === 'string' ? data.workspaceId : '';
  const documentId = typeof data.documentId === 'string' ? data.documentId : '';
  const jobId = job.id;
  const pollMs = Math.max(10, deps.cancelPollMs ?? 250);
  const cancelled = async (): Promise<boolean> => jobs.isCancelRequested(jobId).catch(() => false);
  let cancelledObserved = false;
  const cancelTimer = setInterval(() => {
    void cancelled().then(value => { if (value) cancelledObserved = true; }).catch(() => undefined);
  }, pollMs);
  cancelTimer.unref?.();

  try {
    if (!workspaceId || !documentId) throw new Error('invalid index job');
    if (!embedding.status.available) {
      await jobs.updateProgress(jobId, { error: SAFE_MODEL_ERROR }).catch(() => undefined);
      throw new Error(SAFE_MODEL_ERROR);
    }
    const doc = await getDocument(db, workspaceId, documentId);
    if (!doc || doc.deleted_at) { await jobs.cancelActiveJob(DOCUMENT_INDEX_KIND, jobId); return; }
    const sourceVersion = doc.sha256;
    if (!data.force && await documentIndexed(db, workspaceId, documentId, sourceVersion, embedding.status.model, embedding.status.version)) {
      await jobs.updateProgress(jobId, { progress: 100, resultRef: `indexed:${documentId}`, error: null });
      log?.({ event: 'document_index_skipped', jobId, documentId });
      return;
    }
    const structured = await loadStructuredDocument(db, blobStore, workspaceId, documentId, sourceVersion);
    if (!structured) {
      await jobs.updateProgress(jobId, { error: '资料尚未解析或解析结果缺失，无法建立索引。' }).catch(() => undefined);
      throw new Error(SAFE_INDEX_ERROR);
    }
    await jobs.updateProgress(jobId, { progress: 15, error: null });
    const rows = buildDocumentChunkRows(structured);
    if (rows.length === 0) {
      await replaceDocumentChunks(db, workspaceId, { documentId, chunks: [], model: embedding.status.model, version: embedding.status.version, dim: embedding.status.dim, sourceVersion, embeddings: [] });
      await jobs.updateProgress(jobId, { progress: 100, resultRef: `indexed:${documentId}`, error: null });
      return;
    }
    const vectors = await embedBatches(embedding, rows.map(row => `${row.sectionPath ? `${row.sectionPath}\n` : ''}${row.text}`), config.embeddingBatchSize, cancelled).catch(error => {
      if (error instanceof IndexCancelledError) throw error;
      // Runtime embedding failures (missing/corrupt model, ONNX errors) are model-unavailable, not generic.
      throw new EmbeddingFailureError();
    });
    if (cancelledObserved || await cancelled()) throw new IndexCancelledError();
    await jobs.updateProgress(jobId, { progress: 85 });
    const inserted = await replaceDocumentChunks(db, workspaceId, {
      documentId, chunks: rows, model: embedding.status.model, version: embedding.status.version,
      dim: embedding.status.dim, sourceVersion, embeddings: vectors,
    });
    await jobs.updateProgress(jobId, { progress: 100, resultRef: `indexed:${documentId}`, error: null });
    log?.({ event: 'document_index_completed', jobId, documentId, chunks: inserted });
  } catch (error) {
    if (cancelledObserved || error instanceof IndexCancelledError) {
      await jobs.cancelActiveJob(DOCUMENT_INDEX_KIND, jobId);
      log?.({ event: 'document_index_cancelled', jobId, documentId });
      return;
    }
    const message = error instanceof EmbeddingFailureError || (error instanceof Error && error.message === SAFE_MODEL_ERROR) ? SAFE_MODEL_ERROR : SAFE_INDEX_ERROR;
    if (job.retryCount >= 2) {
      await jobs.updateProgress(jobId, { error: message }).catch(() => undefined);
      log?.({ event: 'document_index_failed', jobId, documentId, attempt: job.retryCount + 1 });
      throw new Error(message);
    }
    log?.({ event: 'document_index_retry', jobId, documentId, attempt: job.retryCount + 1 });
    throw error instanceof Error ? error : new Error(SAFE_INDEX_ERROR);
  } finally {
    clearInterval(cancelTimer);
  }
}

export async function processNoteIndexJob(deps: RetrievalWorkerDeps, job: { id: string; data: JobData; retryCount: number }): Promise<void> {
  const { db, jobs, embedding, log } = deps;
  const data = job.data ?? ({} as JobData);
  const workspaceId = typeof data.workspaceId === 'string' ? data.workspaceId : '';
  const noteId = typeof data.noteId === 'string' ? data.noteId : '';
  const jobId = job.id;
  const pollMs = Math.max(10, deps.cancelPollMs ?? 250);
  const cancelled = async (): Promise<boolean> => jobs.isCancelRequested(jobId).catch(() => false);
  let cancelledObserved = false;
  const cancelTimer = setInterval(() => { void cancelled().then(value => { if (value) cancelledObserved = true; }).catch(() => undefined); }, pollMs);
  cancelTimer.unref?.();
  try {
    if (!workspaceId || !noteId) throw new Error('invalid note index job');
    if (!embedding.status.available) {
      await jobs.updateProgress(jobId, { error: SAFE_MODEL_ERROR }).catch(() => undefined);
      throw new Error(SAFE_MODEL_ERROR);
    }
    const note = (await db.query<{ title: string; content: string; note_type: string; data: Record<string, unknown>; deleted_at: Date | null }>(
      'SELECT title, content, note_type, data, deleted_at FROM notes WHERE workspace_id=$1 AND id=$2', [workspaceId, noteId])).rows[0];
    if (!note || note.deleted_at) {
      await db.query('DELETE FROM note_chunks WHERE workspace_id=$1 AND note_id=$2', [workspaceId, noteId]);
      await jobs.updateProgress(jobId, { progress: 100, resultRef: `indexed:${noteId}`, error: null });
      return;
    }
    const sourceVersion = noteSourceVersion({ title: note.title, content: note.content, noteType: note.note_type, data: note.data });
    if (!data.force && await noteIndexed(db, workspaceId, noteId, sourceVersion, embedding.status.model, embedding.status.version)) {
      await jobs.updateProgress(jobId, { progress: 100, resultRef: `indexed:${noteId}`, error: null });
      return;
    }
    const structured = buildTextStructuredDocument(noteId, `${note.title}\n\n${note.content}`);
    const rows = buildDocumentChunkRows(structured);
    if (rows.length === 0) {
      await db.transaction(async sql => {
        await sql.query('DELETE FROM note_chunks WHERE workspace_id=$1 AND note_id=$2', [workspaceId, noteId]);
      });
      await jobs.updateProgress(jobId, { progress: 100, resultRef: `indexed:${noteId}`, error: null });
      return;
    }
    await jobs.updateProgress(jobId, { progress: 20 });
    const vectors = await embedBatches(embedding, rows.map(row => `${row.sectionPath ? `${row.sectionPath}\n` : ''}${row.text}`), deps.config.embeddingBatchSize, cancelled).catch(error => {
      if (error instanceof IndexCancelledError) throw error;
      throw new EmbeddingFailureError();
    });
    if (cancelledObserved || await cancelled()) throw new IndexCancelledError();
    await jobs.updateProgress(jobId, { progress: 85 });
    await db.transaction(async sql => {
      await sql.query('DELETE FROM note_chunks WHERE workspace_id=$1 AND note_id=$2', [workspaceId, noteId]);
      for (const [index, row] of rows.entries()) {
        const vector = vectors[index];
        if (!vector || vector.length !== embedding.status.dim) throw new Error('embedding dimension mismatch');
        await sql.query(
          `INSERT INTO note_chunks(workspace_id, note_id, chunk_index, text_content, section_path, locator,
             embedding, embedding_model, embedding_version, embedding_dim, source_version)
           VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::vector,$8,$9,$10,$11)`,
          [workspaceId, noteId, row.chunkIndex, row.text, row.sectionPath, JSON.stringify(row.locator),
            `[${vector.join(',')}]`, embedding.status.model, embedding.status.version, embedding.status.dim, sourceVersion]);
      }
    });
    await jobs.updateProgress(jobId, { progress: 100, resultRef: `indexed:${noteId}`, error: null });
    log?.({ event: 'note_index_completed', jobId, noteId, chunks: rows.length });
  } catch (error) {
    if (cancelledObserved || error instanceof IndexCancelledError) {
      await jobs.cancelActiveJob(NOTE_INDEX_KIND, jobId);
      return;
    }
    const message = error instanceof EmbeddingFailureError || (error instanceof Error && error.message === SAFE_MODEL_ERROR) ? SAFE_MODEL_ERROR : SAFE_INDEX_ERROR;
    if (job.retryCount >= 2) {
      await jobs.updateProgress(jobId, { error: message }).catch(() => undefined);
      log?.({ event: 'note_index_failed', jobId, noteId, attempt: job.retryCount + 1 });
      throw new Error(message);
    }
    throw error instanceof Error ? error : new Error(SAFE_INDEX_ERROR);
  } finally {
    clearInterval(cancelTimer);
  }
}

/** Registers document.index / note.index / textbook.generate / progressive.generate consumers + embed.query. */
export async function registerRetrievalWorkers(deps: RetrievalWorkerDeps): Promise<void> {
  // Phase 7 textbook/progressive pipelines (LLM calls via the server workflow gateway).
  const { runTextbookJob, TEXTBOOK_JOB_KIND, PROGRESSIVE_JOB_KIND } = await import('../textbook/pipeline.js');
  const { runProgressiveJob } = await import('../textbook/progressivePipeline.js');
  await deps.jobs.ensureQueue(TEXTBOOK_JOB_KIND, { retryLimit: 1, retryDelay: 1, expireInSeconds: 3600 });
  await deps.jobs.ensureQueue(PROGRESSIVE_JOB_KIND, { retryLimit: 1, retryDelay: 1, expireInSeconds: 3600 });
  await deps.jobs.work(TEXTBOOK_JOB_KIND, async job => { await runTextbookJob(deps, job); });
  await deps.jobs.work(PROGRESSIVE_JOB_KIND, async job => { await runProgressiveJob(deps, job); });
  // Request/response queue: the API enqueues `embed.query`, the worker computes the vector and
  // stores it as the job output (pgboss.job.output); failures surface to the API as clean 503s.
  await deps.jobs.workWithOutput(EMBED_QUERY_KIND, async job => {
    const text = typeof job.data?.text === 'string' ? job.data.text.slice(0, 2_000) : '';
    if (!text.trim()) throw new Error('empty query');
    if (!deps.embedding.status.available) throw new Error('embedding model unavailable');
    const [vector] = await deps.embedding.embed([text]);
    return { vector, model: deps.embedding.status.model, version: deps.embedding.status.version };
  });
  await deps.jobs.ensureQueue(DOCUMENT_INDEX_KIND, { retryLimit: 2, retryDelay: 1, expireInSeconds: 900 });
  await deps.jobs.ensureQueue(NOTE_INDEX_KIND, { retryLimit: 2, retryDelay: 1, expireInSeconds: 900 });
  const concurrency = Math.max(1, Math.min(8, deps.config.parseConcurrency));
  for (let index = 0; index < concurrency; index += 1) {
    await deps.jobs.work(DOCUMENT_INDEX_KIND, async job => { await processDocumentIndexJob(deps, job); });
  }
  for (let index = 0; index < concurrency; index += 1) {
    await deps.jobs.work(NOTE_INDEX_KIND, async job => { await processNoteIndexJob(deps, job); });
  }
}

export { IndexCancelledError };
