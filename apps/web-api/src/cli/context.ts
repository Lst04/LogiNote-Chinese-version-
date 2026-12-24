import { createDatabase, type Database } from '../db.js';
import { readConfig, type ApiConfig } from '../config.js';
import { LocalBlobStore } from '../storage/blobStore.js';
import { JobService } from '../jobs/jobService.js';
import { ApiError } from '../errors.js';
import { DOCUMENT_INDEX_KIND, NOTE_INDEX_KIND, documentIndexQueueOptions } from '../retrieval/indexService.js';
import { DOCUMENT_PARSE_KIND, documentParseQueueOptions } from '../documents/parseQueue.js';

export interface CliContext { db: Database; config: ApiConfig; blobStore: LocalBlobStore; jobs: JobService }

/** Opens the same database/blob/job wiring the API uses; CLI-only (no listening port, no model load). */
export async function openCliContext(): Promise<CliContext> {
  const config = readConfig();
  const db = createDatabase(config.databaseUrl);
  const blobStore = new LocalBlobStore(config.filesDir);
  // Jobs are enqueued but not supervised here; the worker consumes them after import.
  const jobs = new JobService({ connectionString: config.databaseUrl, supervise: false });
  await jobs.start();
  return { db, config, blobStore, jobs };
}

export async function closeCliContext(context: CliContext): Promise<void> {
  await context.jobs.stop().catch(() => undefined);
  await context.db.close().catch(() => undefined);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Resolves --user (email or uuid) and optional --workspace, enforcing workspace ownership. */
export async function resolveTarget(db: Database, userArgument: string, workspaceArgument?: string): Promise<{ userId: string; workspaceId: string; email: string }> {
  if (!userArgument || userArgument.length > 320) throw new ApiError(404, 'not_found', '目标账号不存在。');
  const isUuid = UUID_PATTERN.test(userArgument);
  if (workspaceArgument !== undefined && !UUID_PATTERN.test(workspaceArgument)) {
    throw new ApiError(403, 'forbidden', '目标工作区不属于该账号。');
  }
  const result = await db.query<{ id: string; email: string; workspace_id: string | null }>(
    `SELECT u.id, u.email, w.id AS workspace_id FROM users u
      LEFT JOIN workspaces w ON w.owner_user_id=u.id
      WHERE ${isUuid ? 'u.id=$1' : 'lower(u.email)=lower($1)'} ORDER BY w.created_at LIMIT 1`, [userArgument]);
  const row = result.rows[0];
  if (!row) throw new ApiError(404, 'not_found', '目标账号不存在。');
  if (workspaceArgument !== undefined) {
    const owned = await db.query<{ id: string }>('SELECT id FROM workspaces WHERE id=$1 AND owner_user_id=$2', [workspaceArgument, row.id]);
    if (!owned.rows[0]) throw new ApiError(403, 'forbidden', '目标工作区不属于该账号。');
    return { userId: row.id, workspaceId: workspaceArgument, email: row.email };
  }
  if (!row.workspace_id) throw new ApiError(404, 'not_found', '目标账号没有工作区。');
  return { userId: row.id, workspaceId: row.workspace_id, email: row.email };
}

const MAX_REBUILD_JOBS = 10_000;

/**
 * Enqueues idempotent follow-up jobs for imported documents/notes (never model calls in the
 * import path). Documents with a seeded desktop structured body go straight to `document.index`;
 * the rest enqueue `document.parse` (which chains `document.index` on success) so imported
 * documents actually reach parsed/searchable instead of sitting queued. `singletonKey` dedupes
 * re-imports of the same id; queue failures are counted but never fail the import.
 */
export async function queueRebuilds(
  context: CliContext, workspaceId: string, userId: string,
  ids: { noteIds: string[]; documentIds: string[]; seededDocumentIds?: string[] },
): Promise<{ documentJobs: number; parseJobs: number; noteJobs: number; failed: number }> {
  const { jobs } = context;
  await jobs.ensureQueue(DOCUMENT_INDEX_KIND, documentIndexQueueOptions(context.config.parseTimeoutMs));
  await jobs.ensureQueue(NOTE_INDEX_KIND, { retryLimit: 2, retryDelay: 1, expireInSeconds: 900 });
  const seeded = new Set(ids.seededDocumentIds ?? []);
  let documentJobs = 0, parseJobs = 0, noteJobs = 0, failed = 0;
  for (const documentId of ids.documentIds.slice(0, MAX_REBUILD_JOBS)) {
    try {
      if (seeded.has(documentId)) {
        await jobs.createJob({
          userId, workspaceId, kind: DOCUMENT_INDEX_KIND,
          payload: { documentId }, singletonKey: `import:index:${documentId}`,
          queueOptions: documentIndexQueueOptions(context.config.parseTimeoutMs),
        });
        documentJobs += 1;
        continue;
      }
      await jobs.ensureQueue(DOCUMENT_PARSE_KIND, documentParseQueueOptions(context.config));
      const fileRow = await context.db.query<{ id: string }>(
        'SELECT file_id AS id FROM documents WHERE workspace_id=$1 AND id=$2', [workspaceId, documentId]);
      await jobs.createJob({
        userId, workspaceId, kind: DOCUMENT_PARSE_KIND,
        payload: { documentId, ...(fileRow.rows[0]?.id ? { fileId: fileRow.rows[0].id } : {}) },
        singletonKey: `import:parse:${documentId}`,
        queueOptions: documentParseQueueOptions(context.config),
      });
      parseJobs += 1;
    } catch { failed += 1; }
  }
  for (const noteId of ids.noteIds.slice(0, MAX_REBUILD_JOBS)) {
    try {
      await jobs.createJob({ userId, workspaceId, kind: NOTE_INDEX_KIND, payload: { noteId }, singletonKey: `import:${noteId}` });
      noteJobs += 1;
    } catch { failed += 1; }
  }
  return { documentJobs, parseJobs, noteJobs, failed };
}
