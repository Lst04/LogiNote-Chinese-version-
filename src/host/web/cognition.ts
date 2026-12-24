import { ApiClientError, type WebApiClient } from './http';
import type { CognitionAdapter, CognitionChange, CognitionConfirmInput, CognitionConfirmResult, CognitionPreview, CognitionState } from '../types';

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Web cognition adapter: workspace-scoped read; preview (no writes) → explicit confirm (idempotent, revision-checked). */
export function createWebCognitionAdapter(client: WebApiClient, options: { getCsrfToken?: () => string | null; onSessionInvalid?: (message?: string) => void } = {}): CognitionAdapter {
  const wrap = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); } catch (error) {
      if (error instanceof ApiClientError && ['authentication_required', 'csrf_invalid', 'account_disabled'].includes(error.code)) options.onSessionInvalid?.(error.message);
      throw error;
    }
  };
  const csrf = (): Record<string, string> => {
    const token = options.getCsrfToken?.();
    return token ? { 'X-CSRF-Token': token } : {};
  };
  return {
    async state(): Promise<CognitionState> {
      return wrap(() => client.request<CognitionState>('/api/v1/cognition'));
    },
    async preview(changes: CognitionChange[]): Promise<CognitionPreview> {
      return wrap(() => client.request<CognitionPreview>('/api/v1/cognition/preview', { method: 'POST', body: { changes }, headers: csrf() }));
    },
    async confirm(input: CognitionConfirmInput): Promise<CognitionConfirmResult> {
      return wrap(() => client.request<CognitionConfirmResult>('/api/v1/cognition/confirm', {
        method: 'POST', body: input, headers: { 'Idempotency-Key': newIdempotencyKey(), ...csrf() },
      }));
    },
  };
}
