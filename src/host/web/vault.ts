import { ApiClientError, type WebApiClient } from './http';
import type {
  VaultAdapter, VaultDeltaInput, VaultImportPreview, VaultImportRestoreResult, VaultPersonalPatch,
  VaultReadingUpdate, VaultAppliedDelta,
} from '../types';

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function rememberVersions(versions: Record<string, number>, applied: VaultAppliedDelta['applied']): void {
  for (const entry of [...applied.upserts, ...applied.removed, ...applied.derivedLinks]) {
    if (typeof entry.version === 'number' && entry.version > 0) versions[entry.id] = entry.version;
  }
}

/**
 * Web vault adapter (HTTP /api/v1/notes/*). CSRF stays in memory; every save
 * carries an Idempotency-Key (callers may pass a stable key to reuse across
 * retries of the same request body). Conflicts surface as ApiClientError with
 * code `version_conflict` and details.conflicts.
 */
export function createWebVaultAdapter(client: WebApiClient, options: { getCsrfToken?: () => string | null; onSessionInvalid?: (message?: string) => void } = {}): VaultAdapter {
  let versionMap: Record<string, number> = {};
  const wrap = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); }
    catch (error) {
      if (error instanceof ApiClientError && (error.code === 'authentication_required' || error.code === 'csrf_invalid' || error.code === 'account_disabled')) {
        options.onSessionInvalid?.(error.message);
      }
      throw error;
    }
  };
  const mutation = <T>(path: string, body: unknown, extraHeaders: Record<string, string> = {}): Promise<T> => wrap(() => {
    const headers: Record<string, string> = { ...extraHeaders };
    const csrf = options.getCsrfToken?.();
    if (csrf) headers['X-CSRF-Token'] = csrf;
    return client.request<T>(path, { method: 'POST', body, headers });
  });
  return {
    async load() {
      const value = await wrap(() => client.request<{ notes: Array<Record<string, unknown>>; knowledgeLifecycle: unknown }>('/api/v1/notes'));
      const next: Record<string, number> = {};
      for (const note of value.notes) {
        if (typeof note.id === 'string' && typeof note.version === 'number') next[note.id] = note.version;
      }
      versionMap = next;
      return value;
    },
    async saveDelta(delta: VaultDeltaInput, requestOptions: { idempotencyKey?: string } = {}): Promise<VaultAppliedDelta> {
      const key = requestOptions.idempotencyKey ?? newIdempotencyKey();
      const result = await mutation<VaultAppliedDelta>('/api/v1/notes/delta', delta, { 'Idempotency-Key': key });
      rememberVersions(versionMap, result.applied);
      return result;
    },
    async savePersonalState(patches: VaultPersonalPatch[]) {
      const result = await mutation<{ versions: Array<{ noteId: string; version: number }> }>('/api/v1/notes/personal-state', { patches });
      for (const entry of result.versions) versionMap[entry.noteId] = entry.version;
      return result;
    },
    async saveReadingPositions(updates: VaultReadingUpdate[]) {
      const result = await mutation<{ versions: Array<{ noteId: string; version: number }> }>('/api/v1/notes/reading-positions', { updates });
      for (const entry of result.versions) versionMap[entry.noteId] = entry.version;
      return result;
    },
    async importPreview(notes) {
      return mutation<VaultImportPreview>('/api/v1/notes/import/preview', notes);
    },
    async importRestore(request, requestOptions: { idempotencyKey?: string } = {}) {
      const key = requestOptions.idempotencyKey ?? newIdempotencyKey();
      const result = await mutation<VaultImportRestoreResult>('/api/v1/notes/import/restore', request, { 'Idempotency-Key': key });
      return result;
    },
    versions() { return { ...versionMap }; },
    setVersions(versions: Record<string, number>) { versionMap = { ...versions }; },
  };
}

export { ApiClientError };
