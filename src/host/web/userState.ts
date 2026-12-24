import type { UserStateAdapter, UserStateRecord } from '../types';
import { ApiClientError, type WebApiClient } from './http';

/** Web user-state adapter: reads/writes versioned aggregates on the server (online-first, no local fallback). */
function isSessionInvalid(error: unknown): boolean {
  return error instanceof ApiClientError && (error.code === 'authentication_required' || error.code === 'csrf_invalid' || error.code === 'account_disabled');
}

export function createWebUserStateAdapter(client: WebApiClient, options: { getCsrfToken?: () => string | null; onSessionInvalid?: (message?: string) => void } = {}): UserStateAdapter {
  const wrap = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); }
    catch (error) {
      if (isSessionInvalid(error)) options.onSessionInvalid?.((error as ApiClientError).message);
      throw error;
    }
  };
  return {
    async load(kind: string): Promise<UserStateRecord> {
      return wrap(() => client.request<UserStateRecord>(`/api/v1/user-state/${encodeURIComponent(kind)}`));
    },
    async save(kind: string, value: Record<string, unknown>, expectedVersion: number | null): Promise<{ version: number }> {
      return wrap(() => {
        const csrf = options.getCsrfToken?.();
        return client.request<{ version: number }>(`/api/v1/user-state/${encodeURIComponent(kind)}`, {
          method: 'PUT',
          body: { value, expectedVersion },
          headers: csrf ? { 'X-CSRF-Token': csrf } : {},
        });
      });
    },
  };
}
