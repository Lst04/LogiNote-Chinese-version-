import { ApiClientError, type WebApiClient } from './http';
import type { DocumentsAdapter, DocumentIndexStatus, DocumentStructure, HostDocumentDto, HostJobView, RetrievalScope, RetrievalSearchResult } from '../types';

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function isSessionInvalidCode(code: string): boolean {
  return code === 'authentication_required' || code === 'csrf_invalid' || code === 'account_disabled';
}

async function errorFromResponse(response: Response): Promise<ApiClientError> {
  let payload: any = null;
  try { payload = await response.json(); } catch { /* non-JSON */ }
  const error = payload?.error;
  return new ApiClientError(
    typeof error?.code === 'string' ? error.code : 'internal_error',
    typeof error?.message === 'string' ? error.message : '请求失败，请稍后重试。',
    response.status,
    payload?.requestId ?? response.headers.get('x-request-id') ?? undefined,
    Boolean(error?.retryable),
    error?.retryAfterSeconds,
    error?.details,
  );
}

/**
 * Web documents adapter: multipart upload (streaming, Idempotency-Key + CSRF),
 * list/detail/patch/delete/parse, authenticated content blob download and job
 * status polling. No storage paths or local file system access exist in Web.
 */
export function createWebDocumentsAdapter(
  client: WebApiClient,
  options: { getCsrfToken?: () => string | null; onSessionInvalid?: (message?: string) => void; fetchImpl?: typeof fetch } = {},
): DocumentsAdapter {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = client.baseUrl.replace(/\/+$/, '');
  const guard = (error: unknown): never => {
    if (error instanceof ApiClientError && isSessionInvalidCode(error.code)) options.onSessionInvalid?.(error.message);
    throw error;
  };
  const wrap = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); } catch (error) { return guard(error); }
  };
  const csrfHeaders = (): Record<string, string> => {
    const csrf = options.getCsrfToken?.();
    return csrf ? { 'X-CSRF-Token': csrf } : {};
  };
  return {
    async upload(file, metadata = {}) {
      return wrap(async () => {
        const form = new FormData();
        const meta: Record<string, unknown> = {};
        if (metadata.title !== undefined && metadata.title.trim() !== '') meta.title = metadata.title.trim();
        if (metadata.category !== undefined && metadata.category.trim() !== '') meta.category = metadata.category.trim();
        if (metadata.projectNoteIds && metadata.projectNoteIds.length > 0) meta.projectNoteIds = metadata.projectNoteIds;
        if (Object.keys(meta).length > 0) form.set('metadata', JSON.stringify(meta));
        form.set('file', file, file.name);
        let response: Response;
        try {
          response = await fetchImpl(`${baseUrl}/api/v1/documents`, {
            method: 'POST',
            credentials: 'include',
            headers: { Accept: 'application/json', 'Idempotency-Key': newIdempotencyKey(), ...csrfHeaders() },
            body: form,
          });
        } catch {
          throw new ApiClientError('network_error', '无法连接服务器，请检查网络后重试。', 0, undefined, true);
        }
        if (!response.ok) throw await errorFromResponse(response);
        const payload = await response.json().catch(() => null);
        if (!payload?.ok) throw new ApiClientError('invalid_response', '服务器返回了无法解析的响应。', response.status);
        return payload.value as { document: HostDocumentDto; job: HostJobView };
      });
    },
    async list(filters = {}) {
      return wrap(async () => {
        const params = new URLSearchParams();
        if (filters.category) params.set('category', filters.category);
        if (filters.projectNoteId) params.set('projectNoteId', filters.projectNoteId);
        if (filters.status) params.set('status', filters.status);
        const suffix = params.toString() ? `?${params.toString()}` : '';
        const value = await client.request<{ documents: HostDocumentDto[] }>(`/api/v1/documents${suffix}`);
        return value.documents;
      });
    },
    async get(id) {
      return wrap(() => client.request<HostDocumentDto>(`/api/v1/documents/${encodeURIComponent(id)}`));
    },
    async update(id, input) {
      return wrap(() => client.request<HostDocumentDto>(`/api/v1/documents/${encodeURIComponent(id)}`, {
        method: 'PATCH', body: input, headers: csrfHeaders(),
      }));
    },
    async remove(id) {
      await wrap(() => client.request<{ deleted: boolean }>(`/api/v1/documents/${encodeURIComponent(id)}`, {
        method: 'DELETE', headers: csrfHeaders(),
      }));
    },
    async parse(id) {
      return wrap(() => client.request<{ document: HostDocumentDto; job: HostJobView | null }>(`/api/v1/documents/${encodeURIComponent(id)}/parse`, {
        method: 'POST', body: {}, headers: { 'Idempotency-Key': newIdempotencyKey(), ...csrfHeaders() },
      }));
    },
    async cancelJob(id) {
      return wrap(() => client.request<{ status: string }>(`/api/v1/jobs/${encodeURIComponent(id)}/cancel`, {
        method: 'POST', body: {}, headers: csrfHeaders(),
      }));
    },
    async job(id) {
      return wrap(() => client.request<HostJobView>(`/api/v1/jobs/${encodeURIComponent(id)}`));
    },
    async search(input) {
      return wrap(() => client.request<RetrievalSearchResult>('/api/v1/rag/search', {
        method: 'POST',
        body: { query: input.query, scope: input.scope, ...(input.documentIds ? { documentIds: input.documentIds } : {}), ...(input.noteIds ? { noteIds: input.noteIds } : {}), ...(input.limit ? { limit: input.limit } : {}) },
        headers: csrfHeaders(),
      }));
    },
    async structure(id) {
      return wrap(() => client.request<DocumentStructure>(`/api/v1/documents/${encodeURIComponent(id)}/structure`));
    },
    async indexStatus(id) {
      return wrap(() => client.request<DocumentIndexStatus>(`/api/v1/documents/${encodeURIComponent(id)}/index-status`));
    },
    async reindex(id, options = {}) {
      return wrap(() => client.request<{ job: HostJobView | null; jobId: string }>(`/api/v1/documents/${encodeURIComponent(id)}/reindex`, {
        method: 'POST', body: { ...(options.force ? { force: true } : {}) }, headers: { 'Idempotency-Key': newIdempotencyKey(), ...csrfHeaders() },
      }));
    },
    async content(id, contentOptions = {}) {
      return wrap(async () => {
        const suffix = contentOptions.download ? '?download=1' : '';
        let response: Response;
        try {
          response = await fetchImpl(`${baseUrl}/api/v1/documents/${encodeURIComponent(id)}/content${suffix}`, {
            method: 'GET', credentials: 'include', headers: { Accept: '*/*' },
          });
        } catch {
          throw new ApiClientError('network_error', '无法连接服务器，请检查网络后重试。', 0, undefined, true);
        }
        if (!response.ok) throw await errorFromResponse(response);
        return response.blob();
      });
    },
  };
}
