import { HOST_TARGET, type HostTarget } from './target';

/**
 * Single capability whitelist per host (Q34). Every not-yet-migrated desktop
 * capability stays hidden on Web until its phase adds it here; Web never
 * renders a fake-enabled entry.
 */
export type Capability =
  | 'platform-status'
  | 'auth'
  | 'settings'
  | 'profile'
  | 'knowledge_lifecycle'
  | 'notes'
  | 'note-backup'
  | 'plan'
  | 'review'
  | 'learn'
  | 'cognition'
  | 'textbook'
  | 'documents'
  | 'documents:search'
  | 'documents:reindex'
  | 'progressive'
  | 'quick-check'
  | 'read-models'
  | 'report-export'
  | 'ai'
  | 'llm-config'
  | 'llm-preference'
  | 'ai:plan-generation'
  | 'ai:study-task-generation'
  | 'agent'
  | 'community'
  | 'resource-workbench'
  | 'argument-editor'
  | 'scene'
  | 'local-stt'
  | 'h5p';

/** Desktop keeps every existing capability unchanged. */
export const ELECTRON_CAPABILITIES: readonly Capability[] = [
  'platform-status',
  'auth',
  'settings',
  'profile',
  'knowledge_lifecycle',
  'notes',
  'note-backup',
  'plan',
  'review',
  'learn',
  'cognition',
  'textbook',
  'documents',
  'quick-check',
  'read-models',
  'report-export',
  'ai',
  'llm-config',
  'llm-preference',
  'ai:plan-generation',
  'ai:study-task-generation',
  'agent',
  'community',
  'resource-workbench',
  'argument-editor',
  'scene',
  'local-stt',
  'h5p',
];

/** Phase 2 Web capabilities: login/activation, admin accounts, settings/profile/knowledge_lifecycle. */
export const WEB_CAPABILITIES: readonly Capability[] = [
  'platform-status',
  'auth',
  'settings',
  'profile',
  'knowledge_lifecycle',
  'notes',
  'note-backup',
  'llm-config',
  'llm-preference',
  'ai:plan-generation',
  'ai:study-task-generation',
  'documents',
  'documents:search',
  'documents:reindex',
  'textbook',
  'progressive',
  'quick-check',
  'review',
  'cognition',
  'read-models',
  'report-export',
];

const CAPABILITIES: Record<HostTarget, ReadonlySet<Capability>> = {
  electron: new Set(ELECTRON_CAPABILITIES),
  web: new Set(WEB_CAPABILITIES),
};

export function enabledCapabilities(host: HostTarget = HOST_TARGET): Capability[] {
  return [...CAPABILITIES[host]];
}

export function isCapabilityEnabled(capability: Capability, host: HostTarget = HOST_TARGET): boolean {
  return CAPABILITIES[host].has(capability);
}

/** Capabilities explicitly hidden on Web (kept for UI gating/tests). */
export const WEB_HIDDEN_CAPABILITIES: readonly Capability[] = ELECTRON_CAPABILITIES.filter(
  capability => !CAPABILITIES.web.has(capability),
);
