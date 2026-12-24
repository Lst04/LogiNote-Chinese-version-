import { ApiClientError, type WebApiClient } from './http';
import type {
  AdminUserSummary, AuthAdapter, CreatedUserResult, IssuedActivationCode, SessionState, UserRole,
} from '../types';

function newIdempotencyKey(): string {
  // crypto.randomUUID is available in secure contexts and localhost; fall back to getRandomValues.
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Web auth/admin adapter. The CSRF token lives only in memory on this object
 * (never localStorage/sessionStorage); mutations attach X-CSRF-Token and
 * idempotent admin writes attach a fresh Idempotency-Key.
 */
export function createWebAuthAdapter(client: WebApiClient, options: {
  onSessionInvalid?: (message?: string) => void;
  getCsrfToken?: () => string | null;
  setCsrfToken?: (token: string | null) => void;
} = {}): AuthAdapter {
  let csrfToken: string | null = null;
  let session: SessionState = { kind: 'guest' };
  const readCsrf = (): string | null => (options.getCsrfToken ? options.getCsrfToken() : csrfToken);
  const writeCsrf = (value: string | null): void => {
    csrfToken = value;
    options.setCsrfToken?.(value);
  };

  const applySession = (next: SessionState): SessionState => {
    session = next;
    writeCsrf(next.kind === 'authenticated' ? next.csrfToken : null);
    return next;
  };
  const refreshSession = async (): Promise<SessionState> => {
    const next = await client.request<SessionState>('/api/v1/auth/session');
    return applySession(next);
  };
  const mutate = async <T>(path: string, body: unknown, options2: { idempotent?: boolean; method?: 'POST' | 'PUT' | 'PATCH' } = {}): Promise<T> => {
    const headers: Record<string, string> = {};
    const token = readCsrf();
    if (token) headers['X-CSRF-Token'] = token;
    if (options2.idempotent) headers['Idempotency-Key'] = newIdempotencyKey();
    try {
      return await client.request<T>(path, { method: options2.method ?? 'POST', body, headers });
    } catch (error) {
      if (error instanceof ApiClientError && (error.status === 401 || (error.status === 403 && error.code === 'csrf_invalid'))) {
        writeCsrf(null);
        session = { kind: 'guest' };
        options.onSessionInvalid?.(error.message);
      }
      throw error;
    }
  };

  return {
    async session() { return refreshSession(); },
    async signIn(email, password) {
      const next = await client.request<SessionState>('/api/v1/auth/sign-in', { method: 'POST', body: { email, password } });
      return applySession(next);
    },
    async activate(code, password) {
      const next = await client.request<SessionState>('/api/v1/auth/activate', { method: 'POST', body: { code, password } });
      return applySession(next);
    },
    async signOut() {
      try {
        if (session.kind === 'authenticated') await mutate('/api/v1/auth/sign-out', {});
      } finally {
        applySession({ kind: 'guest' });
      }
    },
    clearSession() {
      writeCsrf(null);
      session = { kind: 'guest' };
    },
    admin: {
      async listUsers() {
        const value = await client.request<{ users: AdminUserSummary[] }>('/api/v1/admin/users');
        return value.users;
      },
      async createUser(input: { email: string; displayName: string; role?: UserRole }) {
        return mutate<CreatedUserResult>('/api/v1/admin/users', { ...input }, { idempotent: true });
      },
      async regenerateActivationCode(userId: string) {
        return mutate<IssuedActivationCode>(`/api/v1/admin/users/${encodeURIComponent(userId)}/activation-code`, {}, { idempotent: true });
      },
      async disableUser(userId: string) {
        const value = await mutate<{ user: AdminUserSummary }>(`/api/v1/admin/users/${encodeURIComponent(userId)}/disable`, {}, { idempotent: true });
        return value.user;
      },
      async enableUser(userId: string) {
        const value = await mutate<{ user: AdminUserSummary }>(`/api/v1/admin/users/${encodeURIComponent(userId)}/enable`, {}, { idempotent: true });
        return value.user;
      },
      async updateUser(userId: string, input: { displayName?: string; role?: UserRole }) {
        const value = await mutate<{ user: AdminUserSummary }>(`/api/v1/admin/users/${encodeURIComponent(userId)}`, { ...input }, { idempotent: true, method: 'PATCH' });
        return value.user;
      },
    },
  };
}
