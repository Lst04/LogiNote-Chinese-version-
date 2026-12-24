/**
 * Shared portable note / user-state types.
 *
 * These are structural minimums (no DOM, Electron or Node-runtime imports) so
 * desktop `NoteItem` values remain assignable without pulling the desktop type
 * graph into the Web API.
 */
export type NoteType = 'project' | 'knowledge';

export interface NoteLike {
  id: string;
  title: string;
  content: string;
  noteType: NoteType;
  createdAt: string;
  updatedAt: string;
  parentId?: string;
  tags?: string[];
  aliases?: string[];
  links?: string[];
  backlinks?: string[];
  dueDates?: readonly unknown[];
  argumentDocs?: readonly unknown[];
}

/** Personal note state record as stored outside the sharable note content. */
export interface UserNoteStateLike {
  argumentFlowStructures?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface NoteBackupRestoreResult {
  added: number;
  replaced: number;
  skipped: number;
}

export type NoteBackupRestoreMode = 'missing' | 'replace';

export interface NoteBackupRestoreRequest<T extends NoteLike = NoteLike> {
  notes: T[];
  mode: NoteBackupRestoreMode;
  /** The preview's baseline, checked again before replacing any live note. */
  expected: T[];
}

export interface NoteBackupPreview {
  added: number;
  existing: number;
}

/** Minimal flow-argument structure read from private user-state snapshots. */
export type ArgumentRole = 'claim' | 'premise' | 'background' | 'method';

export interface FlowArgumentStructure {
  version: 1;
  nodes: Array<{ id: string; role: ArgumentRole; text: string; rawQuote: string }>;
  arguments: Array<{ id: string; claim: string; support: string[]; oppose: string[]; status: 'argued' | 'stated_only' | 'incomplete' }>;
  relations: Array<{ id: string; kind: 'context' | 'method_for' | 'relates'; from: string; to: string; reason: string }>;
  unresolved: Array<{ nodeId?: string; reason: string }>;
}

export interface FlowArgumentGraph {
  nodes: Array<{ id: string; text: string; role?: string }>;
  edges: Array<{ source: string; target: string; relation: string; reason?: string }>;
}

export interface PlanResearchSource {
  id: string;
  title: string;
  url: string;
  excerpt: string;
  coverage: 'page-excerpt' | 'abstract';
  publishedAt?: string;
}

export interface PlanResearchBundle {
  subject: string;
  retrievedAt: string;
  queries: string[];
  sources: PlanResearchSource[];
  warnings: string[];
}
