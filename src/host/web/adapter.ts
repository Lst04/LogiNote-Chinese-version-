import { isCapabilityEnabled, type Capability } from '../capabilities';
import type { HostAdapter, PlatformStatus } from '../types';
import { createWebApiClient, type WebApiClient } from './http';
import { createWebAuthAdapter } from './auth';
import { createWebUserStateAdapter } from './userState';
import { createWebVaultAdapter } from './vault';
import { createWebLlmAdapter } from './llm';
import { createWebDocumentsAdapter } from './documents';
import { createWebTextbookAdapter } from './textbook';
import { createWebLearningAdapter } from './learning';
import { createWebCognitionAdapter } from './cognition';

interface HealthValue { status: 'alive' }
interface ReadyValue { status: 'ready'; migrationVersion: string; storage: 'writable' }

/**
 * Web host adapter: platform health, session auth/admin and user-state
 * aggregates over HTTP. Online-first by design; no local data fallback exists.
 */
export function createWebHostAdapter(client: WebApiClient = createWebApiClient(), options: { onSessionInvalid?: (message?: string) => void } = {}): HostAdapter {
  // CSRF token is held only in memory inside this closure for the lifetime of the page.
  let csrfToken: string | null = null;
  const auth = createWebAuthAdapter(client, {
    onSessionInvalid: options.onSessionInvalid,
    getCsrfToken: () => csrfToken,
    setCsrfToken: value => { csrfToken = value; },
  });
  // auth, user-state and vault all report session loss (401/403) through one callback so the shell returns to login.
  const userState = createWebUserStateAdapter(client, { getCsrfToken: () => csrfToken, onSessionInvalid: options.onSessionInvalid });
  const vault = createWebVaultAdapter(client, { getCsrfToken: () => csrfToken, onSessionInvalid: options.onSessionInvalid });
  const llm = createWebLlmAdapter(client, { getCsrfToken: () => csrfToken, onSessionInvalid: options.onSessionInvalid });
  const documents = createWebDocumentsAdapter(client, { getCsrfToken: () => csrfToken, onSessionInvalid: options.onSessionInvalid });
  const textbook = createWebTextbookAdapter(client, { getCsrfToken: () => csrfToken, onSessionInvalid: options.onSessionInvalid });
  const learning = createWebLearningAdapter(client, { getCsrfToken: () => csrfToken, onSessionInvalid: options.onSessionInvalid });
  const cognition = createWebCognitionAdapter(client, { getCsrfToken: () => csrfToken, onSessionInvalid: options.onSessionInvalid });
  return {
    target: 'web',
    hasCapability: (capability: Capability) => isCapabilityEnabled(capability, 'web'),
    platform: {
      async status(): Promise<PlatformStatus> {
        try {
          const [alive, ready] = await Promise.all([
            client.request<HealthValue>('/healthz'),
            client.request<ReadyValue>('/readyz').catch((error: unknown) => {
              if (error instanceof Error) return undefined;
              throw error;
            }),
          ]);
          if (ready) {
            return { alive: alive.status === 'alive', ready: true, migrationVersion: ready.migrationVersion, storage: ready.storage };
          }
          return { alive: alive.status === 'alive', ready: false, error: '服务尚未就绪，请稍后重试。' };
        } catch (error) {
          return { alive: false, ready: false, error: error instanceof Error ? error.message : '无法连接服务器。' };
        }
      },
    },
    auth,
    userState,
    vault,
    llm,
    documents,
    textbook,
    learning,
    cognition,
  };
}
