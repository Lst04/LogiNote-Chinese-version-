import type { LlmApiType, LlmProviderConfig } from '../config.js';

export interface ProviderCallRequest {
  systemPrompt: string;
  userInput: string;
  temperature: number;
  maxTokens: number;
  model: string;
}

export interface ProviderUsage { inputTokens: number; outputTokens: number; estimated: boolean }

export interface ProviderCallResult {
  content: string;
  usage: ProviderUsage;
  finishReason?: string;
  responseModel?: string;
}

/** Safe upstream failure: never carries raw provider bodies, keys or base URLs. */
export class LlmUpstreamError extends Error {
  constructor(public readonly reason: 'auth' | 'rate_limit' | 'quota' | 'model' | 'context' | 'max_tokens' | 'bad_request' | 'server' | 'network' | 'parse' | 'protocol' | 'timeout') {
    super('模型供应商请求失败。');
    this.name = 'LlmUpstreamError';
  }
}

/** Upstream stream timeouts; `totalMs: 0` disables the overall limit. */
export interface StreamTimeouts { firstByteMs: number; idleMs: number; totalMs: number }

const DEFAULT_TIMEOUTS: StreamTimeouts = { firstByteMs: 60_000, idleMs: 120_000, totalMs: 900_000 };

const MODEL_NAME_SAFE = /^[A-Za-z0-9._:/@+-]{1,200}$/;

function endpoint(provider: LlmProviderConfig, model: string, stream: boolean): string {
  const base = provider.baseUrl.replace(/\/+$/, '');
  switch (provider.apiType) {
    case 'openai-compatible': return `${base}/chat/completions`;
    case 'anthropic': return `${base}/messages`;
    case 'gemini': return `${base}/models/${encodeURIComponent(model)}:${stream ? 'streamGenerateContent?alt=sse&key=' : 'generateContent?key='}${encodeURIComponent(provider.apiKey)}`;
    case 'ollama': return `${base}/api/chat`;
  }
}

function buildHeaders(provider: LlmProviderConfig): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' };
  switch (provider.apiType) {
    case 'openai-compatible': if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`; break;
    case 'anthropic': headers['x-api-key'] = provider.apiKey; headers['anthropic-version'] = '2023-06-01'; break;
    case 'gemini': break; // key is in the URL query
    case 'ollama': break;
  }
  return headers;
}

function buildBody(provider: LlmProviderConfig, request: ProviderCallRequest, stream: boolean): Record<string, unknown> {
  switch (provider.apiType) {
    case 'openai-compatible':
      return {
        model: request.model,
        messages: [
          { role: 'system', content: request.systemPrompt },
          { role: 'user', content: request.userInput },
        ],
        temperature: request.temperature,
        max_tokens: request.maxTokens,
        stream,
        ...(stream ? { stream_options: { include_usage: true } } : {}),
        response_format: { type: 'json_object' },
      };
    case 'anthropic':
      return {
        model: request.model,
        system: request.systemPrompt,
        messages: [{ role: 'user', content: request.userInput }],
        max_tokens: request.maxTokens,
        temperature: request.temperature,
        stream,
      };
    case 'gemini':
      return {
        contents: [{ role: 'user', parts: [{ text: `${request.systemPrompt}\n\n用户输入：${request.userInput}` }] }],
        generationConfig: { temperature: request.temperature, maxOutputTokens: request.maxTokens, responseMimeType: 'application/json' },
      };
    case 'ollama':
      return {
        model: request.model,
        messages: [
          { role: 'system', content: request.systemPrompt },
          { role: 'user', content: request.userInput },
        ],
        stream,
        options: { temperature: request.temperature, num_predict: request.maxTokens },
      };
  }
}

function classifyStatus(status: number): LlmUpstreamError['reason'] {
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'quota';
  if (status === 429) return 'rate_limit';
  if (status === 404) return 'model';
  if (status >= 500) return 'server';
  return 'bad_request';
}

/** Scans a raw (untrusted) error body locally to classify a 400/422 without ever exposing it. */
function classifyBadRequest(status: number, raw: string): LlmUpstreamError['reason'] {
  const sample = raw.slice(0, 8000);
  if (status === 400 || status === 422) {
    if (/max_tokens|max_completion_tokens|max_output_tokens/iu.test(sample)) return 'max_tokens';
    if (/context_length_exceeded|context.*(?:length|limit)|too many tokens|input.*too long/iu.test(sample)) return 'context';
    if (/model_not_found|invalid_model|model[\s\S]*(?:not found|does not exist|invalid)/iu.test(sample)) return 'model';
    if (/rate_limit|too many requests/iu.test(sample)) return 'rate_limit';
  }
  return classifyStatus(status);
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil([...text].length / 4));
}

function finalizeUsage(reported: { input: number; output: number } | undefined, request: ProviderCallRequest, content: string): ProviderUsage {
  if (reported && (reported.input > 0 || reported.output > 0)) {
    return { inputTokens: Math.max(0, Math.round(reported.input)), outputTokens: Math.max(0, Math.round(reported.output)), estimated: false };
  }
  return {
    inputTokens: estimateTokens(`${request.systemPrompt}\n${request.userInput}`),
    outputTokens: estimateTokens(content),
    estimated: true,
  };
}

function assertModel(model: string): void {
  if (!MODEL_NAME_SAFE.test(model)) throw new LlmUpstreamError('protocol');
}

/** Streams one completion from the configured provider and normalizes text/usage/finish reason. */
export async function streamProvider(
  provider: LlmProviderConfig,
  request: ProviderCallRequest,
  signal: AbortSignal,
  onText: (text: string) => void,
  timeouts: StreamTimeouts = DEFAULT_TIMEOUTS,
): Promise<ProviderCallResult> {
  assertModel(request.model);
  const url = endpoint(provider, request.model, true);
  const body = JSON.stringify(buildBody(provider, request, true));
  // Merge caller cancellation with first-byte/idle/total timeouts: any of them aborts the upstream call/body reader.
  const controller = new AbortController();
  let abortKind: 'caller' | 'timeout' | null = null;
  const abortWith = (kind: 'caller' | 'timeout'): void => {
    if (!controller.signal.aborted) { abortKind = kind; controller.abort(); }
  };
  const onCallerAbort = (): void => abortWith('caller');
  if (signal.aborted) onCallerAbort();
  else signal.addEventListener('abort', onCallerAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Total deadline is absolute (0 = disabled); first-byte and idle windows are armed separately.
  const startedAt = Date.now();
  const remainingTotal = (): number => (timeouts.totalMs > 0 ? Math.max(0, timeouts.totalMs - (Date.now() - startedAt)) : Number.POSITIVE_INFINITY);
  const arm = (ms: number): void => {
    clearTimeout(timer);
    if (!Number.isFinite(ms)) return;
    if (ms <= 0) { abortWith('timeout'); return; }
    timer = setTimeout(() => abortWith('timeout'), ms);
    timer.unref?.();
  };
  const disarm = (): void => { clearTimeout(timer); timer = undefined; };
  const failed = (error: unknown): unknown => {
    if (abortKind === 'timeout') return new LlmUpstreamError('timeout');
    if (abortKind === 'caller') return error;
    if (signal.aborted) return error;
    return error instanceof LlmUpstreamError ? error : new LlmUpstreamError('network');
  };
  // First-byte deadline covers response headers AND the first body chunk; total deadline is absolute (0 = off).
  arm(Math.min(timeouts.firstByteMs, remainingTotal()));
  let response: Response;
  try {
    response = await fetch(url, { method: 'POST', headers: buildHeaders(provider), body, signal: controller.signal });
    // Keep the first-byte timer armed: headers alone are not "first byte" — the first chunk must arrive too.
  } catch (error) {
    disarm();
    throw failed(error);
  }
  if (!response.ok) {
    // Bound the error-body read using idle/first-byte/total deadlines; a stall here is still classified as timeout.
    arm(Math.min(timeouts.idleMs, timeouts.firstByteMs, remainingTotal()));
    let raw = '';
    try {
      raw = await response.text();
    } catch (error) {
      disarm();
      if (abortKind === 'timeout') throw new LlmUpstreamError('timeout');
      if (signal.aborted) throw error;
      throw new LlmUpstreamError('network');
    }
    disarm();
    if (abortKind === 'timeout') throw new LlmUpstreamError('timeout');
    if (signal.aborted) throw new Error('aborted');
    throw new LlmUpstreamError(classifyBadRequest(response.status, raw));
  }
  if (!response.body) {
    disarm();
    throw new LlmUpstreamError('protocol');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reportedUsage: { input: number; output: number } | undefined;
  let finishReason: string | undefined;
  let responseModel: string | undefined;
  let sawDone = false;
  const apiType: LlmApiType = provider.apiType;

  const processLine = (rawLine: string): void => {
    let line = rawLine.trim();
    if (!line || line.startsWith(':') || line.startsWith('event:') || line.startsWith('id:') || line.startsWith('retry:')) return;
    if (line.startsWith('data:')) line = line.slice(5).trim();
    if (!line) return;
    if (line === '[DONE]') { sawDone = true; return; }
    let parsed: any;
    try { parsed = JSON.parse(line); } catch { throw new LlmUpstreamError('parse'); }
    if (!parsed || typeof parsed !== 'object') throw new LlmUpstreamError('parse');
    if (parsed.error || (parsed.type === 'error')) {
      const status = Number(parsed?.error?.status ?? parsed?.status);
      throw new LlmUpstreamError(Number.isFinite(status) ? classifyStatus(status) : 'server');
    }
    if (typeof parsed.model === 'string') responseModel = parsed.model;
    if (apiType === 'openai-compatible') {
      const choice = Array.isArray(parsed.choices) ? parsed.choices.find((item: any) => item?.index === 0) ?? parsed.choices[0] : undefined;
      const text = choice?.delta?.content ?? choice?.message?.content;
      if (typeof text === 'string' && text) { content += text; onText(text); }
      if (typeof choice?.finish_reason === 'string' && choice.finish_reason) finishReason = choice.finish_reason;
      if (parsed.usage && typeof parsed.usage === 'object') {
        reportedUsage = { input: Number(parsed.usage.prompt_tokens) || 0, output: Number(parsed.usage.completion_tokens) || 0 };
      }
    } else if (apiType === 'anthropic') {
      if (parsed.type === 'message_start' && parsed.message) {
        if (parsed.message.usage) reportedUsage = { input: Number(parsed.message.usage.input_tokens) || 0, output: Number(parsed.message.usage.output_tokens) || 0 };
        if (typeof parsed.message.model === 'string') responseModel = parsed.message.model;
      } else if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta' && typeof parsed.delta.text === 'string') {
        content += parsed.delta.text; onText(parsed.delta.text);
      } else if (parsed.type === 'message_delta') {
        if (parsed.delta?.stop_reason) finishReason = parsed.delta.stop_reason;
        if (parsed.usage) {
          reportedUsage = { input: Number(parsed.usage.input_tokens ?? reportedUsage?.input) || 0, output: Number(parsed.usage.output_tokens) || 0 };
        }
      } else if (parsed.type === 'message_stop') { sawDone = true; }
    } else if (apiType === 'gemini') {
      const candidate = parsed.candidates?.[0];
      const parts = candidate?.content?.parts;
      if (Array.isArray(parts)) {
        for (const part of parts) if (typeof part?.text === 'string' && part.text) { content += part.text; onText(part.text); }
      }
      if (typeof candidate?.finishReason === 'string' && candidate.finishReason) finishReason = candidate.finishReason;
      if (parsed.usageMetadata) {
        reportedUsage = {
          input: Number(parsed.usageMetadata.promptTokenCount) || 0,
          output: Number(parsed.usageMetadata.candidatesTokenCount) || 0,
        };
      }
      if (typeof parsed.modelVersion === 'string') responseModel = parsed.modelVersion;
    } else if (apiType === 'ollama') {
      const text = parsed.message?.content ?? parsed.response;
      if (typeof text === 'string' && text) { content += text; onText(text); }
      if (parsed.done === true) {
        sawDone = true;
        if (typeof parsed.done_reason === 'string') finishReason = parsed.done_reason;
        if (parsed.prompt_eval_count !== undefined || parsed.eval_count !== undefined) {
          reportedUsage = { input: Number(parsed.prompt_eval_count) || 0, output: Number(parsed.eval_count) || 0 };
        }
      }
    }
  };

  let firstChunkReceived = false;
  try {
    while (true) {
      // The first-byte timer stays armed until the first chunk arrives; after that each read is bounded by the idle window.
      if (firstChunkReceived) arm(Math.min(timeouts.idleMs, remainingTotal()));
      const { done, value } = await reader.read();
      if (done) break;
      if (!firstChunkReceived) { firstChunkReceived = true; disarm(); }
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > 4 * 1024 * 1024) throw new LlmUpstreamError('protocol');
      if (apiType === 'ollama') {
        // NDJSON: newline-delimited JSON objects.
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) { if (sawDone) break; processLine(line); }
      } else {
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) { if (sawDone) break; processLine(line); }
      }
      if (sawDone) break;
    }
    disarm();
    buffer += decoder.decode();
    if (!sawDone && buffer.trim()) processLine(buffer);
  } catch (error) {
    disarm();
    if (abortKind === 'timeout') throw new LlmUpstreamError('timeout');
    if (signal.aborted) throw error;
    if (error instanceof LlmUpstreamError) throw error;
    throw new LlmUpstreamError('network');
  } finally {
    disarm();
    signal.removeEventListener('abort', onCallerAbort);
    try { await reader.cancel(); } catch { /* stream already closed */ }
  }
  return { content, usage: finalizeUsage(reportedUsage, request, content), finishReason, responseModel };
}
