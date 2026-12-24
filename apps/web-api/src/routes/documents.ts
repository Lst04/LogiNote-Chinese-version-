import type {} from '@fastify/multipart';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db.js';
import type { ApiConfig } from '../config.js';
import { ApiError } from '../errors.js';
import { runIdempotent, requireIdempotencyKey, type RateLimiter } from '../platform/operations.js';
import { parseSchema } from '../validation.js';
import { requireCsrf, requireSession, type SessionView } from '../auth/session.js';
import type { JobService, JobView } from '../jobs/jobService.js';
import type { LocalBlobStore, TempBlob } from '../storage/blobStore.js';
import {
  buildDocumentDtos, documentDto, existingProjectNoteIds, getDocument, listBindings, listDocumentsWithDtos,
  replaceDocumentBindings, softDeleteDocument, updateDocumentMeta, setDocumentStatus,
  type DocumentFilters, type DocumentStatus, type DocumentWithFile,
} from '../documents/repository.js';
import { uploadDocument } from '../documents/uploadService.js';
import { DOCUMENT_PARSE_KIND, documentParseQueueOptions } from '../documents/parseQueue.js';
import { contentTypeForFileType } from '../parsing/detect.js';
import type { LocalBlobStore as BlobStoreType } from '../storage/blobStore.js';
import { findArtifactRow, readArtifactPayload } from '../documents/artifacts.js';
import type { StructuredDocument } from '../shared/retrieval/types.js';

export interface DocumentRouteDeps {
  db: Database;
  config: ApiConfig;
  blobStore: LocalBlobStore;
  jobs: JobService;
  rateLimiter: RateLimiter;
  /** Safe structured logger (no paths/content/keys). */
  log?: (entry: Record<string, unknown>) => void;
  getSession(request: FastifyRequest): Promise<SessionView | null>;
}

const DOCUMENT_STATUSES: readonly DocumentStatus[] = ['uploaded', 'queued', 'parsing', 'parsed', 'failed', 'cancelled'];
const UPLOAD_RATE_LIMIT = 30;
const WRITE_RATE_LIMIT = 120;

const patchSchema = z.object({
  title: z.string().max(500).optional(),
  category: z.string().max(120).optional(),
  projectNoteIds: z.array(z.string().min(1).max(300)).max(50).optional(),
}).strict();

async function requireUser(deps: DocumentRouteDeps, request: FastifyRequest): Promise<SessionView> {
  return requireSession(await deps.getSession(request));
}
async function requireWriter(deps: DocumentRouteDeps, request: FastifyRequest): Promise<SessionView> {
  const view = requireSession(await deps.getSession(request));
  requireCsrf(request, view);
  return view;
}

function contentDisposition(filename: string, attachment: boolean): string {
  const ascii = filename.replace(/[^\x20-\x7e]/gu, '_').replace(/["\\]/gu, '_');
  const encoded = encodeURIComponent(filename).replace(/['()*]/gu, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${attachment ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function parseListQuery(query: unknown): DocumentFilters {
  if (!query || typeof query !== 'object' || Array.isArray(query)) throw new ApiError(400, 'invalid_request', '查询参数无效。');
  const record = query as Record<string, unknown>;
  const allowed = new Set(['category', 'projectNoteId', 'status']);
  for (const [key, value] of Object.entries(record)) {
    if (!allowed.has(key)) throw new ApiError(400, 'invalid_request', '查询参数包含不支持的字段。', false, undefined, { issues: [{ path: key, message: '不支持的查询参数' }] });
    if (typeof value !== 'string') throw new ApiError(400, 'invalid_request', '查询参数格式无效。', false, undefined, { issues: [{ path: key, message: '参数必须是字符串' }] });
  }
  const filters: DocumentFilters = {};
  if (typeof record.category === 'string') {
    if (record.category.length > 120) throw new ApiError(400, 'invalid_request', 'category 参数过长。');
    filters.category = record.category;
  }
  if (typeof record.projectNoteId === 'string') {
    if (!record.projectNoteId || record.projectNoteId.length > 300) throw new ApiError(400, 'invalid_request', 'projectNoteId 参数无效。');
    filters.projectNoteId = record.projectNoteId;
  }
  if (typeof record.status === 'string') {
    if (!DOCUMENT_STATUSES.includes(record.status as DocumentStatus)) throw new ApiError(400, 'invalid_request', 'status 参数不在允许范围内。');
    filters.status = record.status as DocumentStatus;
  }
  return filters;
}

export function registerDocumentRoutes(app: FastifyInstance, deps: DocumentRouteDeps): void {
  const { db, config, blobStore, jobs, rateLimiter } = deps;
  const safeLog = (entry: Record<string, unknown>): void => deps.log?.(entry);

  app.post('/api/v1/documents', { bodyLimit: config.maxUploadBytes + 1024 * 1024 }, async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireWriter(deps, request);
    const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
    if (!request.isMultipart()) throw new ApiError(415, 'unsupported_media_type', '请使用 multipart/form-data 上传资料。');
    await rateLimiter.consume(`documents:upload:${view.userId}`, UPLOAD_RATE_LIMIT, 60_000);

    let temp: TempBlob | undefined;
    let rawFilename: string | undefined;
    let metadataRaw: string | undefined;
    let metadataSeen = false;
    let fileSeen = false;
    try {
      try {
        for await (const part of request.parts()) {
          if (part.type === 'file') {
            if (part.fieldname !== 'file' || fileSeen) {
              part.file.resume();
              throw new ApiError(400, 'invalid_request', 'multipart 只接受一个 file 字段。');
            }
            fileSeen = true;
            rawFilename = part.filename;
            temp = await blobStore.writeTempStream(part.file, { maxBytes: config.maxUploadBytes });
          } else {
            if (part.fieldname !== 'metadata' || metadataSeen) {
              throw new ApiError(400, 'invalid_request', 'multipart 字段无效。');
            }
            if (part.valueTruncated) throw new ApiError(422, 'validation_failed', 'metadata 字段过大。');
            metadataSeen = true;
            metadataRaw = typeof part.value === 'string' ? part.value : String(part.value ?? '');
          }
        }
      } catch (error) {
        if (error instanceof ApiError) throw error;
        const code = String((error as { code?: unknown }).code ?? '');
        if (code.includes('FILE_TOO_LARGE') || (error as { statusCode?: number }).statusCode === 413) {
          throw new ApiError(413, 'payload_too_large', '文件超过大小限制。');
        }
        throw new ApiError(400, 'invalid_request', 'multipart 表单格式无效。');
      }
      if (!fileSeen || !temp) throw new ApiError(422, 'validation_failed', '请选择要上传的文件。', false, undefined, { issues: [{ path: 'file', message: '缺少文件' }] });
      const result = await uploadDocument({
        db, blobStore, jobs, config, view, idempotencyKey, metadataRaw, rawFilename: rawFilename ?? '', temp,
      });
      return reply.code(201).send({ ok: true, value: result, requestId: request.id });
    } finally {
      if (temp) await blobStore.discardTemp(temp.tempPath);
    }
  });

  app.get('/api/v1/documents', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireUser(deps, request);
    const filters = parseListQuery(request.query);
    const documents = await listDocumentsWithDtos(db, jobs, view.workspaceId, filters);
    return reply.send({ ok: true, value: { documents }, requestId: request.id });
  });

  app.get('/api/v1/documents/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireUser(deps, request);
    const { id } = request.params as { id: string };
    if (!id || id.length > 300) throw new ApiError(404, 'not_found', '资料不存在。');
    const row = await getDocument(db, view.workspaceId, id);
    if (!row || row.deleted_at) throw new ApiError(404, 'not_found', '资料不存在。');
    const [dto] = await buildDocumentDtos(db, jobs, view.workspaceId, [row]);
    return reply.send({ ok: true, value: dto, requestId: request.id });
  });

  app.get('/api/v1/documents/:id/content', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireUser(deps, request);
    const { id } = request.params as { id: string };
    const query = (request.query ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(query)) {
      if (key !== 'download') throw new ApiError(400, 'invalid_request', '查询参数不被支持。');
    }
    const downloadRaw = query.download;
    if (downloadRaw !== undefined && !['1', '0', 'true', 'false'].includes(String(downloadRaw))) {
      throw new ApiError(400, 'invalid_request', 'download 参数无效。');
    }
    const attachment = downloadRaw === '1' || downloadRaw === 'true';
    const row = await getDocument(db, view.workspaceId, id);
    if (!row) throw new ApiError(404, 'not_found', '资料不存在。');
    if (row.deleted_at) throw new ApiError(410, 'gone', '资料已删除。');
    const blob = await blobStore.stat(row.sha256);
    if (!blob) throw new ApiError(404, 'not_found', '资料内容不存在。');
    reply.header('Content-Type', contentTypeForFileType(row.file_type));
    reply.header('Content-Disposition', contentDisposition(row.original_filename, attachment));
    reply.header('Content-Length', String(blob.size));
    reply.header('Cache-Control', 'private, no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    // Stream through SHA-256 verification: a corrupt/truncated blob aborts the
    // response (client sees a truncated transfer) and only a safe code is logged.
    // Verification runs while serving; complete content is only delivered when
    // the re-computed hash matches the recorded content address.
    // Open the verified stream before hijacking so missing/invalid blobs still return a JSON error.
    const verified = await blobStore.createVerifiedReadStream(row.sha256);
    reply.hijack();
    reply.raw.statusCode = 200;
    const contentLength = String(blob.size);
    reply.raw.setHeader('Content-Type', contentTypeForFileType(row.file_type));
    reply.raw.setHeader('Content-Disposition', contentDisposition(row.original_filename, attachment));
    reply.raw.setHeader('Content-Length', contentLength);
    reply.raw.setHeader('Cache-Control', 'private, no-store');
    reply.raw.setHeader('X-Content-Type-Options', 'nosniff');
    reply.raw.setHeader('Referrer-Policy', 'no-referrer');
    reply.raw.setHeader('Vary', 'Origin');
    reply.raw.setHeader('X-Request-Id', request.id);
    verified.on('error', (error: unknown) => {
      if (error instanceof ApiError && error.code === 'storage_corrupt') {
        safeLog({ event: 'document_content_integrity_failed', requestId: request.id, code: 'storage_integrity_failed' });
      }
      // Destroy the response: the client sees an aborted/truncated transfer, never the corrupt bytes.
      try { reply.raw.destroy(); } catch { /* socket already closed */ }
    });
    verified.on('end', () => {
      try { reply.raw.end(); } catch { /* socket closed */ }
    });
    verified.pipe(reply.raw);
    return reply;
  });

  app.patch('/api/v1/documents/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireWriter(deps, request);
    await rateLimiter.consume(`documents:write:${view.userId}`, WRITE_RATE_LIMIT, 60_000);
    const { id } = request.params as { id: string };
    const body = parseSchema(patchSchema, request.body) as z.infer<typeof patchSchema>;
    if (body.title === undefined && body.category === undefined && body.projectNoteIds === undefined) {
      throw new ApiError(400, 'invalid_request', '至少提供一个要修改的字段。', false, undefined, { issues: [{ path: 'body', message: '没有可更新的字段' }] });
    }
    const title = body.title !== undefined ? body.title.trim() : undefined;
    if (body.title !== undefined && !title) {
      throw new ApiError(422, 'validation_failed', '资料标题不能为空。', false, undefined, { issues: [{ path: 'title', message: '不能为空' }] });
    }
    const category = body.category !== undefined ? body.category.trim() : undefined;
    const noteIds = body.projectNoteIds !== undefined ? [...new Set(body.projectNoteIds)] : undefined;
    const result = await db.transaction(async sql => {
      const locked = await sql.query<{ id: string }>(
        'SELECT id FROM documents WHERE workspace_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE', [view.workspaceId, id]);
      if (!locked.rows[0]) throw new ApiError(404, 'not_found', '资料不存在。');
      if (noteIds !== undefined && noteIds.length > 0) {
        const valid = await existingProjectNoteIds(sql, view.workspaceId, noteIds);
        const invalid = noteIds.filter(noteId => !valid.has(noteId));
        if (invalid.length > 0) {
          throw new ApiError(422, 'validation_failed', '部分绑定的项目笔记不存在或已删除。', false, undefined, {
            issues: invalid.slice(0, 20).map(noteId => ({ path: 'projectNoteIds', message: `项目笔记不存在或不可绑定：${noteId}` })),
          });
        }
      }
      const updated = await updateDocumentMeta(sql, { workspaceId: view.workspaceId, id, ...(title !== undefined ? { title } : {}), ...(category !== undefined ? { category } : {}) });
      if (!updated) throw new ApiError(404, 'not_found', '资料不存在。');
      if (noteIds !== undefined) await replaceDocumentBindings(sql, view.workspaceId, id, noteIds);
      const row = await getDocument(sql, view.workspaceId, id);
      const bindings = (await listBindings(sql, view.workspaceId, [id])).get(id) ?? [];
      if (!row) throw new ApiError(404, 'not_found', '资料不存在。');
      return { row, bindings };
    });
    const dtoRows = await buildDocumentDtos(db, jobs, view.workspaceId, [result.row as DocumentWithFile]);
    return reply.send({ ok: true, value: dtoRows[0], requestId: request.id });
  });

  app.delete('/api/v1/documents/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireWriter(deps, request);
    await rateLimiter.consume(`documents:write:${view.userId}`, WRITE_RATE_LIMIT, 60_000);
    const { id } = request.params as { id: string };
    if (!id || id.length > 300) throw new ApiError(404, 'not_found', '资料不存在。');
    const outcome = await db.transaction(async sql => softDeleteDocument(sql, view.workspaceId, id));
    if (!outcome.found) throw new ApiError(404, 'not_found', '资料不存在。');
    await jobs.cancelDocumentJobs(view.workspaceId, id).catch(() => 0);
    return reply.send({ ok: true, value: { deleted: true }, requestId: request.id });
  });

  app.get('/api/v1/documents/:id/structure', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireUser(deps, request);
    const { id } = request.params as { id: string };
    const row = await getDocument(db, view.workspaceId, id);
    if (!row || row.deleted_at) throw new ApiError(404, 'not_found', '资料不存在。');
    const artifact = await findArtifactRow(db, { workspaceId: view.workspaceId, kind: 'structured_document', documentId: id, sourceVersion: row.sha256 });
    if (!artifact) throw new ApiError(409, 'index_not_ready', '资料尚未解析完成，暂无结构化内容。');
    let payload: unknown;
    try { payload = await readArtifactPayload(db, blobStore, artifact.id); }
    catch { throw new ApiError(409, 'index_not_ready', '资料结构化内容暂不可用。'); }
    if (!payload || typeof payload !== 'object') throw new ApiError(409, 'index_not_ready', '资料结构化内容暂不可用。');
    const document = payload as StructuredDocument;
    return reply.send({
      ok: true,
      value: {
        documentId: id,
        sourceVersion: artifact.source_version,
        schemaVersion: artifact.schema_version,
        structure: {
          docId: document.docId,
          normalizedText: document.normalizedText,
          blocks: (document.blocks ?? []).slice(0, 20_000).map(block => ({
            id: block.id, textStart: block.textStart, textEnd: block.textEnd, kind: block.kind,
            sectionPath: block.sectionPath, locator: block.locator,
          })),
          ...(document.preprocessing ? { preprocessing: document.preprocessing } : {}),
        },
      },
      requestId: request.id,
    });
  });

  app.get('/api/v1/documents/:id/chunks/:chunkId', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireUser(deps, request);
    const { id, chunkId } = request.params as { id: string; chunkId: string };
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(chunkId)) throw new ApiError(404, 'not_found', '片段不存在。');
    const row = await getDocument(db, view.workspaceId, id);
    if (!row || row.deleted_at) throw new ApiError(404, 'not_found', '资料不存在。');
    const chunk = await db.query<{ chunk_index: number; text_content: string; section_path: string; locator: unknown; source_version: string }>(
      `SELECT chunk_index, text_content, section_path, locator, source_version FROM document_chunks
        WHERE workspace_id=$1 AND document_id=$2 AND id=$3`, [view.workspaceId, id, chunkId]);
    const found = chunk.rows[0];
    if (!found) throw new ApiError(404, 'not_found', '片段不存在。');
    return reply.send({
      ok: true,
      value: {
        chunk: {
          chunkId, documentId: id, chunkIndex: found.chunk_index, text: found.text_content,
          sectionPath: found.section_path, locator: found.locator, sourceVersion: found.source_version,
        },
      },
      requestId: request.id,
    });
  });

  app.post('/api/v1/documents/:id/parse', async (request: FastifyRequest, reply: FastifyReply) => {
    const view = await requireWriter(deps, request);
    await rateLimiter.consume(`documents:parse:${view.userId}`, 30, 60_000);
    const { id } = request.params as { id: string };
    const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
    const stored = await runIdempotent(db, view.userId, idempotencyKey, 'documents.parse', { documentId: id }, async sql => {
      const locked = await sql.query<{ id: string; deleted_at: Date | null }>(
        'SELECT id, deleted_at FROM documents WHERE workspace_id=$1 AND id=$2 FOR UPDATE', [view.workspaceId, id]);
      if (!locked.rows[0] || locked.rows[0].deleted_at) throw new ApiError(404, 'not_found', '资料不存在。');
      if (await jobs.hasActiveDocumentJob(view.workspaceId, id)) {
        throw new ApiError(409, 'document_parse_active', '该资料已有解析任务正在进行中。');
      }
      await setDocumentStatus(sql, view.workspaceId, id, 'queued', null);
      const job = await jobs.createJob({
        userId: view.userId, workspaceId: view.workspaceId, kind: DOCUMENT_PARSE_KIND,
        payload: { documentId: id, fileId: (await sql.query<{ file_id: string }>('SELECT file_id FROM documents WHERE workspace_id=$1 AND id=$2', [view.workspaceId, id])).rows[0]?.file_id },
        queueOptions: documentParseQueueOptions(config),
      });
      return { jobId: job.id };
    });
    const row = await getDocument(db, view.workspaceId, id);
    if (!row || row.deleted_at) throw new ApiError(404, 'not_found', '资料不存在。');
    const jobView = await jobs.getJob(view.userId, stored.jobId).catch(() => null);
    const bindings = (await listBindings(db, view.workspaceId, [id])).get(id) ?? [];
    const dto = documentDto(row, bindings, jobView);
    return reply.send({ ok: true, value: { document: dto, job: jobView }, requestId: request.id });
  });
}

