import type { VaultNotesDelta } from './vaultNoteDelta';
import {
  EMPTY_KNOWLEDGE_LIFECYCLE as CORE_EMPTY_KNOWLEDGE_LIFECYCLE,
  knowledgeDestination as coreKnowledgeDestination,
  knowledgeDisposition as coreKnowledgeDisposition,
  knowledgeName as coreKnowledgeName,
  migratedKnowledge as coreMigratedKnowledge,
  nextKnowledgeLifecycle as coreNextKnowledgeLifecycle,
  validateKnowledgeLifecycle as coreValidateKnowledgeLifecycle,
  type KnowledgeDisposition,
  type KnowledgeLifecycle,
} from '../../packages/core/src/knowledgeLifecycle';
import type { NoteItem } from '../types';

// Shared pure implementations live in packages/core; desktop keeps its existing export names.
export type { KnowledgeDisposition, KnowledgeLifecycle };
export const EMPTY_KNOWLEDGE_LIFECYCLE = CORE_EMPTY_KNOWLEDGE_LIFECYCLE;

let current: KnowledgeLifecycle = EMPTY_KNOWLEDGE_LIFECYCLE;
export const knowledgeName = coreKnowledgeName;
export function validateKnowledgeLifecycle(value: unknown): KnowledgeLifecycle { return coreValidateKnowledgeLifecycle(value); }
export function setKnowledgeLifecycle(value: unknown) { current = validateKnowledgeLifecycle(value); }
export function getKnowledgeLifecycle() { return current; }
export function knowledgeDisposition(file: KnowledgeLifecycle, id?: string, title?: string) {
  return coreKnowledgeDisposition(file, id, title);
}
export function knowledgeDestination(file: KnowledgeLifecycle, id: string): string | undefined {
  return coreKnowledgeDestination(file, id);
}
/** Private identity migration, not a claim that the old and new names are synonyms. */
export function migratedKnowledge<T extends Pick<NoteItem, 'id' | 'title' | 'aliases'>>(name: string, notes: readonly T[]): T | undefined {
  return coreMigratedKnowledge(current, name, notes as unknown as Array<Pick<NoteItem, 'id' | 'title' | 'aliases'>>) as T | undefined;
}
export function nextKnowledgeLifecycle(file: KnowledgeLifecycle, delta: VaultNotesDelta, at = new Date().toISOString()): KnowledgeLifecycle {
  return coreNextKnowledgeLifecycle(file, delta as never, at);
}
