import { ApiClientError, type WebApiClient } from './http';
import type { TextbookAdapter } from '../types';

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Web textbook adapter: server-side generation jobs + artifact reads (no online evidence/host render). */
export function createWebTextbookAdapter(client: WebApiClient, options: { getCsrfToken?: () => string | null; onSessionInvalid?: (message?: string) => void } = {}): TextbookAdapter {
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
    async createJob(input) {
      return wrap(() => client.request<{ job: any; reused: boolean }>('/api/v1/textbook/jobs', {
        method: 'POST', body: input, headers: { 'Idempotency-Key': newIdempotencyKey(), ...csrf() },
      }));
    },
    async listJobs(projectNoteId) {
      return wrap(async () => (await client.request<{ jobs: any[]; artifactReady: boolean }>(`/api/v1/textbook/jobs?projectNoteId=${encodeURIComponent(projectNoteId)}`)).jobs);
    },
    async referenceState(projectNoteId) {
      return wrap(async () => {
        const value = await client.request<{ jobs: any[]; artifactReady: boolean; hasPendingReference?: boolean; writeBackPending?: boolean }>(`/api/v1/textbook/jobs?projectNoteId=${encodeURIComponent(projectNoteId)}`);
        const pending = Boolean(value.hasPendingReference ?? value.writeBackPending);
        return { artifactReady: Boolean(value.artifactReady), hasPendingReference: pending, writeBackPending: pending };
      });
    },
    async mergeReference(artifactId, expectedVersion) {
      return wrap(() => client.request<{ merged: boolean; version?: number }>(`/api/v1/generated-artifacts/${encodeURIComponent(artifactId)}/merge-reference`, {
        method: 'POST', body: expectedVersion !== undefined ? { expectedVersion } : {}, headers: { ...csrf() },
      }));
    },
    async stopJob(jobId) {
      return wrap(() => client.request<{ status: string }>(`/api/v1/textbook/jobs/${encodeURIComponent(jobId)}/stop`, {
        method: 'POST', body: {}, headers: { 'Idempotency-Key': newIdempotencyKey(), ...csrf() },
      }));
    },
    async listArtifacts(noteId) {
      return wrap(async () => (await client.request<{ artifacts: any[] }>(`/api/v1/generated-artifacts?noteId=${encodeURIComponent(noteId)}`)).artifacts);
    },
    async getArtifact(id) {
      return wrap(async () => (await client.request<{ artifact: any }>(`/api/v1/generated-artifacts/${encodeURIComponent(id)}`)).artifact);
    },
    async job(jobId) {
      return wrap(() => client.request<any>(`/api/v1/jobs/${encodeURIComponent(jobId)}`));
    },
    async course(projectNoteId) {
      return wrap(() => client.request<any>(`/api/v1/progressive/courses/${encodeURIComponent(projectNoteId)}`));
    },
    async createCourse(input) {
      return wrap(() => client.request<{ job: any; reused: boolean }>('/api/v1/progressive/courses', {
        method: 'POST', body: input, headers: { 'Idempotency-Key': newIdempotencyKey(), ...csrf() },
      }));
    },
  };
}
