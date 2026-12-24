import { createHash } from 'node:crypto';
import path from 'node:path';
import { access, readdir, stat } from 'node:fs/promises';
import type { ApiConfig } from '../config.js';
import {
  EMBEDDING_DIM, EMBEDDING_MODEL, EMBEDDING_VERSION,
} from '../shared/retrieval/model.js';

export interface Embedder {
  readonly model: string;
  readonly version: string;
  readonly dim: number;
  embed(texts: string[]): Promise<number[][]>;
}

/** Normalizes a vector to unit length (cosine distance is scale-invariant; this keeps values stable). */
export function normalizeVector(values: number[]): number[] {
  let norm = 0;
  for (const value of values) norm += value * value;
  norm = Math.sqrt(norm);
  if (!Number.isFinite(norm) || norm === 0) throw new Error('embedding vector is empty');
  return values.map(value => value / norm);
}

/**
 * Deterministic test-only embedder (384 dims) derived from tokens/char n-grams.
 * It is enabled ONLY via `LOGINOTE_EMBEDDER=fake` (tests/CI without the model
 * volume); production uses the ONNX embedder. Never used automatically.
 */
function hashFeatures(text: string): number[] {
  const vector: number[] = new Array<number>(EMBEDDING_DIM).fill(0);
  const normalized = text.toLocaleLowerCase();
  const tokens = [
    ...(normalized.match(/[a-z0-9]{2,}/gu) ?? []),
    ...Array.from(normalized.matchAll(/[\u3400-\u9fff]+/gu)).flatMap(match => {
      const value = match[0];
      if (value.length <= 2) return [value];
      return Array.from({ length: value.length - 1 }, (_, index) => value.slice(index, index + 2));
    }),
  ];
  for (const token of tokens) {
    const digest = createHash('sha256').update(token, 'utf8').digest();
    for (let index = 0; index < 6; index += 1) {
      const bucket = digest.readUInt32BE(index * 4) % EMBEDDING_DIM;
      const sign = (digest[index] & 1) === 0 ? 1 : -1;
      vector[bucket] += sign;
    }
  }
  // Include character trigram-ish features so Chinese queries without spacing still match.
  const compact = normalized.replace(/\s+/gu, '');
  for (let index = 0; index + 1 < compact.length; index += 1) {
    const digest = createHash('sha256').update(`b:${compact.slice(index, index + 2)}`, 'utf8').digest();
    vector[digest.readUInt32BE(0) % EMBEDDING_DIM] += 1;
  }
  let empty = true;
  for (const value of vector) if (value !== 0) { empty = false; break; }
  if (empty) {
    const digest = createHash('sha256').update(`empty:${text}`, 'utf8').digest();
    vector[digest.readUInt32BE(0) % EMBEDDING_DIM] = 1;
  }
  return vector;
}

export const FAKE_EMBEDDER: Embedder = {
  model: EMBEDDING_MODEL,
  version: `${EMBEDDING_VERSION}-fake`,
  dim: EMBEDDING_DIM,
  async embed(texts: string[]): Promise<number[][]> {
    return texts.map(text => normalizeVector(hashFeatures(text)));
  },
};

export interface ModelStatus { available: boolean; model: string; version: string; dim: number; reason?: string }

/**
 * Verifies the pre-provisioned model directory (no network, never auto-downloads):
 * config.json + tokenizer files + at least one ONNX weight file are required.
 * A directory with only config.json (or corrupt/empty weights) is unavailable.
 */
export async function embeddingModelStatus(config: Pick<ApiConfig, 'embedder' | 'modelsDir'>): Promise<ModelStatus> {
  if (config.embedder === 'fake') {
    return { available: true, model: FAKE_EMBEDDER.model, version: FAKE_EMBEDDER.version, dim: FAKE_EMBEDDER.dim };
  }
  const modelDir = path.join(config.modelsDir, EMBEDDING_MODEL);
  const unavailable = (reason: string): ModelStatus => ({
    available: false, model: EMBEDDING_MODEL, version: EMBEDDING_VERSION, dim: EMBEDDING_DIM,
    reason,
  });
  try {
    await access(path.join(modelDir, 'config.json'));
    const tokenizer = ['tokenizer.json', 'vocab.txt', 'tokenizer_config.json'];
    let tokenizerPresent = false;
    for (const name of tokenizer) {
      try { await access(path.join(modelDir, name)); tokenizerPresent = true; break; } catch { /* try next */ }
    }
    if (!tokenizerPresent) return unavailable(`嵌入模型缺少 tokenizer 文件（models 卷中的 ${EMBEDDING_MODEL}）。`);
    const onnxDir = path.join(modelDir, 'onnx');
    let weights: string[] = [];
    try { weights = await readdir(onnxDir); } catch { return unavailable(`嵌入模型缺少 onnx 权重目录（models 卷中的 ${EMBEDDING_MODEL}）。`); }
    const weightFiles = weights.filter(name => name.endsWith('.onnx'));
    if (weightFiles.length === 0) return unavailable(`嵌入模型缺少 onnx 权重文件（models 卷中的 ${EMBEDDING_MODEL}）。`);
    const weightStat = await stat(path.join(onnxDir, weightFiles[0])).catch(() => null);
    if (!weightStat || !weightStat.isFile() || weightStat.size < 1024) return unavailable(`嵌入模型 onnx 权重文件不完整（models 卷中的 ${EMBEDDING_MODEL}）。`);
  } catch {
    return unavailable(`嵌入模型未预置（需要 models 卷中的 ${EMBEDDING_MODEL}），请运维按文档准备模型文件。`);
  }
  return { available: true, model: EMBEDDING_MODEL, version: EMBEDDING_VERSION, dim: EMBEDDING_DIM };
}

/**
 * Loads the ONNX pipeline eagerly to surface corrupt weights/missing runtime files
 * instead of only discovering them on the first query. Safe: never fetches from the
 * network; failures are reported as unavailable with a generic reason.
 */
export async function warmEmbeddingEmbedder(config: Pick<ApiConfig, 'embedder' | 'modelsDir'>, service: EmbeddingService): Promise<ModelStatus> {
  if (!service.status.available || !service.embedder) return service.status;
  try {
    await service.embed(['warmup']);
    return service.status;
  } catch {
    return { ...service.status, available: false };
  }
}

/**
 * ONNX embedder (@xenova/transformers + onnxruntime-node), Worker-only. The native
 * modules are loaded lazily via dynamic import so the API image (no ONNX deps /
 * model volume) never loads them; missing model/deps yield a safe unavailable
 * status and index jobs fail with a clear message. Never fetches from the network.
 */
function createOnnxEmbedder(modelsDir: string): Embedder {
  let pipelinePromise: Promise<any> | null = null;
  const getPipeline = (): Promise<any> => {
    if (!pipelinePromise) {
      pipelinePromise = (async () => {
        const native = await import('onnxruntime-node');
        const { InferenceSession } = (native as any).default ?? native;
        try { InferenceSession.setGlobalOptions?.({ intraOpNumThreads: 1, interOpNumThreads: 1 }); } catch { /* best effort */ }
        const transformers = await import('@xenova/transformers');
        const { pipeline, env } = transformers as any;
        env.localModelPath = modelsDir;
        env.allowRemoteModels = false;
        env.allowLocalModels = true;
        return pipeline('feature-extraction', EMBEDDING_MODEL);
      })();
    }
    return pipelinePromise;
  };
  return {
    model: EMBEDDING_MODEL,
    version: EMBEDDING_VERSION,
    dim: EMBEDDING_DIM,
    async embed(texts: string[]): Promise<number[][]> {
      if (texts.length === 0) return [];
      const pipe = await getPipeline();
      const result = await pipe(texts.length === 1 ? texts[0] : texts, { pooling: 'mean', normalize: true });
      const data = Array.from((result.data ?? []) as Float32Array);
      const width = data.length / texts.length;
      if (!Number.isInteger(width) || width !== EMBEDDING_DIM) throw new Error('embedding dimension mismatch');
      return texts.map((_, index) => normalizeVector(data.slice(index * width, (index + 1) * width) as number[]));
    },
  };
}

export interface EmbeddingService {
  status: ModelStatus;
  readonly embedder: Embedder | null;
  embed(texts: string[]): Promise<number[][]>;
}

/**
 * Resolves the embedder for the worker. Production: ONNX (requires the pre-provisioned
 * model). Test: deterministic fake via `LOGINOTE_EMBEDDER=fake`.
 */
export async function createEmbeddingService(config: Pick<ApiConfig, 'embedder' | 'modelsDir'>): Promise<EmbeddingService> {
  if (config.embedder === 'fake') {
    return { status: { available: true, model: FAKE_EMBEDDER.model, version: FAKE_EMBEDDER.version, dim: FAKE_EMBEDDER.dim }, embedder: FAKE_EMBEDDER, embed: texts => FAKE_EMBEDDER.embed(texts) };
  }
  const status = await embeddingModelStatus(config);
  if (!status.available) {
    return { status, embedder: null, embed: async () => { throw new Error(status.reason ?? 'embedding model unavailable'); } };
  }
  const embedder = createOnnxEmbedder(config.modelsDir);
  return { status, embedder, embed: texts => embedder.embed(texts) };
}
