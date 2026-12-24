import type { ApiConfig } from '../config.js';
import type { Database } from '../db.js';
import type { JobService } from '../jobs/jobService.js';
import type { SafeLogger } from '../log.js';
import type { EmbeddingService, ModelStatus } from './embedding.js';
import { FAKE_EMBEDDER, normalizeVector, createEmbeddingService } from './embedding.js';
import { EMBEDDING_DIM, EMBEDDING_MODEL, EMBEDDING_VERSION } from '../shared/retrieval/model.js';
import { readWorkerStatus } from './workerStatus.js';

/** Internal request/response queue for query embedding done by the worker. */
export const EMBED_QUERY_KIND = 'embed.query';
/** Upper bound for one worker round-trip (queue latency + model inference). */
export const EMBED_QUERY_TIMEOUT_MS = 10_000;

export interface QueryEmbeddingResult { vector: number[]; model: string; version: string }

export class QueryEmbeddingUnavailableError extends Error {
  constructor(public readonly reason?: string) {
    super(reason ?? '查询向量化暂不可用。');
    this.name = 'QueryEmbeddingUnavailableError';
  }
}

/**
 * Query embedding resolver. Architecture:
 * - `LOGINOTE_EMBEDDER=fake` (test/CI): deterministic in-process embedding, no worker.
 * - Production: the API process ships **without** ONNX deps/model volume, so query
 *   vectors are computed by the worker via the internal `embed.query` request/response
 *   queue (`pgboss.job.output`). Timeouts/failures return a clean 503
 *   (`index_model_unavailable`), never a 500.
 * - A worker never consumes the query queue; the API only enqueues and polls the stored
 *   output, then deletes the transient job row.
 */
export class QueryEmbeddingService {
  constructor(
    private readonly config: Pick<ApiConfig, 'embedder' | 'modelsDir' | 'embedQueryTimeoutMs'>,
    private readonly db: Database,
    private readonly jobs: JobService,
    private readonly options: { timeoutMs?: number; log?: SafeLogger } = {},
  ) {}

  private inProcess: EmbeddingService | undefined;

  /** Fake embedder fast path (tests/CI); production always goes through the worker. */
  async embedQuery(text: string): Promise<QueryEmbeddingResult> {
    const query = text.trim().slice(0, 2_000);
    if (!query) throw new QueryEmbeddingUnavailableError('查询为空。');
    if (this.config.embedder === 'fake') {
      this.inProcess ??= await createEmbeddingService(this.config);
      try {
        const [vector] = await this.inProcess.embed([query]);
        return { vector: normalizeVector(vector), model: this.inProcess.status.model, version: this.inProcess.status.version };
      } catch (error) {
        if (error instanceof QueryEmbeddingUnavailableError) throw error;
        throw new QueryEmbeddingUnavailableError('向量化服务暂不可用。');
      }
    }
    const timeoutMs = this.options.timeoutMs ?? this.config.embedQueryTimeoutMs ?? EMBED_QUERY_TIMEOUT_MS;
    let jobId: string;
    try {
      // The job expires at ≤ the API timeout so an abandoned request never leaves a runnable row.
      jobId = await this.jobs.sendJob(EMBED_QUERY_KIND, { text: query }, { expireInSeconds: Math.max(5, Math.ceil(timeoutMs / 1000) + 5) });
    } catch {
      throw new QueryEmbeddingUnavailableError('无法连接向量化服务。');
    }
    try {
      const outcome = await this.jobs.waitForJobOutput(jobId, timeoutMs);
      if (!outcome.output) {
        this.options.log?.({ event: 'query_embedding_failed', code: outcome.state === 'timeout' ? 'timeout' : 'worker_error' });
        throw new QueryEmbeddingUnavailableError(outcome.state === 'timeout' ? '向量化服务响应超时。' : '向量化服务暂不可用。');
      }
      const vector = outcome.output.vector;
      const model = outcome.output.model;
      const version = outcome.output.version;
      if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIM || typeof model !== 'string' || typeof version !== 'string') {
        throw new QueryEmbeddingUnavailableError('向量化服务返回了无效结果。');
      }
      return { vector: normalizeVector(vector as number[]), model, version };
    } finally {
      // Unconditional delete: even timeout-abandoned jobs must not linger (deleteJob removes terminal rows).
      await this.jobs.deleteJob(jobId);
    }
  }

  /**
   * Availability/model metadata for index-status/reindex gating:
   * - fake mode: deterministic in-process metadata;
   * - injected test embedder (architecture tests): its metadata (worker-shared fake);
   * - production: current model constants, availability owned by the worker (a job failure
   *   carries the safe reason; the API has no model volume to judge by).
   */
  async status(injected?: EmbeddingService): Promise<ModelStatus> {
    if (this.config.embedder === 'fake') {
      return { available: true, model: FAKE_EMBEDDER.model, version: FAKE_EMBEDDER.version, dim: FAKE_EMBEDDER.dim };
    }
    if (injected) return injected.status;
    // Production: worker-owned model volume — read the worker-published health row (missing/stale = unavailable).
    try {
      const workerStatus = await readWorkerStatus(this.db);
      return {
        available: workerStatus.available,
        model: workerStatus.embeddingModel ?? EMBEDDING_MODEL,
        version: workerStatus.embeddingVersion ?? EMBEDDING_VERSION,
        dim: workerStatus.embeddingDim ?? EMBEDDING_DIM,
        ...(workerStatus.available ? {} : { reason: 'Worker 嵌入模型不可用或状态过期。' }),
      };
    } catch {
      return { available: false, model: EMBEDDING_MODEL, version: EMBEDDING_VERSION, dim: EMBEDDING_DIM, reason: 'Worker 状态不可用。' };
    }
  }
}
