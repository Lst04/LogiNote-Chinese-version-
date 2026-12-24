import { ApiClientError, type WebApiClient } from './http';
import type { AiStreamChunk, AiWorkflowOptions, AiWorkflowResult, LlmAdapter, PublicLlmConfig } from '../types';

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function safeMessageForCode(code: string, fallback: string, retryAfterSeconds?: number): string {
  switch (code) {
    case 'llm_not_configured': return fallback || '模型服务尚未配置，请联系管理员。';
    case 'quota_exceeded': return retryAfterSeconds ? `本月模型用量配额已用尽，请在 ${retryAfterSeconds} 秒后（下月）再试。` : (fallback || '本月模型用量配额已用尽。');
    case 'rate_limited': return retryAfterSeconds ? `请求过于频繁，请在 ${retryAfterSeconds} 秒后重试。` : (fallback || '请求过于频繁，请稍后重试。');
    case 'llm_upstream_error': return fallback || '模型服务暂时无法处理请求，请稍后重试。';
    case 'cancelled': return fallback || '已取消本次生成。';
    case 'idempotency_conflict': return fallback || '相同请求正在处理中，请稍后重试。';
    case 'network_error': return '无法连接服务器，请检查网络后重试。';
    case 'authentication_required': return '会话已失效，请重新登录。';
    default: return fallback || 'AI 请求失败，请稍后重试。';
  }
}

/**
 * Web LLM adapter: read-only /api/v1/llm/config + SSE workflow execution.
 * API keys and provider base URLs never reach the browser; prompts and model
 * selection are resolved server-side from the typed workflow input.
 */
export function createWebLlmAdapter(client: WebApiClient, options: { getCsrfToken?: () => string | null; onSessionInvalid?: (message?: string) => void; fetchImpl?: typeof fetch } = {}): LlmAdapter {
  const fetchImpl = options.fetchImpl ?? fetch;
  const guard = (error: unknown): never => {
    if (error instanceof ApiClientError && (error.code === 'authentication_required' || error.code === 'csrf_invalid' || error.code === 'account_disabled')) {
      options.onSessionInvalid?.(error.message);
    }
    throw error;
  };
  const state = (kind: string) => client.request<{ kind: string; value: { provider: string | null; model: string | null }; version: number }>(`/api/v1/user-state/${kind}`).catch(guard);
  return {
    async config(): Promise<PublicLlmConfig> {
      return client.request<PublicLlmConfig>('/api/v1/llm/config').catch(guard);
    },
    async preference() {
      const record = await state('llm_preference');
      const provider = typeof record.value?.provider === 'string' ? record.value.provider : null;
      const model = typeof record.value?.model === 'string' ? record.value.model : null;
      return { provider, model, version: record.version };
    },
    async savePreference(provider, model, expectedVersion) {
      const csrf = options.getCsrfToken?.();
      return client.request<{ version: number }>('/api/v1/user-state/llm_preference', {
        method: 'PUT', body: { value: { provider, model }, expectedVersion }, headers: csrf ? { 'X-CSRF-Token': csrf } : {},
      }).catch(guard);
    },
    async runWorkflow(workflowId: string, input: Record<string, unknown>, hooks: AiWorkflowOptions = {}): Promise<AiWorkflowResult> {
      const csrf = options.getCsrfToken?.();
      const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'Idempotency-Key': newIdempotencyKey() };
      if (csrf) headers['X-CSRF-Token'] = csrf;
      const baseUrl = client.baseUrl.replace(/\/+$/, '');
      let streamId: string | null = null;
      let content = '';
      let result: unknown;
      let usage: AiWorkflowResult['usage'];
      const cancelServerStream = () => {
        if (!streamId) return;
        const cancelCsrf = options.getCsrfToken?.();
        void fetchImpl(`${baseUrl}/api/v1/ai/streams/${encodeURIComponent(streamId)}/cancel`, {
          method: 'POST', credentials: 'include', keepalive: true,
          headers: { 'Content-Type': 'application/json', ...(cancelCsrf ? { 'X-CSRF-Token': cancelCsrf } : {}) },
          body: '{}',
        }).catch(() => undefined);
      };
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/api/v1/ai/workflows/${encodeURIComponent(workflowId)}/stream`, {
          method: 'POST', credentials: 'include', headers, body: JSON.stringify(input), signal: hooks.signal,
        });
      } catch (error) {
        if (hooks.signal?.aborted) throw new ApiClientError('cancelled', '已取消本次生成。', 0);
        throw new ApiClientError('network_error', '无法连接服务器，请检查网络后重试。', 0, undefined, true);
      }
      if (!response.ok) {
        let body: any = null;
        try { body = await response.json(); } catch { /* non-JSON error */ }
        const error = body?.error;
        const code = typeof error?.code === 'string' ? error.code : 'internal_error';
        const message = safeMessageForCode(code, typeof error?.message === 'string' ? error.message : '', error?.retryAfterSeconds);
        const apiError = new ApiClientError(code, message, response.status, body?.requestId ?? response.headers.get('x-request-id') ?? undefined, Boolean(error?.retryable), error?.retryAfterSeconds, error?.details);
        if (code === 'authentication_required' || code === 'csrf_invalid' || code === 'account_disabled') options.onSessionInvalid?.(apiError.message);
        throw apiError;
      }
      if (!response.body) throw new ApiClientError('invalid_response', '服务器返回了空的流式响应。', response.status);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let currentEvent = 'message';
      let dataLines: string[] = [];
      let streamError: ApiClientError | null = null;
      let ended = false;
      const dispatch = (): void => {
        if (dataLines.length === 0) return;
        let data: any;
        try { data = JSON.parse(dataLines.join('\n')); } catch { dataLines = []; currentEvent = 'message'; return; }
        const eventName = currentEvent;
        dataLines = []; currentEvent = 'message';
        if (eventName === 'stream') {
          streamId = typeof data?.streamId === 'string' ? data.streamId : null;
          hooks.onStream?.(streamId ?? '');
        } else if (eventName === 'chunk') {
          const chunk = data as AiStreamChunk;
          if (chunk.type === 'content' && typeof chunk.text === 'string') content += chunk.text;
          if (chunk.type === 'response' && chunk.result !== undefined) result = chunk.result;
          if (chunk.type === 'activity' && typeof chunk.text === 'string' && chunk.activity?.phase === 'reasoning') hooks.onActivity?.(chunk.text);
          hooks.onChunk?.(chunk);
        } else if (eventName === 'end') {
          usage = data?.usage;
          ended = true;
        } else if (eventName === 'error') {
          const code = typeof data?.code === 'string' ? data.code : 'internal_error';
          streamError = new ApiClientError(code, safeMessageForCode(code, typeof data?.message === 'string' ? data.message : '', data?.retryAfterSeconds), 200, undefined, Boolean(data?.retryable), data?.retryAfterSeconds);
        }
      };
      const onAbort = () => { cancelServerStream(); void reader.cancel().catch(() => undefined); };
      hooks.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        while (true) {
          if (hooks.signal?.aborted) throw new ApiClientError('cancelled', '已取消本次生成。', 0);
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const rawLine of lines) {
            const line = rawLine.replace(/\r$/, '');
            if (line === '') { dispatch(); continue; }
            if (line.startsWith(':')) continue; // heartbeat comment
            if (line.startsWith('event:')) currentEvent = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (streamError || (ended && !hooks.signal?.aborted)) break;
        }
        buffer += decoder.decode();
        if (!ended && !streamError && buffer.trim()) {
          for (const rawLine of buffer.split('\n')) {
            const line = rawLine.replace(/\r$/, '');
            if (line.startsWith('event:')) currentEvent = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          dispatch();
        }
      } catch (error) {
        if (hooks.signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
          cancelServerStream();
          throw new ApiClientError('cancelled', '已取消本次生成。', 0);
        }
        if (error instanceof ApiClientError) throw error;
        throw new ApiClientError('network_error', '连接中断，模型生成未完成。', 0, undefined, true);
      } finally {
        hooks.signal?.removeEventListener('abort', onAbort);
        try { await reader.cancel(); } catch { /* stream already closed */ }
      }
      if (hooks.signal?.aborted) { cancelServerStream(); throw new ApiClientError('cancelled', '已取消本次生成。', 0); }
      if (streamError) throw streamError;
      return { streamId, content, result, usage };
    },
  };
}
