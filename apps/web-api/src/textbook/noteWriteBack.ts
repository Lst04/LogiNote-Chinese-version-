import type { Sql } from '../db.js';

export interface TextbookNoteRow { id: string; title: string; version: number; parentId: string | null; data: Record<string, unknown> }

export async function getNoteForTextbook(db: Sql, workspaceId: string, noteId: string): Promise<TextbookNoteRow | null> {
  const result = await db.query<{ id: string; title: string; version: number; data: Record<string, unknown>; deleted_at: Date | null; parent_id: string | null }>(
    'SELECT id, title, version, data, deleted_at, parent_id FROM notes WHERE workspace_id=$1 AND id=$2', [workspaceId, noteId]);
  const row = result.rows[0];
  if (!row || row.deleted_at) return null;
  return { id: row.id, title: row.title, version: row.version, parentId: row.parent_id ?? null, data: row.data ?? {} };
}

/** A desktop-compatible TextbookManifest written into `notes.data.textbook`. */
export interface TextbookManifestLike {
  schemaVersion: 1;
  textbookId: string;
  projectNoteId: string;
  rootProjectId: string;
  revisionId: string;
  regionId: string;
  createdAt: string;
  updatedAt: string;
  generationJobId?: string;
  chapters?: Array<{ id: string; title: string }>;
  sources?: Array<{ sourceId: string; kind: 'document'; id: string; title: string; version: string }>;
}

export interface TextbookBackReferenceInput {
  /** Job that generated the textbook (used as desktop textbookId/generationJobId/revision base). */
  jobId?: string;
  artifactId: string;
  sourceVersion: string;
  title: string;
  chapters: Array<{ id: string; title: string }>;
  sources?: Array<{ sourceId: string; title: string; documentId?: string; version?: string }>;
  createdAt?: string;
}

/** Builds the desktop TextbookManifest shape accepted by notes/validation.ts and core backup validation. */
export function buildTextbookManifest(input: TextbookBackReferenceInput & { projectNoteId: string; rootProjectId: string }): TextbookManifestLike {
  const at = input.createdAt ?? new Date().toISOString();
  const jobId = input.jobId ?? input.artifactId;
  return {
    schemaVersion: 1,
    textbookId: jobId,
    projectNoteId: input.projectNoteId,
    rootProjectId: input.rootProjectId,
    revisionId: `${jobId}-v1`,
    regionId: `book-${jobId}`,
    createdAt: at,
    updatedAt: at,
    generationJobId: jobId,
    chapters: input.chapters.map(chapter => ({ id: chapter.id, title: chapter.title })),
    ...(input.sources && input.sources.length > 0 ? {
      sources: input.sources.map(source => ({
        sourceId: source.sourceId, kind: 'document' as const, id: source.documentId ?? source.sourceId,
        title: source.title, version: source.version ?? source.sourceId,
      })),
    } : {}),
  };
}

/** Walks parent_id up to the root project note (cycle/invalid parents fall back to the note itself). */
export async function resolveRootProjectId(sql: Sql, workspaceId: string, note: { id: string; parentId: string | null }): Promise<string> {
  const seen = new Set<string>([note.id]);
  let currentId = note.id;
  let parentId = note.parentId;
  while (parentId) {
    if (seen.has(parentId)) break;
    seen.add(parentId);
    const result = await sql.query<{ id: string; parent_id: string | null; note_type: string }>(
      'SELECT id, parent_id, note_type FROM notes WHERE workspace_id=$1 AND id=$2 AND deleted_at IS NULL', [workspaceId, parentId]);
    const parent = result.rows[0];
    if (!parent || parent.note_type !== 'project') break;
    currentId = parent.id;
    parentId = parent.parent_id ?? null;
  }
  return currentId;
}

export interface TextbookWriteBackResult {
  writtenBack: boolean;
  /** True when the artifact is ready but its reference is not in the note (version changed or missing note). */
  writeBackPending: boolean;
  hasPendingReference: boolean;
  /** Backwards-compatible alias of writeBackPending (artifact exists and can be merged). */
  artifactReady: boolean;
  version?: number;
}

/**
 * Writes the generated textbook reference into the note's `data.textbook` field using the
 * desktop TextbookManifest shape, conditioned on the note version observed when generation
 * started. If the user edited the note meanwhile, the write is skipped and the artifact stays
 * available to merge explicitly (writeBackPending / hasPendingReference) — user text is never
 * overwritten.
 */
export async function writeTextbookBackReference(
  db: { transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T> },
  workspaceId: string, noteId: string, expectedVersion: number, reference: TextbookBackReferenceInput,
): Promise<TextbookWriteBackResult> {
  return db.transaction(async sql => {
    const locked = await sql.query<{ version: number; parent_id: string | null }>(
      'SELECT version, parent_id FROM notes WHERE workspace_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE', [workspaceId, noteId]);
    const current = locked.rows[0];
    if (!current) return { writtenBack: false, writeBackPending: true, hasPendingReference: true, artifactReady: true };
    if (current.version !== expectedVersion) return { writtenBack: false, writeBackPending: true, hasPendingReference: true, artifactReady: true };
    const rootProjectId = await resolveRootProjectId(sql, workspaceId, { id: noteId, parentId: current.parent_id ?? null });
    const manifest = buildTextbookManifest({ ...reference, projectNoteId: noteId, rootProjectId });
    const updated = await sql.query<{ version: number }>(
      `UPDATE notes SET data = data || jsonb_build_object('textbook', $3::jsonb), version=version+1, updated_at=now()
       WHERE workspace_id=$1 AND id=$2 AND version=$4 RETURNING version`,
      [workspaceId, noteId, JSON.stringify(manifest), expectedVersion]);
    if (!updated.rows[0]) return { writtenBack: false, writeBackPending: true, hasPendingReference: true, artifactReady: true };
    return { writtenBack: true, writeBackPending: false, hasPendingReference: false, artifactReady: false, version: updated.rows[0].version };
  });
}

/**
 * Explicit merge path: writes the generated manifest into the current note even if the note was
 * edited after generation started. When `expectedVersion` is provided it is still conditioned on
 * that version (409-style conflict signal via `versionConflict: true` when stale).
 */
export async function mergeTextbookReference(
  db: { transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T> },
  workspaceId: string, noteId: string, reference: TextbookBackReferenceInput,
  options: { expectedVersion?: number } = {},
): Promise<{ merged: boolean; versionConflict: boolean; version?: number; manifest?: TextbookManifestLike }> {
  return db.transaction(async sql => {
    const locked = await sql.query<{ version: number; parent_id: string | null }>(
      'SELECT version, parent_id FROM notes WHERE workspace_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE', [workspaceId, noteId]);
    const current = locked.rows[0];
    if (!current) return { merged: false, versionConflict: false };
    if (options.expectedVersion !== undefined && current.version !== options.expectedVersion) {
      return { merged: false, versionConflict: true, version: current.version };
    }
    const rootProjectId = await resolveRootProjectId(sql, workspaceId, { id: noteId, parentId: current.parent_id ?? null });
    const manifest = buildTextbookManifest({ ...reference, projectNoteId: noteId, rootProjectId });
    const updated = await sql.query<{ version: number }>(
      `UPDATE notes SET data = data || jsonb_build_object('textbook', $3::jsonb), version=version+1, updated_at=now()
       WHERE workspace_id=$1 AND id=$2 RETURNING version`,
      [workspaceId, noteId, JSON.stringify(manifest)]);
    if (!updated.rows[0]) return { merged: false, versionConflict: false };
    return { merged: true, versionConflict: false, version: updated.rows[0].version, manifest };
  });
}
