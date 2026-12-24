import { ApiClientError, type WebApiClient } from './http';
import type {
  AppendResult, LearningAdapter, LearningEpisodeInput, LearningEventInput, MasteryReadModel, ProfileReadModel,
  ReviewAppendResult, ReviewRecordInput, UserStateRecord,
} from '../types';

/** Web learning-loop adapter: append-only events, review records + DSR, read models, style kinds. */
export function createWebLearningAdapter(client: WebApiClient, options: { getCsrfToken?: () => string | null; onSessionInvalid?: (message?: string) => void } = {}): LearningAdapter {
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
    async appendEpisodes(input: { events: LearningEpisodeInput[] }): Promise<AppendResult> {
      return wrap(() => client.request<AppendResult>('/api/v1/learning/episodes', { method: 'POST', body: input, headers: csrf() }));
    },
    async appendEvents(input: { events: LearningEventInput[] }): Promise<AppendResult> {
      return wrap(() => client.request<AppendResult>('/api/v1/learning/events', { method: 'POST', body: input, headers: csrf() }));
    },
    async appendReviewRecords(input: { records: ReviewRecordInput[] }): Promise<ReviewAppendResult> {
      return wrap(() => client.request<ReviewAppendResult>('/api/v1/review/records', { method: 'POST', body: input, headers: csrf() }));
    },
    async listReviewRecords(noteId?: string): Promise<Array<{ id: string; occurredAt: string; kind: string; noteId: string | null; payload: Record<string, unknown> }>> {
      return wrap(async () => {
        const suffix = noteId ? `?noteId=${encodeURIComponent(noteId)}` : '';
        return (await client.request<{ records: Array<{ id: string; occurredAt: string; kind: string; noteId: string | null; payload: Record<string, unknown> }> }>(`/api/v1/review/records${suffix}`)).records;
      });
    },
    async listEpisodes(): Promise<Array<{ id: string; occurredAt: string; kind: string; payload: Record<string, unknown> }>> {
      return wrap(async () => (await client.request<{ episodes: Array<{ id: string; occurredAt: string; kind: string; payload: Record<string, unknown> }> }>('/api/v1/learning/episodes')).episodes);
    },
    async profileReadModel(): Promise<ProfileReadModel> {
      return wrap(() => client.request<ProfileReadModel>('/api/v1/profile/read-model'));
    },
    async masteryReadModel(noteId?: string): Promise<MasteryReadModel> {
      return wrap(() => client.request<MasteryReadModel>(`/api/v1/mastery/read-model${noteId ? `?noteId=${encodeURIComponent(noteId)}` : ''}`));
    },
    async saveMasteryTimeline(timeline: Record<string, unknown>): Promise<{ artifactId: string; version: string }> {
      return wrap(() => client.request<{ artifactId: string; version: string }>('/api/v1/mastery/timeline', { method: 'PUT', body: { timeline }, headers: csrf() }));
    },
    async loadStyleState(kind: string): Promise<UserStateRecord> {
      return wrap(() => client.request<UserStateRecord>(`/api/v1/user-state/${encodeURIComponent(kind)}`));
    },
    async saveStyleState(kind: string, value: Record<string, unknown>, expectedVersion: number | null): Promise<{ version: number }> {
      return wrap(() => client.request<{ version: number }>(`/api/v1/user-state/${encodeURIComponent(kind)}`, {
        method: 'PUT', body: { value, expectedVersion }, headers: csrf(),
      }));
    },
  };
}
