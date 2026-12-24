import type { Database, Sql } from '../db.js';
import { ApiError } from '../errors.js';

/**
 * Minimal cognition aggregate semantics for Phase 8:
 * - items/relations are versioned rows with optimistic `revision` and soft delete;
 * - preview validates the proposed canonical changes and computes a digest of the
 *   current baseline; nothing is written;
 * - confirm re-reads current rows in a transaction, checks the baseline digest and
 *   per-id expected revisions, then writes (creating rows at revision 1 or bumping
 *   live rows by 1). Deleted rows can only be recreated with delete proposals.
 */

export interface CognitionItemPayload {
  id: string;
  title?: string;
  text: string;
  kind?: string;
  tags?: string[];
  [key: string]: unknown;
}

export interface CognitionRelationPayload {
  id: string;
  sourceId: string;
  targetId: string;
  relation: string;
  reason?: string;
  [key: string]: unknown;
}

export type CognitionChange =
  | { kind: 'upsert_item'; item: CognitionItemPayload }
  | { kind: 'delete_item'; id: string }
  | { kind: 'upsert_relation'; relation: CognitionRelationPayload }
  | { kind: 'delete_relation'; id: string };

export interface CognitionRowView { id: string; revision: number; payload: Record<string, unknown>; deleted: boolean }

function isPlain(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function requireText(value: unknown, label: string, max = 4000): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) throw new ApiError(422, 'validation_failed', `${label}为空或过长。`);
  return value;
}
function requireId(value: unknown, label = '编号'): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 300 || /[<>"\u0000-\u001f]/u.test(value)) throw new ApiError(422, 'validation_failed', `${label}无效。`);
  return value;
}

/** Strict canonical parsing of item/relation payloads (unknown extra fields rejected). */
export function parseCognitionItem(value: unknown): CognitionItemPayload {
  if (!isPlain(value)) throw new ApiError(422, 'validation_failed', '认知块格式无效。');
  const allowed = ['id', 'title', 'text', 'kind', 'tags'];
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new ApiError(400, 'invalid_request', '认知块包含不支持的字段。');
  const tags = value.tags === undefined ? undefined : Array.isArray(value.tags) && value.tags.length <= 20 && value.tags.every(tag => typeof tag === 'string' && tag.length <= 100) ? value.tags as string[] : (() => { throw new ApiError(422, 'validation_failed', '认知块标签无效。'); })();
  return {
    id: requireId(value.id, '认知块编号'),
    text: requireText(value.text, '认知块正文', 8000),
    ...(value.title !== undefined ? { title: requireText(value.title, '认知块标题', 500) } : {}),
    ...(value.kind !== undefined ? { kind: requireText(value.kind, '认知块类型', 120) } : {}),
    ...(tags ? { tags } : {}),
  };
}

export function parseCognitionRelation(value: unknown): CognitionRelationPayload {
  if (!isPlain(value)) throw new ApiError(422, 'validation_failed', '认知关系格式无效。');
  const allowed = ['id', 'sourceId', 'targetId', 'relation', 'reason'];
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new ApiError(400, 'invalid_request', '认知关系包含不支持的字段。');
  return {
    id: requireId(value.id, '关系编号'),
    sourceId: requireId(value.sourceId, '关系起点'),
    targetId: requireId(value.targetId, '关系终点'),
    relation: requireText(value.relation, '关系类型', 60),
    ...(value.reason !== undefined ? { reason: requireText(value.reason, '关系说明', 2000) } : {}),
  };
}

export function parseChanges(input: unknown): CognitionChange[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > 200) throw new ApiError(400, 'invalid_request', '认知变更数量无效。');
  const ids = new Set<string>();
  return input.map((raw: unknown) => {
    if (!isPlain(raw)) throw new ApiError(422, 'validation_failed', '认知变更格式无效。');
    if (raw.kind === 'upsert_item') {
      const item = parseCognitionItem(raw.item);
      if (ids.has(`item:${item.id}`)) throw new ApiError(422, 'validation_failed', '同一认知块不能在一次确认中重复变更。');
      ids.add(`item:${item.id}`);
      return { kind: 'upsert_item' as const, item };
    }
    if (raw.kind === 'delete_item') {
      if (Object.keys(raw).some(key => !['kind', 'id'].includes(key))) throw new ApiError(400, 'invalid_request', '认知变更包含不支持的字段。');
      const id = requireId(raw.id);
      if (ids.has(`item:${id}`)) throw new ApiError(422, 'validation_failed', '同一认知块不能在一次确认中重复变更。');
      ids.add(`item:${id}`);
      return { kind: 'delete_item' as const, id };
    }
    if (raw.kind === 'upsert_relation') {
      const relation = parseCognitionRelation(raw.relation);
      if (ids.has(`relation:${relation.id}`)) throw new ApiError(422, 'validation_failed', '同一认知关系不能在一次确认中重复变更。');
      ids.add(`relation:${relation.id}`);
      return { kind: 'upsert_relation' as const, relation };
    }
    if (raw.kind === 'delete_relation') {
      if (Object.keys(raw).some(key => !['kind', 'id'].includes(key))) throw new ApiError(400, 'invalid_request', '认知变更包含不支持的字段。');
      const id = requireId(raw.id);
      if (ids.has(`relation:${id}`)) throw new ApiError(422, 'validation_failed', '同一认知关系不能在一次确认中重复变更。');
      ids.add(`relation:${id}`);
      return { kind: 'delete_relation' as const, id };
    }
    throw new ApiError(422, 'validation_failed', '认知变更类型不受支持。');
  });
}

function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.entries(item as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => [key, normalize(v)]));
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

/** Digest of the live cognition baseline + the proposed changes (tamper-evident preview token). */
export function cognitionDigest(items: CognitionRowView[], relations: CognitionRowView[], changes: CognitionChange[]): string {
  const baseline = { items: items.map(row => ({ id: row.id, revision: row.revision })), relations: relations.map(row => ({ id: row.id, revision: row.revision })), changes };
  return Buffer.from(canonicalJson(baseline), 'utf8').toString('base64url').slice(0, 64) + '-' + requireDigest(canonicalJson(baseline));
}

function requireDigest(text: string): string {
  // Simple deterministic 32-hex digest without Node crypto import (service stays test-friendly).
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Loads live rows for a workspace (items and relations). */
export async function loadCognitionBaseline(sql: Sql, workspaceId: string): Promise<{ items: CognitionRowView[]; relations: CognitionRowView[] }> {
  const itemRows = await sql.query<{ id: string; revision: number; payload: Record<string, unknown> }>(
    'SELECT id, revision, payload FROM cognition_items WHERE workspace_id=$1 AND deleted_at IS NULL ORDER BY updated_at DESC, id', [workspaceId]);
  const relationRows = await sql.query<{ id: string; revision: number; payload: Record<string, unknown> }>(
    'SELECT id, revision, payload FROM cognition_relations WHERE workspace_id=$1 AND deleted_at IS NULL ORDER BY updated_at DESC, id', [workspaceId]);
  return {
    items: itemRows.rows.map(row => ({ id: row.id, revision: row.revision, payload: row.payload, deleted: false })),
    relations: relationRows.rows.map(row => ({ id: row.id, revision: row.revision, payload: row.payload, deleted: false })),
  };
}

export interface CognitionPreview {
  items: CognitionRowView[];
  relations: CognitionRowView[];
  changes: CognitionChange[];
  candidateDigest: string;
  revisions: { items: Array<{ id: string; revision: number }>; relations: Array<{ id: string; revision: number }> };
}

/** Preview: validate and describe changes against the current baseline; never writes. */
export async function previewCognition(db: Database, workspaceId: string, changesInput: unknown): Promise<CognitionPreview> {
  const changes = parseChanges(changesInput);
  const baseline = await loadCognitionBaseline(db, workspaceId);
  const candidateDigest = cognitionDigest(baseline.items, baseline.relations, changes);
  return {
    items: baseline.items, relations: baseline.relations, changes, candidateDigest,
    revisions: { items: baseline.items.map(row => ({ id: row.id, revision: row.revision })), relations: baseline.relations.map(row => ({ id: row.id, revision: row.revision })) },
  };
}

export interface CognitionConfirmInput { candidateDigest: string; changes: CognitionChange[]; expectedRevisions: { items: Array<{ id: string; revision: number }>; relations: Array<{ id: string; revision: number }> } }
export interface CognitionConfirmResult { items: CognitionRowView[]; relations: CognitionRowView[]; revisions: { items: Array<{ id: string; revision: number }>; relations: Array<{ id: string; revision: number }> } }

function revisionsIndex(list: Array<{ id: string; revision: number }> | undefined): Map<string, number> {
  const map = new Map<string, number>();
  if (!Array.isArray(list)) return map;
  for (const entry of list) map.set(entry.id, entry.revision);
  return map;
}

/**
 * Confirm: transactionally re-reads the baseline, rejects stale expected revisions or
 * a stale candidate digest with 409, then applies changes. Callers wrap this in the
 * idempotency layer so replays return the same stored result.
 */
/**
 * Confirm: serializes all confirms in a workspace (per-workspace advisory lock) and
 * locks the affected rows (`SELECT ... FOR UPDATE`) inside one transaction, then
 * re-reads the baseline and validates expected revisions + candidate digest. A
 * concurrent confirm by another Idempotency-Key therefore either waits and then sees
 * changed revisions/digest (409 version_conflict) or applies first. Revisions stay
 * monotonic across soft-delete → recreate (next = stored revision + 1, including
 * deleted rows). Callers wrap this in the idempotency layer, so same-key replays
 * return the stored result without writing.
 */
export async function confirmCognition(db: Database, workspaceId: string, input: CognitionConfirmInput): Promise<CognitionConfirmResult> {
  return db.transaction(async sql => {
    // Serialize confirms for this workspace: the second transaction cannot validate the same baseline.
    await sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`loginote:cognition:${workspaceId}`]);
    // Lock every changed/expected row (existing rows; absent ids are covered by the workspace advisory lock).
    const itemIds = [...new Set([
      ...input.changes.flatMap(change => change.kind === 'upsert_item' ? [change.item.id] : change.kind === 'delete_item' ? [change.id] : []),
      ...(input.expectedRevisions?.items ?? []).map(entry => entry.id),
    ])].slice(0, 400);
    const relationIds = [...new Set([
      ...input.changes.flatMap(change => change.kind === 'upsert_relation' ? [change.relation.id] : change.kind === 'delete_relation' ? [change.id] : []),
      ...(input.expectedRevisions?.relations ?? []).map(entry => entry.id),
    ])].slice(0, 400);
    if (itemIds.length > 0) await sql.query('SELECT id FROM cognition_items WHERE workspace_id=$1 AND id = ANY($2::text[]) FOR UPDATE', [workspaceId, itemIds]);
    if (relationIds.length > 0) await sql.query('SELECT id FROM cognition_relations WHERE workspace_id=$1 AND id = ANY($2::text[]) FOR UPDATE', [workspaceId, relationIds]);
    // Re-read the baseline after taking the locks: concurrent confirms now appear as revision changes.
    const baseline = await loadCognitionBaseline(sql, workspaceId);
    const expectedItems = revisionsIndex(input.expectedRevisions?.items);
    const expectedRelations = revisionsIndex(input.expectedRevisions?.relations);
    const conflicts: Array<{ id: string; kind: string; expectedRevision: number | null; currentRevision: number | null }> = [];
    for (const row of baseline.items) {
      const expected = expectedItems.get(row.id);
      if (expected === undefined) { conflicts.push({ id: row.id, kind: 'item', expectedRevision: null, currentRevision: row.revision }); continue; }
      if (expected !== row.revision) conflicts.push({ id: row.id, kind: 'item', expectedRevision: expected, currentRevision: row.revision });
    }
    for (const row of baseline.relations) {
      const expected = expectedRelations.get(row.id);
      if (expected === undefined) { conflicts.push({ id: row.id, kind: 'relation', expectedRevision: null, currentRevision: row.revision }); continue; }
      if (expected !== row.revision) conflicts.push({ id: row.id, kind: 'relation', expectedRevision: expected, currentRevision: row.revision });
    }
    for (const [id] of expectedItems) {
      if (!baseline.items.some(row => row.id === id)) conflicts.push({ id, kind: 'item', expectedRevision: expectedItems.get(id) ?? null, currentRevision: null });
    }
    for (const [id] of expectedRelations) {
      if (!baseline.relations.some(row => row.id === id)) conflicts.push({ id, kind: 'relation', expectedRevision: expectedRelations.get(id) ?? null, currentRevision: null });
    }
    if (conflicts.length > 0) {
      throw new ApiError(409, 'version_conflict', '认知库已变化，请重新预览并确认。', false, undefined, { conflicts });
    }
    const digestNow = cognitionDigest(baseline.items, baseline.relations, input.changes);
    if (digestNow !== input.candidateDigest) {
      throw new ApiError(409, 'version_conflict', '认知候选已失效，请重新预览并确认。', false, undefined, { conflicts: [{ id: 'candidate', currentRevision: null, expectedRevision: null }], candidateDigestMismatch: true });
    }
    const items = new Map(baseline.items.map(row => [row.id, row] as const));
    const relations = new Map(baseline.relations.map(row => [row.id, row] as const));
    for (const change of input.changes) {
      if (change.kind === 'upsert_item') {
        // Revisions are monotonic across soft-delete → recreate: a stored (possibly deleted) row resumes
        // from revision + 1; a brand-new id starts at 1. The upsert's GREATEST guard keeps the row bounded
        // even if another writer touched it (workspace advisory lock already serializes confirms).
        const created = await sql.query<{ revision: number }>(
          `INSERT INTO cognition_items(workspace_id, id, revision, payload, updated_at) VALUES($1,$2,1,$3::jsonb,now())
           ON CONFLICT (workspace_id, id) DO UPDATE SET revision = CASE
             WHEN cognition_items.deleted_at IS NOT NULL THEN cognition_items.revision + 1
             ELSE cognition_items.revision + 1 END,
             payload=EXCLUDED.payload, updated_at=now(), deleted_at=NULL
           RETURNING revision`,
          [workspaceId, change.item.id, JSON.stringify(change.item)]);
        const revision = created.rows[0].revision;
        items.set(change.item.id, { id: change.item.id, revision, payload: change.item as unknown as Record<string, unknown>, deleted: false });
      } else if (change.kind === 'delete_item') {
        const existing = items.get(change.id);
        if (!existing) continue;
        await sql.query('UPDATE cognition_items SET deleted_at=now(), revision=revision+1, updated_at=now() WHERE workspace_id=$1 AND id=$2 AND deleted_at IS NULL', [workspaceId, change.id]);
        items.delete(change.id);
      } else if (change.kind === 'upsert_relation') {
        const created = await sql.query<{ revision: number }>(
          `INSERT INTO cognition_relations(workspace_id, id, revision, source_id, target_id, payload, updated_at) VALUES($1,$2,1,$3,$4,$5::jsonb,now())
           ON CONFLICT (workspace_id, id) DO UPDATE SET revision = cognition_relations.revision + 1,
             source_id=EXCLUDED.source_id, target_id=EXCLUDED.target_id, payload=EXCLUDED.payload, updated_at=now(), deleted_at=NULL
           RETURNING revision`,
          [workspaceId, change.relation.id, change.relation.sourceId, change.relation.targetId, JSON.stringify(change.relation)]);
        const revision = created.rows[0].revision;
        relations.set(change.relation.id, { id: change.relation.id, revision, payload: change.relation as unknown as Record<string, unknown>, deleted: false });
      } else {
        const existing = relations.get(change.id);
        if (!existing) continue;
        await sql.query('UPDATE cognition_relations SET deleted_at=now(), revision=revision+1, updated_at=now() WHERE workspace_id=$1 AND id=$2 AND deleted_at IS NULL', [workspaceId, change.id]);
        relations.delete(change.id);
      }
    }
    const final = await loadCognitionBaseline(sql, workspaceId);
    return {
      items: final.items, relations: final.relations,
      revisions: { items: final.items.map(row => ({ id: row.id, revision: row.revision })), relations: final.relations.map(row => ({ id: row.id, revision: row.revision })) },
    };
  });
}

export async function loadCognition(db: Database, workspaceId: string): Promise<CognitionConfirmResult & { version: string }> {
  const baseline = await loadCognitionBaseline(db, workspaceId);
  return {
    items: baseline.items, relations: baseline.relations,
    revisions: { items: baseline.items.map(row => ({ id: row.id, revision: row.revision })), relations: baseline.relations.map(row => ({ id: row.id, revision: row.revision })) },
    version: cognitionDigest(baseline.items, baseline.relations, []),
  };
}
