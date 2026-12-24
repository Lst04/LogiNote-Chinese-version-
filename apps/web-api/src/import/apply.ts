import { randomUUID } from 'node:crypto';
import type { Database, Sql } from '../db.js';
import type { LocalBlobStore } from '../storage/blobStore.js';
import { readSourceBuffer, readSourceText, sourcePath } from './source.js';
import { insertNote, updateNote, upsertNoteState } from '../notes/repository.js';
import { ARTIFACT_PAYLOAD_THRESHOLD_BYTES, findArtifactRow, storeArtifact } from '../documents/artifacts.js';
import { lockWorkspaceImports } from '../notes/repository.js';
import type { ImportPlan } from './plan.js';

export interface ApplyOptions {
  mode: 'add' | 'replace';
  batchSize?: number;
  /** Blob writes are executed before row commits; originals are content-addressed. */
  blobStore: LocalBlobStore;
  /** Enqueues rebuild jobs after commit; never model calls inside import transactions. */
  enqueueRebuilds?: (ctx: { workspaceId: string; noteIds: string[]; documentIds: string[]; seededDocumentIds: string[] }) => Promise<void>;
}

export interface ApplyResult {
  notes: number;
  noteStates: number;
  documents: number;
  artifacts: number;
  settings: number;
  episodes: number;
  events: number;
  cognitionItems: number;
  cognitionRelations: number;
  /** Documents whose desktop structured body was seeded as a parsed artifact (no model/parse call needed). */
  seededStructured: number;
  /** Notes that received an imported `data.textbook` reference (published desktop textbook). */
  textbookLinked: number;
  skippedExisting: number;
  batches: number;
}



/**
 * Applies an import plan in batched transactions. `add` only inserts ids that are
 * absent (tombstones count as existing and are revived only in replace) and never
 * overwrites existing aggregates; `replace` upserts the plan's explicit ids.
 * Each batch is atomic; a failure rolls back only the current batch, the run is
 * marked failed by the CLI, and re-running resumes from the ids already written.
 * Source files are only read; blobs are content-addressed and verified.
 */
export async function applyImportPlan(db: Database, plan: ImportPlan, target: { workspaceId: string; userId: string }, options: ApplyOptions): Promise<ApplyResult> {
  const batchSize = Math.max(1, Math.min(2000, options.batchSize ?? 250));
  const mode = options.mode;
  const result: ApplyResult = {
    notes: 0, noteStates: 0, documents: 0, artifacts: 0, settings: 0, episodes: 0, events: 0,
    cognitionItems: 0, cognitionRelations: 0, seededStructured: 0, textbookLinked: 0, skippedExisting: 0, batches: 0,
  };
  // Documents/files first: upload authoritative originals into BlobStore (content-addressed, outside row transactions).
  const documentRows: Array<{ id: string; fileId: string; sha256: string; size: number; fileName: string; category: string; fileType: string; mimeType: string }> = [];
  for (const document of plan.documents.documents) {
    const bytes = await readSourceBuffer(plan.tree, document.sourceRelative);
    const blob = await options.blobStore.put(bytes);
    if (blob.sha256 !== document.sha256) throw new Error('资料原件在读取期间发生变化');
    documentRows.push({ ...document, sha256: blob.sha256, size: blob.size, fileId: randomUUID() });
  }
  const bindingsByDocument = new Map<string, string[]>();
  for (const binding of plan.documents.bindings) {
    const existing = bindingsByDocument.get(binding.documentId) ?? [];
    bindingsByDocument.set(binding.documentId, [...new Set([...existing, ...binding.noteIds])]);
  }
  // Batched note rows + personal state (from metadata split + user-state.json).
  if (plan.notes.notes.length > 0) {
    await db.transaction(async sql => {
      await lockWorkspaceImports(sql, target.workspaceId);
      for (const note of plan.notes.notes) {
        const exists = (await sql.query<{ id: string; deleted_at: Date | null }>(
          'SELECT id, deleted_at FROM notes WHERE workspace_id=$1 AND id=$2', [target.workspaceId, note.id])).rows[0];
        if (exists && mode === 'add') {
          result.skippedExisting += 1;
        } else {
          const write = {
            workspaceId: target.workspaceId, id: note.id, title: note.split.title, content: note.split.content,
            noteType: note.split.noteType, parentId: note.split.parentId, createdAt: note.split.createdAt, updatedAt: note.split.updatedAt,
            schemaVersion: 1, data: note.split.data, legacy: note.split.legacy, updatedBy: target.userId,
          };
          if (exists) await updateNote(sql, { ...write, revive: true } as never);
          else await insertNote(sql, write);
          result.notes += 1;
        }
        if (!exists || mode === 'replace') {
          const state = plan.notes.noteStates.find(row => row.noteId === note.id)?.state;
          if (state && Object.keys(state).length > 0) {
            const version = (await sql.query<{ version: number }>('SELECT version FROM notes WHERE workspace_id=$1 AND id=$2',
              [target.workspaceId, note.id])).rows[0]?.version;
            if (version === undefined) continue;
            await upsertNoteState(sql, { workspaceId: target.workspaceId, noteId: note.id, userId: target.userId, data: state, version });
            result.noteStates += 1;
          }
        }
      }
    });
    result.batches += 1;
  }
  // Documents/files/bindings in batches.
  for (let offset = 0; offset < documentRows.length; offset += batchSize) {
    const batch = documentRows.slice(offset, offset + batchSize);
    await db.transaction(async sql => {
      for (const document of batch) {
        const existingFile = (await sql.query<{ id: string; deleted_at: Date | null }>(
          'SELECT id, deleted_at FROM files WHERE workspace_id=$1 AND sha256=$2', [target.workspaceId, document.sha256])).rows[0];
        let fileId = document.fileId;
        if (!existingFile) {
          await sql.query(
            `INSERT INTO files(id, workspace_id, sha256, size_bytes, mime_type, storage_key, original_filename, created_by)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
            [fileId, target.workspaceId, document.sha256, document.size, document.mimeType,
              `sha256/${document.sha256.slice(0, 2)}/${document.sha256}`, document.fileName, target.userId]);
        } else {
          fileId = existingFile.id;
          if (existingFile.deleted_at) {
            await sql.query('UPDATE files SET deleted_at=NULL, mime_type=$3, original_filename=COALESCE($4, original_filename) WHERE workspace_id=$1 AND id=$2',
              [target.workspaceId, fileId, document.mimeType, document.fileName]);
          }
        }
        const existingDocument = (await sql.query<{ id: string; deleted_at: Date | null }>('SELECT id, deleted_at FROM documents WHERE workspace_id=$1 AND id=$2',
          [target.workspaceId, document.id])).rows[0];
        if (existingDocument && mode === 'add') {
          result.skippedExisting += 1;
          continue;
        }
        if (existingDocument) {
          await sql.query(
            `UPDATE documents SET file_id=$3, title=$4, original_filename=$5, file_type=$6, mime_type=$7, size_bytes=$8, category=$9,
               status='queued', error=NULL, version=version+1, updated_at=now(), deleted_at=NULL WHERE workspace_id=$1 AND id=$2`,
            [target.workspaceId, document.id, fileId, document.fileName, document.fileName, document.fileType, document.mimeType, document.size, document.category]);
        } else {
          await sql.query(
            `INSERT INTO documents(workspace_id, id, file_id, title, original_filename, file_type, mime_type, size_bytes, category, status)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'queued')`,
            [target.workspaceId, document.id, fileId, document.fileName, document.fileName, document.fileType, document.mimeType, document.size, document.category]);
        }
        // Desktop structured extraction is authoritative parse output: seed it keyed by the document
        // sha256 (the key document.index reads) so imported documents become searchable without a parse call.
        const planned = plan.documents.documents.find(item => item.id === document.id);
        if (planned?.structuredRelative) {
          const structured = JSON.parse(await readSourceText(plan.tree, planned.structuredRelative)) as Record<string, unknown>;
          const sha256 = plan.tree.hashes.get(planned.structuredRelative) ?? '';
          const seeded = await storeArtifact(sql, options.blobStore, {
            workspaceId: target.workspaceId, kind: 'structured_document', schemaVersion: 1, documentId: document.id,
            sourceVersion: document.sha256, payload: structured,
            // The structured payload is a chunk source; its content hash keeps provenance in source_label below.
          });
          if (seeded.stored) {
            await sql.query('UPDATE generated_artifacts SET source_label=$2 WHERE id=$1', [seeded.artifactId, planned.structuredRelative.slice(0, 500)]);
            await sql.query("UPDATE documents SET status='parsed', error=NULL, updated_at=now() WHERE workspace_id=$1 AND id=$2 AND deleted_at IS NULL",
              [target.workspaceId, document.id]);
            result.seededStructured += 1;
          }
          void sha256;
        }
        for (const noteId of bindingsByDocument.get(document.id) ?? []) {
          const liveNote = (await sql.query<{ id: string }>("SELECT id FROM notes WHERE workspace_id=$1 AND id=$2 AND note_type='project' AND deleted_at IS NULL",
            [target.workspaceId, noteId])).rows[0];
          if (!liveNote) continue;
          await sql.query('INSERT INTO document_note_bindings(workspace_id, document_id, note_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
            [target.workspaceId, document.id, noteId]);
        }
        result.documents += 1;
      }
    });
    result.batches += 1;
  }
  // User settings aggregates (settings/profile/lifecycle/resource/style/wordcloud).
  if (plan.userState.settings.length > 0) {
    await db.transaction(async sql => {
      for (const setting of plan.userState.settings) {
        // `add` never overwrites an aggregate the Web client already owns; `replace` does (explicit operator action).
        const outcome = await sql.query<{ kind: string }>(
          mode === 'replace'
            ? `INSERT INTO user_settings(user_id, workspace_id, kind, value, version) VALUES($1,$2,$3,$4::jsonb,1)
               ON CONFLICT (user_id, workspace_id, kind) DO UPDATE SET value=EXCLUDED.value, version=user_settings.version+1, updated_at=now() RETURNING kind`
            : `INSERT INTO user_settings(user_id, workspace_id, kind, value, version) VALUES($1,$2,$3,$4::jsonb,1)
               ON CONFLICT (user_id, workspace_id, kind) DO NOTHING RETURNING kind`,
          [target.userId, target.workspaceId, setting.kind, JSON.stringify(setting.value)]);
        if (outcome.rows[0]) result.settings += 1; else result.skippedExisting += 1;
      }
    });
    result.batches += 1;
  }
  // Learning episodes / events / cognition rows (append-only idempotent ids; replace upserts cognition).
  // Every table is sliced with the same offset so no row is skipped and batches stay bounded.
  const rowCount = Math.max(plan.userState.episodes.length, plan.userState.events.length, plan.userState.cognitionItems.length, plan.userState.cognitionRelations.length);
  for (let offset = 0; offset < rowCount; offset += batchSize) {
    await db.transaction(async sql => {
      for (const episode of plan.userState.episodes.slice(offset, offset + batchSize)) {
        const inserted = await sql.query(
          `INSERT INTO learning_episodes(workspace_id, id, user_id, episode_type, occurred_at, payload) VALUES($1,$2,$3,$4,$5::timestamptz,$6::jsonb)
           ON CONFLICT DO NOTHING`, [target.workspaceId, episode.id, target.userId, episode.type, episode.occurredAt, JSON.stringify(episode.payload)]);
        if (inserted.rowCount) result.episodes += 1;
      }
      for (const event of plan.userState.events.slice(offset, offset + batchSize)) {
        const inserted = await sql.query(
          `INSERT INTO learning_events(workspace_id, id, user_id, kind, occurred_at, payload) VALUES($1,$2,$3,$4,$5::timestamptz,$6::jsonb)
           ON CONFLICT DO NOTHING`, [target.workspaceId, event.id, target.userId, event.kind, event.occurredAt, JSON.stringify(event.payload)]);
        if (inserted.rowCount) result.events += 1;
      }
      // `add` must never overwrite cognition the Web client already owns (a web-edited belief must
      // not be reverted to the desktop snapshot); it only inserts missing ids (soft-deleted rows stay
      // deleted). `replace` is the explicit operator action: it overwrites and bumps the revision past
      // the stored one (desktop revision is a historical count, not a lock).
      for (const item of plan.userState.cognitionItems.slice(offset, offset + batchSize)) {
        const inserted = mode === 'replace'
          ? await sql.query(
            `INSERT INTO cognition_items(workspace_id, id, revision, payload) VALUES($1,$2,$3,$4::jsonb)
             ON CONFLICT (workspace_id, id) DO UPDATE SET revision=cognition_items.revision+1, payload=EXCLUDED.payload, updated_at=now(), deleted_at=NULL
             RETURNING revision`, [target.workspaceId, item.id, item.revision, JSON.stringify(item.payload)])
          : await sql.query(
            `INSERT INTO cognition_items(workspace_id, id, revision, payload) VALUES($1,$2,$3,$4::jsonb)
             ON CONFLICT (workspace_id, id) DO NOTHING RETURNING revision`, [target.workspaceId, item.id, item.revision, JSON.stringify(item.payload)]);
        if (inserted.rowCount) result.cognitionItems += 1;
      }
      for (const relation of plan.userState.cognitionRelations.slice(offset, offset + batchSize)) {
        const values = [target.workspaceId, relation.id, relation.revision,
          String((relation.payload as Record<string, unknown>).sourceId ?? ''), String((relation.payload as Record<string, unknown>).targetId ?? ''),
          JSON.stringify(relation.payload)] as const;
        const inserted = mode === 'replace'
          ? await sql.query(
            `INSERT INTO cognition_relations(workspace_id, id, revision, source_id, target_id, payload) VALUES($1,$2,$3,$4,$5,$6::jsonb)
             ON CONFLICT (workspace_id, id) DO UPDATE SET revision=cognition_relations.revision+1, payload=EXCLUDED.payload, updated_at=now(), deleted_at=NULL
             RETURNING revision`, values)
          : await sql.query(
            `INSERT INTO cognition_relations(workspace_id, id, revision, source_id, target_id, payload) VALUES($1,$2,$3,$4,$5,$6::jsonb)
             ON CONFLICT (workspace_id, id) DO NOTHING RETURNING revision`, values);
        if (inserted.rowCount) result.cognitionRelations += 1;
      }
    });
    result.batches += 1;
  }
  // Preserved artifacts (inline payloads or blob-backed original files).
  const artifacts: Array<{ kind: string; schemaVersion: number; sourceLabel: string; sourceVersion?: string; payload?: unknown; blob?: { sha256: string; size: number }; noteId?: string; documentId?: string; artifactId?: string }> =
    [...plan.userState.artifacts, ...plan.documents.artifacts, ...plan.packages.artifactPayloads,
      ...plan.packages.files.map(file => ({ kind: file.kind, schemaVersion: file.schemaVersion, sourceLabel: file.sourceLabel, blob: { sha256: file.sha256, size: file.size } }))];
  for (let offset = 0; offset < artifacts.length; offset += batchSize) {
    const batch = artifacts.slice(offset, offset + batchSize);
    // Blob-backed artifacts: ensure the bytes are readable/content-addressed before the row transaction.
    const verified = new Map<string, string>();
    for (const artifact of batch) {
      if (!artifact.blob) continue;
      const blob = await options.blobStore.put(await readSourceBuffer(plan.tree, artifact.sourceLabel));
      if (blob.sha256 !== artifact.blob.sha256) throw new Error('artifact 原件在读取期间发生变化');
      verified.set(artifact.sourceLabel, blob.sha256);
    }
    await db.transaction(async sql => {
      for (const artifact of batch) {
        const blobSha256 = artifact.blob ? verified.get(artifact.sourceLabel) : null;
        // Join the batch transaction: an artifact insert (or FK failure) rolls back with every
        // other write in the batch instead of committing on a separate pool connection.
        const input = {
          workspaceId: target.workspaceId, kind: artifact.kind, schemaVersion: artifact.schemaVersion,
          noteId: artifact.noteId ?? null, documentId: artifact.documentId ?? null,
          sourceVersion: artifact.sourceVersion ?? `import:${artifact.sourceLabel}:${blobSha256 ?? ''}`.slice(0, 300),
          ...(blobSha256 ? { blobSha256 } : { payload: boundedPayload(artifact.payload) }),
        };
        const stored = artifact.artifactId
          ? await storeArtifactWithId(sql, options.blobStore, input, artifact.artifactId)
          : await storeArtifact(sql, options.blobStore, input);
        if (stored.stored) {
          // Provenance label for operators; safe because it is only a relative source path.
          await sql.query('UPDATE generated_artifacts SET source_label=$2 WHERE id=$1', [stored.artifactId, artifact.sourceLabel.slice(0, 500)]);
        }
        if (stored.stored) result.artifacts += 1;
        else result.skippedExisting += 1;
      }
    });
    result.batches += 1;
  }
  // Published desktop textbooks: write the desktop-compatible `notes.data.textbook` reference so the
  // Web textbook view lists the imported book (never auto-resumed; only the reference is written).
  if (plan.packages.textbookWriteBacks.length > 0) {
    await db.transaction(async sql => {
      for (const writeBack of plan.packages.textbookWriteBacks) {
        const live = (await sql.query<{ id: string }>("SELECT id FROM notes WHERE workspace_id=$1 AND id=$2 AND deleted_at IS NULL",
          [target.workspaceId, writeBack.noteId])).rows[0];
        if (!live) continue;
        const updated = await sql.query(
          `UPDATE notes SET data = data || jsonb_build_object('textbook', $3::jsonb), version=version+1, updated_at=now()
           WHERE workspace_id=$1 AND id=$2 AND deleted_at IS NULL RETURNING id`,
          [target.workspaceId, writeBack.noteId, JSON.stringify(writeBack.manifest)]);
        if (updated.rowCount) result.textbookLinked += 1;
      }
    });
    result.batches += 1;
  }
  if (options.enqueueRebuilds) {
    await options.enqueueRebuilds({
      workspaceId: target.workspaceId,
      noteIds: plan.notes.notes.map(note => note.id),
      documentIds: plan.documents.documents.map(document => document.id),
      seededDocumentIds: plan.documents.documents.filter(document => document.structuredRelative).map(document => document.id),
    });
  }
  return result;
}

/**
 * Import path for artifacts whose id must be preassigned (published textbooks: the note manifest
 * references chapter/book artifact ids). Ids are salted by workspace + content revision, so a fresh
 * insert at that id never collides with another workspace or with the previous content version of
 * this workspace. Rows are inserted directly (no rename UPDATE): the unique natural key
 * (workspace, kind, document_id, source_version) still makes replays idempotent.
 */
async function storeArtifactWithId(
  sql: Sql, blobStore: LocalBlobStore,
  input: import('../documents/artifacts.js').StoreArtifactInput, artifactId: string,
): Promise<import('../documents/artifacts.js').StoreArtifactResult> {
  const result = await storeArtifactAtId(sql, blobStore, input, artifactId);
  if (!result) {
    // Natural key already holds this content (replay): reuse the stored row.
    const existing = await findArtifactRow(sql, input);
    if (existing) return { artifactId: existing.id, stored: false, externalized: existing.blob_sha256 !== null, ...(existing.blob_sha256 ? { blobSha256: existing.blob_sha256 } : {}) };
    throw new Error('artifact conflict without existing row');
  }
  return result;
}

/** Inserts a preassigned-id artifact inside the batch transaction; null when the natural key already exists. */
async function storeArtifactAtId(
  sql: Sql, blobStore: LocalBlobStore,
  input: import('../documents/artifacts.js').StoreArtifactInput, artifactId: string,
): Promise<import('../documents/artifacts.js').StoreArtifactResult | null> {
  let payloadJson: string | null;
  let blobSha256: string | null;
  if (input.blobSha256 != null) {
    if (!(await blobStore.stat(input.blobSha256))) throw new Error('artifact blob missing');
    payloadJson = null; blobSha256 = input.blobSha256;
  } else {
    if (input.payload === undefined) throw new Error('artifact payload missing');
    const encoded = JSON.stringify(input.payload);
    if (Buffer.byteLength(encoded, 'utf8') > ARTIFACT_PAYLOAD_THRESHOLD_BYTES) {
      const blob = await blobStore.put(Buffer.from(encoded, 'utf8'));
      payloadJson = null; blobSha256 = blob.sha256;
    } else { payloadJson = encoded; blobSha256 = null; }
  }
  const inserted = await sql.query<{ id: string }>(
    `INSERT INTO generated_artifacts(id, workspace_id, kind, schema_version, note_id, document_id, source_version, payload, blob_sha256)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
     ON CONFLICT (workspace_id, kind, document_id, source_version) DO NOTHING
     RETURNING id`,
    [artifactId, input.workspaceId, input.kind, input.schemaVersion, input.noteId ?? null, input.documentId ?? null,
      input.sourceVersion ?? null, payloadJson, blobSha256]);
  if (!inserted.rows[0]) return null;
  return { artifactId, stored: true, externalized: blobSha256 !== null, ...(blobSha256 ? { blobSha256 } : {}) };
}

/** Inline artifact payloads are JSON values; storeArtifact externalizes anything above its threshold. */
function boundedPayload(payload: unknown): unknown {
  return payload === undefined ? {} : payload;
}

export { sourcePath, Sql };
