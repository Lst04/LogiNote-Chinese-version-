import type { Capability } from './capabilities';
import type { HostTarget } from './target';

/** Platform health values shared with the API `/healthz` and `/readyz` contracts. */
export interface PlatformStatus {
  alive: boolean;
  ready: boolean;
  migrationVersion?: string;
  storage?: 'writable';
  error?: string;
}

export type UserRole = 'admin' | 'member';
export type UserStatus = 'pending' | 'active' | 'disabled';

export interface SessionUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
}

export interface SessionWorkspace { id: string; name: string }

export type SessionState =
  | { kind: 'guest' }
  | {
    kind: 'authenticated';
    user: SessionUser;
    workspace: SessionWorkspace;
    csrfToken: string;
    expiresAt: string;
  };

export interface AdminUserSummary {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
  createdAt: string;
}

export interface CreatedUserResult {
  user: AdminUserSummary;
  activationCode: string;
  expiresAt: string;
}

export interface IssuedActivationCode { activationCode: string; expiresAt: string }

export interface UserStateRecord {
  kind: string;
  value: Record<string, unknown>;
  version: number;
}

/** Auth/admin operations exposed to the Web host; Electron skips authentication entirely. */
export interface AuthAdapter {
  /** Current session or guest (never throws for guest; network errors propagate). */
  session(): Promise<SessionState>;
  signIn(email: string, password: string): Promise<SessionState>;
  activate(code: string, password: string): Promise<SessionState>;
  signOut(): Promise<void>;
  /** Drops the in-memory CSRF token (e.g. after a 401/403 csrf_invalid). */
  clearSession(): void;
  admin?: {
    listUsers(): Promise<AdminUserSummary[]>;
    createUser(input: { email: string; displayName: string; role?: UserRole }): Promise<CreatedUserResult>;
    regenerateActivationCode(userId: string): Promise<IssuedActivationCode>;
    disableUser(userId: string): Promise<AdminUserSummary>;
    enableUser(userId: string): Promise<AdminUserSummary>;
    updateUser(userId: string, input: { displayName?: string; role?: UserRole }): Promise<AdminUserSummary>;
  };
}

/** Versioned user-state aggregate adapter (Web: server; Electron: local user-state files). */
export interface UserStateAdapter {
  load(kind: string): Promise<UserStateRecord>;
  save(kind: string, value: Record<string, unknown>, expectedVersion: number | null): Promise<{ version: number }>;
}

/* ===== Notes vault (Phase 3) ===== */

export interface NoteConflict { id: string; expectedVersion: number | null; currentVersion: number | null }

/** Additive notes delta: `before` is the acknowledged baseline the edit was based on. */
export interface VaultDeltaInput {
  baseVersions: Record<string, number | null>;
  upserts: Array<{ note: Record<string, unknown>; before: Record<string, unknown> | null }>;
  removed: Array<{ id: string; before: Record<string, unknown> | null }>;
  derivedLinks?: Array<{ id: string; links: string[] }>;
  knowledgeMerges?: Array<{ sourceId: string; targetId: string }>;
}

export interface VaultAppliedDelta {
  applied: {
    upserts: Array<{ id: string; version: number }>;
    removed: Array<{ id: string; version: number }>;
    derivedLinks: Array<{ id: string; version: number }>;
  };
}

export interface VaultPersonalPatch {
  noteId: string;
  fields: Record<string, unknown>;
  expectedVersion?: number;
}

export interface VaultReadingUpdate {
  noteId: string;
  state: { revisionId: string; lastReadAt: string; blockAnchor?: string; scrollTop?: number };
}

export interface VaultImportPreview { total: number; added: number; existing: number }

export interface VaultImportRestoreResult { added: number; replaced: number; skipped: number }

/** Notes vault adapter (Web: HTTP delta/personal-state/import; Electron: local IPC delegate). */
export interface VaultAdapter {
  load(): Promise<{ notes: Array<Record<string, unknown>>; knowledgeLifecycle: unknown }>;
  saveDelta(delta: VaultDeltaInput, options?: { idempotencyKey?: string }): Promise<VaultAppliedDelta>;
  savePersonalState(patches: VaultPersonalPatch[]): Promise<{ versions: Array<{ noteId: string; version: number }> }>;
  saveReadingPositions(updates: VaultReadingUpdate[]): Promise<{ versions: Array<{ noteId: string; version: number }> }>;
  importPreview(notes: Array<Record<string, unknown>>): Promise<VaultImportPreview>;
  importRestore(request: { notes: Array<Record<string, unknown>>; mode: 'missing' | 'replace'; expected?: Array<Record<string, unknown>> }, options?: { idempotencyKey?: string }): Promise<VaultImportRestoreResult>;
  versions(): Record<string, number>;
  setVersions(versions: Record<string, number>): void;
}

/* ===== Document library (Phase 5/6) ===== */

export type HostDocumentStatus = 'uploaded' | 'queued' | 'parsing' | 'parsed' | 'failed' | 'cancelled';

export interface HostDocumentDto {
  id: string;
  title: string;
  originalFilename: string;
  fileType: string;
  mimeType: string;
  size: number;
  category: string;
  status: HostDocumentStatus;
  error: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  bindings: string[];
  parseJobId: string | null;
  parseJobStatus: string | null;
  parseJobProgress: number | null;
}

export interface HostJobView {
  id: string;
  kind: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  progress: number;
  error?: string;
  errorCode?: string;
  writeBackPending?: boolean;
  resultRef?: string;
  createdAt: string;
  updatedAt: string;
}

export type RetrievalScope = 'documents' | 'notes' | 'all';

export interface RetrievalSearchItem {
  kind: 'document' | 'note';
  documentId?: string;
  noteId?: string;
  chunkId: string;
  chunkIndex: number;
  title: string;
  text?: string;
  snippet: string;
  snippetHitStart?: number;
  score: number;
  semanticScore: number;
  keywordScore: number;
  sectionPath: string;
  locator: { charStart: number; charEnd: number; [key: string]: unknown };
  sourceVersion: string;
}

export interface RetrievalSearchResult {
  results: RetrievalSearchItem[];
  total: number;
  embeddingModel: string;
  embeddingVersion: string;
}

export interface DocumentStructureBlock {
  id: string;
  textStart: number;
  textEnd: number;
  kind: string;
  sectionPath: string;
  locator: Record<string, unknown>;
}

export interface DocumentStructure {
  documentId: string;
  sourceVersion: string | null;
  schemaVersion: number;
  structure: { docId: string; normalizedText: string; blocks: DocumentStructureBlock[]; preprocessing?: Record<string, unknown> };
}

export interface DocumentIndexStatus {
  status: 'not_indexed' | 'indexing' | 'indexed' | 'failed' | 'stale';
  sourceVersion: string | null;
  chunkCount: number;
  embeddingModel: string;
  embeddingVersion: string;
  indexedAt: string | null;
  currentModel: string;
  currentVersion: string;
  jobId: string | null;
  jobStatus: string | null;
  jobProgress: number | null;
  error?: string;
}

/** Document library adapter (Web: multipart upload/CRUD/content/jobs over HTTP; Electron: local IPC). */
export interface DocumentsAdapter {
  upload(file: File, metadata?: { title?: string; category?: string; projectNoteIds?: string[] }): Promise<{ document: HostDocumentDto; job: HostJobView }>;
  list(filters?: { category?: string; projectNoteId?: string; status?: string }): Promise<HostDocumentDto[]>;
  get(id: string): Promise<HostDocumentDto>;
  update(id: string, input: { title?: string; category?: string; projectNoteIds?: string[] }): Promise<HostDocumentDto>;
  remove(id: string): Promise<void>;
  parse(id: string): Promise<{ document: HostDocumentDto; job: HostJobView | null }>;
  cancelJob(id: string): Promise<{ status: string }>;
  job(id: string): Promise<HostJobView>;
  content(id: string, options?: { download?: boolean }): Promise<Blob>;
  /** Hybrid retrieval (documents/notes/all) over the caller's workspace. */
  search(input: { query: string; scope: RetrievalScope; documentIds?: string[]; noteIds?: string[]; limit?: number }): Promise<RetrievalSearchResult>;
  structure(id: string): Promise<DocumentStructure>;
  indexStatus(id: string): Promise<DocumentIndexStatus>;
  reindex(id: string, options?: { force?: boolean }): Promise<{ job: HostJobView | null; jobId: string }>;
}

/* ===== AI workflows (Phase 4) ===== */

export interface PublicLlmConfig {
  available: boolean;
  defaultProvider: string | null;
  providers: Array<{ id: string; name: string; models: string[]; defaultModel: string; visionModels: string[] }>;
  workflows: Array<{ id: string; provider: string; model: string }>;
  defaultModelWhitelist: Array<{ provider: string; model: string }>;
  missingReason: string | null;
}

export interface AiStreamChunk {
  type: 'content' | 'diagnostics' | 'activity' | 'response';
  text: string;
  activity?: { phase: 'reasoning' | 'responding' };
  result?: unknown;
}

export interface AiUsageSummary { inputTokens: number; outputTokens: number; estimated: boolean; calls: number }

export interface AiWorkflowResult { streamId: string | null; content: string; result?: unknown; usage?: AiUsageSummary }

export interface AiWorkflowOptions {
  signal?: AbortSignal;
  onStream?(streamId: string): void;
  onChunk?(chunk: AiStreamChunk): void;
  onActivity?(message: string): void;
}

/** Read-only LLM metadata + server-side workflow execution (Web: HTTP/SSE; Electron: existing IPC path). */
export interface LlmAdapter {
  config(): Promise<PublicLlmConfig>;
  preference(): Promise<{ provider: string | null; model: string | null; version: number }>;
  savePreference(provider: string | null, model: string | null, expectedVersion: number | null): Promise<{ version: number }>;
  runWorkflow(workflowId: string, input: Record<string, unknown>, options?: AiWorkflowOptions): Promise<AiWorkflowResult>;
}

/* ===== Generated artifacts (Phase 7) ===== */

export interface HostArtifactDto {
  id: string; kind: string; schemaVersion: number; noteId: string | null; documentId: string | null;
  sourceVersion: string | null; createdAt: string; updatedAt: string; externalized: boolean; payload: any;
}

export interface TextbookJobInput { projectNoteId: string; sourceDocumentIds?: string[]; goal?: string; chapterCount?: number }
export interface TextbookJobResult { jobId: string; status: string; progress: number; error?: string; errorCode?: string; writeBackPending?: boolean; resultRef?: string; reused?: boolean }

/** Textbook + progressive generation adapter (Web: server jobs/artifacts; Electron: local IPC). */
export interface TextbookAdapter {
  createJob(input: TextbookJobInput): Promise<{ job: any; reused: boolean; hasPendingReference?: boolean }>;
  listJobs(projectNoteId: string): Promise<TextbookJobResult[]>;
  /** Reference/write-back state for the note's latest textbook artifact. */
  referenceState?(projectNoteId: string): Promise<{ artifactReady: boolean; hasPendingReference: boolean; writeBackPending: boolean }>;
  /** Explicit merge of a pending textbook artifact reference into the note (version-conditioned when expectedVersion is given). */
  mergeReference?(artifactId: string, expectedVersion?: number): Promise<{ merged: boolean; version?: number }>;
  stopJob(jobId: string): Promise<{ status: string }>;
  listArtifacts(noteId: string): Promise<HostArtifactDto[]>;
  getArtifact(id: string): Promise<HostArtifactDto>;
  job(jobId: string): Promise<TextbookJobResult>;
  course(projectNoteId: string): Promise<{ course: HostArtifactDto | null; pages: HostArtifactDto[]; progress: Record<string, unknown> | null; job: any; pageCount: number }>;
  createCourse(input: { projectNoteId: string; sourceDocumentIds?: string[]; goal?: string; pageCount?: number; resume?: boolean }): Promise<{ job: any; reused: boolean }>;
}

/* ===== Learning loop (Phase 8) ===== */

export interface LearningEpisodeInput { id: string; type: string; occurredAt: string; payload: Record<string, unknown> }
export interface LearningEventInput { id: string; kind: string; occurredAt: string; payload: Record<string, unknown> }
export interface ReviewRecordInput { id: string; noteId: string; occurredAt: string; kind: string; payload: Record<string, unknown> }
export interface AppendResult { accepted: string[]; duplicated: string[] }
export interface ReviewAppendResult extends AppendResult { noteStates: Array<{ noteId: string; version: number }> }
export interface LearningAppendOptions { signal?: AbortSignal }

export interface CognitionItem { id: string; title?: string; text: string; kind?: string; tags?: string[]; [key: string]: unknown }
export interface CognitionRelation { id: string; sourceId: string; targetId: string; relation: string; reason?: string; [key: string]: unknown }
export interface CognitionRowView { id: string; revision: number; payload: Record<string, unknown>; deleted: boolean }
export interface CognitionRevisions { items: Array<{ id: string; revision: number }>; relations: Array<{ id: string; revision: number }> }
export type CognitionChange =
  | { kind: 'upsert_item'; item: CognitionItem }
  | { kind: 'delete_item'; id: string }
  | { kind: 'upsert_relation'; relation: CognitionRelation }
  | { kind: 'delete_relation'; id: string }
export interface CognitionPreview {
  items: CognitionRowView[];
  relations: CognitionRowView[];
  changes: CognitionChange[];
  candidateDigest: string;
  revisions: CognitionRevisions;
}
export interface CognitionState { items: CognitionRowView[]; relations: CognitionRowView[]; revisions: CognitionRevisions; version?: string }
export interface CognitionConfirmInput { candidateDigest: string; changes: CognitionChange[]; expectedRevisions: CognitionRevisions }
export interface CognitionConfirmResult { items: CognitionRowView[]; relations: CognitionRowView[]; revisions: CognitionRevisions }

export interface ProfileReadModel {
  profile: Record<string, unknown> | null;
  profileVersion: number;
  derived: Record<string, number>;
  evidenceSummary: string;
  timezone: string;
  asOfDate: string;
}
export interface MasteryNoteRow {
  noteId: string; title: string; band: string; reviewCount: number; lastReviewedAt: string | null;
  stability: number | null; difficulty: number | null; conceptMastery: number | null; conceptMasterySamples: number;
  consecutiveCorrect: number; consecutiveWrong: number; updatedAt: string;
}
export interface MasteryReadModel {
  timeline: Record<string, unknown>;
  notesMastery: MasteryNoteRow[];
  summary: { knowledgeCount: number; bands: Record<string, number>; dueToday: number };
  timezone: string;
  asOfDate: string;
}

/** Phase 8 learning-loop adapter (append events/review records, read models, style kinds). */
export interface LearningAdapter {
  appendEpisodes(input: { events: LearningEpisodeInput[] }): Promise<AppendResult>;
  appendEvents(input: { events: LearningEventInput[] }): Promise<AppendResult>;
  appendReviewRecords(input: { records: ReviewRecordInput[] }): Promise<ReviewAppendResult>;
  listReviewRecords(noteId?: string): Promise<Array<{ id: string; occurredAt: string; kind: string; noteId: string | null; payload: Record<string, unknown> }>>;
  listEpisodes(): Promise<Array<{ id: string; occurredAt: string; kind: string; payload: Record<string, unknown> }>>;
  profileReadModel(): Promise<ProfileReadModel>;
  masteryReadModel(noteId?: string): Promise<MasteryReadModel>;
  saveMasteryTimeline(timeline: Record<string, unknown>): Promise<{ artifactId: string; version: string }>;
  /** User-state style/wordcloud aggregates (server-backed). */
  loadStyleState(kind: string): Promise<UserStateRecord>;
  saveStyleState(kind: string, value: Record<string, unknown>, expectedVersion: number | null): Promise<{ version: number }>;
}

/** Phase 8 cognition preview→confirm adapter (no writes before explicit confirm). */
export interface CognitionAdapter {
  state(): Promise<CognitionState>;
  preview(changes: CognitionChange[]): Promise<CognitionPreview>;
  confirm(input: CognitionConfirmInput): Promise<CognitionConfirmResult>;
}

/**
 * Host adapter boundary: each host target implements the same interface;
 * Web uses HTTP/SSE, Electron delegates to the preload bridge.
 */
export interface HostAdapter {
  readonly target: HostTarget;
  hasCapability(capability: Capability): boolean;
  platform: {
    status(): Promise<PlatformStatus>;
  };
  auth: AuthAdapter;
  userState: UserStateAdapter;
  vault: VaultAdapter;
  llm: LlmAdapter;
  documents?: DocumentsAdapter;
  textbook?: TextbookAdapter;
  learning?: LearningAdapter;
  cognition?: CognitionAdapter;
}
