/**
 * Web HTTP base client: fetch with `credentials: 'include'`, JSON envelope
 * unwrapping (`{ok:true,value,requestId}` / `{ok:false,error,requestId}`) and
 * typed errors. No offline/IndexedDB/localStorage fallback exists here.
 */
export interface WebApiErrorBody {
  code: string;
  message: string;
  retryable: boolean;
  retryAfterSeconds?: number;
  details?: Record<string, unknown>;
}

export class ApiClientError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly requestId?: string,
    public readonly retryable = false,
    public readonly retryAfterSeconds?: number,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface WebApiClient {
  request<T>(path: string, options?: ApiRequestOptions): Promise<T>;
  readonly baseUrl: string;
}

export interface WebApiClientOptions {
  /** Same-origin by default (served behind Caddy). */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Default timeout for non-streaming requests. */
  timeoutMs?: number;
}

export function createWebApiClient(options: WebApiClientOptions = {}): WebApiClient {
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  return {
    baseUrl,
    async request<T>(path: string, requestOptions: ApiRequestOptions = {}): Promise<T> {
      if (!path.startsWith('/')) throw new ApiClientError('invalid_request', '请求路径必须以 / 开头。', 0);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const signal = requestOptions.signal ? AbortSignal.any([requestOptions.signal, controller.signal]) : controller.signal;
      let response: Response;
      try {
        const headers: Record<string, string> = { Accept: 'application/json', ...requestOptions.headers };
        let body: string | undefined;
        if (requestOptions.body !== undefined) {
          headers['Content-Type'] = 'application/json';
          body = JSON.stringify(requestOptions.body);
        }
        response = await fetchImpl(`${baseUrl}${path}`, {
          method: requestOptions.method ?? 'GET',
          credentials: 'include',
          headers,
          body,
          signal,
        });
      } catch (error) {
        const aborted = error instanceof DOMException && error.name === 'AbortError';
        throw new ApiClientError(
          aborted ? 'request_timeout' : 'network_error',
          aborted ? '请求超时，请稍后重试。' : '无法连接服务器，请检查网络或稍后重试。',
          0, undefined, true,
        );
      } finally {
        clearTimeout(timer);
      }
      let payload: any;
      try { payload = await response.json(); }
      catch { throw new ApiClientError('invalid_response', '服务器返回了无法解析的响应。', response.status, response.headers.get('x-request-id') ?? undefined); }
      const requestId = typeof payload?.requestId === 'string' ? payload.requestId : response.headers.get('x-request-id') ?? undefined;
      if (response.ok && payload?.ok === true) return payload.value as T;
      const error: WebApiErrorBody | undefined = payload?.error;
      throw new ApiClientError(
        typeof error?.code === 'string' ? error.code : 'internal_error',
        typeof error?.message === 'string' ? error.message : '服务暂时无法完成请求，请稍后重试。',
        response.status,
        requestId,
        Boolean(error?.retryable),
        error?.retryAfterSeconds,
        error?.details,
      );
    },
  };
}
