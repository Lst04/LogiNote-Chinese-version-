import type { Sql } from '../db.js';

export interface NoteRow {
  workspace_id: string;
  id: string;
  title: string;
  content: string;
  note_type: 'project' | 'knowledge';
  parent_id: string | null;
  created_at: string;
  updated_at: string;
  version: number;
  deleted_at: Date | null;
  schema_version: number;
  data: Record<string, unknown>;
  legacy: Record<string, unknown>;
  updated_by: string | null;
}

export interface NoteStateRow {
  workspace_id: string;
  note_id: string;
  user_id: string;
  data: Record<string, unknown>;
  version: number;
  updated_at: Date;
}

/** Serializes concurrent writers of the same note ids (including create-only races). */
export async function lockNoteIds(sql: Sql, workspaceId: string, ids: readonly string[]): Promise<void> {
  const sorted = [...new Set(ids)].sort();
  for (const id of sorted) {
    await sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`loginote:note:${workspaceId}:${id}`]);
  }
}

export async function lockWorkspaceImports(sql: Sql, workspaceId: string): Promise<void> {
  await sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`loginote:notes-import:${workspaceId}`]);
}

export async function listNotes(sql: Sql, workspaceId: string, options: { includeDeleted?: boolean } = {}): Promise<NoteRow[]> {
  const result = await sql.query<NoteRow>(
    `SELECT * FROM notes WHERE workspace_id=$1${options.includeDeleted ? '' : ' AND deleted_at IS NULL'} ORDER BY created_at, id`, [workspaceId]);
  return result.rows;
}

export async function listNoteIds(sql: Sql, workspaceId: string): Promise<string[]> {
  const result = await sql.query<{ id: string }>('SELECT id FROM notes WHERE workspace_id=$1', [workspaceId]);
  return result.rows.map(row => row.id);
}

export async function selectNotesForUpdate(sql: Sql, workspaceId: string, ids: readonly string[]): Promise<Map<string, NoteRow>> {
  if (ids.length === 0) return new Map();
  const result = await sql.query<NoteRow>(
    'SELECT * FROM notes WHERE workspace_id=$1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE', [workspaceId, [...new Set(ids)].sort()]);
  return new Map(result.rows.map(row => [row.id, row]));
}

export async function listUserStates(sql: Sql, workspaceId: string, userId: string): Promise<Map<string, NoteStateRow>> {
  const result = await sql.query<NoteStateRow>('SELECT * FROM note_user_states WHERE workspace_id=$1 AND user_id=$2', [workspaceId, userId]);
  return new Map(result.rows.map(row => [row.note_id, row]));
}

export async function selectUserStatesForUpdate(sql: Sql, workspaceId: string, userId: string, noteIds: readonly string[]): Promise<Map<string, NoteStateRow>> {
  if (noteIds.length === 0) return new Map();
  const result = await sql.query<NoteStateRow>(
    'SELECT * FROM note_user_states WHERE workspace_id=$1 AND user_id=$2 AND note_id = ANY($3::text[]) ORDER BY note_id FOR UPDATE',
    [workspaceId, userId, [...new Set(noteIds)].sort()]);
  return new Map(result.rows.map(row => [row.note_id, row]));
}

export interface NoteWrite {
  workspaceId: string;
  id: string;
  title: string;
  content: string;
  noteType: 'project' | 'knowledge';
  parentId: string | null;
  createdAt: string;
  updatedAt: string;
  data: Record<string, unknown>;
  legacy: Record<string, unknown>;
  updatedBy: string;
}

export async function insertNote(sql: Sql, note: NoteWrite): Promise<NoteRow> {
  const result = await sql.query<NoteRow>(`INSERT INTO notes(workspace_id, id, title, content, note_type, parent_id, created_at, updated_at,
      version, deleted_at, schema_version, data, legacy, updated_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,1,NULL,1,$9::jsonb,$10::jsonb,$11) RETURNING *`,
  [note.workspaceId, note.id, note.title, note.content, note.noteType, note.parentId, note.createdAt, note.updatedAt,
    JSON.stringify(note.data), JSON.stringify(note.legacy), note.updatedBy]);
  return result.rows[0];
}

/** Updates an existing row (live or tombstone), bumping version and optionally reviving. */
export async function updateNote(sql: Sql, note: NoteWrite & { revive?: boolean }): Promise<NoteRow> {
  const result = await sql.query<NoteRow>(`UPDATE notes SET title=$3, content=$4, note_type=$5, parent_id=$6, created_at=$7, updated_at=$8,
      data=$9::jsonb, legacy=$10::jsonb, updated_by=$11, version=version+1,
      deleted_at = CASE WHEN $12 THEN NULL ELSE deleted_at END
    WHERE workspace_id=$1 AND id=$2 RETURNING *`,
  [note.workspaceId, note.id, note.title, note.content, note.noteType, note.parentId, note.createdAt, note.updatedAt,
    JSON.stringify(note.data), JSON.stringify(note.legacy), note.updatedBy, Boolean(note.revive)]);
  return result.rows[0];
}

export async function softDeleteNote(sql: Sql, workspaceId: string, id: string, updatedBy: string, at: Date): Promise<NoteRow> {
  const result = await sql.query<NoteRow>(
    'UPDATE notes SET deleted_at=$4, version=version+1, updated_by=$3 WHERE workspace_id=$1 AND id=$2 RETURNING *',
    [workspaceId, id, updatedBy, at]);
  return result.rows[0];
}

export async function bumpNoteVersion(sql: Sql, workspaceId: string, id: string, updatedBy?: string): Promise<number> {
  const result = await sql.query<{ version: number }>(
    'UPDATE notes SET version=version+1, updated_by=COALESCE($3, updated_by) WHERE workspace_id=$1 AND id=$2 RETURNING version',
    [workspaceId, id, updatedBy ?? null]);
  return result.rows[0].version;
}

export async function updateNoteLinks(sql: Sql, workspaceId: string, id: string, links: string[], updatedBy: string): Promise<NoteRow> {
  const result = await sql.query<NoteRow>(
    `UPDATE notes SET data = jsonb_set(data, '{links}', $4::jsonb, true), version=version+1, updated_by=$3
      WHERE workspace_id=$1 AND id=$2 RETURNING *`,
    [workspaceId, id, updatedBy, JSON.stringify(links)]);
  return result.rows[0];
}

export async function upsertNoteState(sql: Sql, input: {
  workspaceId: string; noteId: string; userId: string; data: Record<string, unknown>; version: number;
}): Promise<void> {
  await sql.query(`INSERT INTO note_user_states(workspace_id, note_id, user_id, data, version, updated_at)
      VALUES($1,$2,$3,$4::jsonb,$5,now())
    ON CONFLICT (workspace_id, note_id, user_id) DO UPDATE SET data=EXCLUDED.data, version=EXCLUDED.version, updated_at=now()`,
  [input.workspaceId, input.noteId, input.userId, JSON.stringify(input.data), input.version]);
}

export async function deleteNoteState(sql: Sql, workspaceId: string, noteId: string, userId: string): Promise<void> {
  await sql.query('DELETE FROM note_user_states WHERE workspace_id=$1 AND note_id=$2 AND user_id=$3', [workspaceId, noteId, userId]);
}

export async function syncStateVersion(sql: Sql, workspaceId: string, noteId: string, userId: string, version: number): Promise<void> {
  await sql.query('UPDATE note_user_states SET version=$4, updated_at=now() WHERE workspace_id=$1 AND note_id=$2 AND user_id=$3',
    [workspaceId, noteId, userId, version]);
}

/**
 * Recomputes derived `links` (alias/title canonicalization) and `backlinks` for
 * every live note of the workspace. These are derived bookkeeping and do not
 * bump note versions.
 */
export async function recomputeBacklinks(sql: Sql, workspaceId: string): Promise<void> {
  const rows = await listNotes(sql, workspaceId);
  if (rows.length === 0) return;
  const titles = new Map<string, string>();
  const aliases = new Map<string, string>();
  for (const row of rows) {
    const title = (row.title || '').trim().toLowerCase();
    if (title && !titles.has(title)) titles.set(title, row.title);
    const data = row.data && typeof row.data === 'object' ? row.data : {};
    const rowAliases = Array.isArray((data as Record<string, unknown>).aliases) ? ((data as Record<string, unknown>).aliases as unknown[]) : [];
    for (const alias of rowAliases) {
      if (typeof alias !== 'string') continue;
      const normalized = alias.trim().toLowerCase();
      if (!aliases.has(normalized)) aliases.set(normalized, row.title);
    }
  }
  const incoming = new Map<string, Set<string>>();
  const linkUpdates: Array<{ id: string; links: string[] }> = [];
  const backlinkUpdates: Array<{ id: string; backlinks: string[] }> = [];
  const liveByTitle = new Map(rows.map(row => [row.title, row]));
  for (const row of rows) {
    const data = row.data && typeof row.data === 'object' ? row.data as Record<string, unknown> : {};
    const rawLinks: string[] = Array.isArray(data.links) ? data.links.filter((link): link is string => typeof link === 'string') : [];
    const links = rawLinks.map(target => titles.get(target.trim().toLowerCase()) ?? aliases.get(target.trim().toLowerCase()) ?? target);
    if (!sameStringList(rawLinks, links)) linkUpdates.push({ id: row.id, links });
    for (const link of links) {
      if (!incoming.has(link)) incoming.set(link, new Set());
      incoming.get(link)!.add(row.title);
    }
  }
  for (const row of rows) {
    const data = row.data && typeof row.data === 'object' ? row.data as Record<string, unknown> : {};
    const existing: string[] = Array.isArray(data.backlinks) ? data.backlinks.filter((link): link is string => typeof link === 'string') : [];
    const backlinks = [...(incoming.get(row.title) || [])].sort();
    if (!sameStringList(existing, backlinks)) backlinkUpdates.push({ id: row.id, backlinks });
  }
  for (const update of linkUpdates) {
    await sql.query(
      `UPDATE notes SET data = jsonb_set(data, '{links}', $3::jsonb, true) WHERE workspace_id=$1 AND id=$2 AND deleted_at IS NULL`,
      [workspaceId, update.id, JSON.stringify(update.links)]);
  }
  for (const update of backlinkUpdates) {
    await sql.query(
      `UPDATE notes SET data = jsonb_set(data, '{backlinks}', $3::jsonb, true) WHERE workspace_id=$1 AND id=$2 AND deleted_at IS NULL`,
      [workspaceId, update.id, JSON.stringify(update.backlinks)]);
  }
  void liveByTitle;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
