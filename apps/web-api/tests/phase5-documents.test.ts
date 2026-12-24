import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { createDatabase, type Database } from '../src/db.js';
import { applyMigrations } from '../src/migrations.js';
import { createApp } from '../src/http.js';
import { readConfig, type ApiConfig } from '../src/config.js';
import { LocalBlobStore } from '../src/storage/blobStore.js';
import { bootstrapAdmin } from '../src/auth/bootstrap.js';
import { JobService } from '../src/jobs/jobService.js';
import { registerDocumentParseWorker } from '../src/documents/parseWorker.js';
import { DOCUMENT_PARSE_KIND } from '../src/documents/parseQueue.js';
import { readArtifactPayload } from '../src/documents/artifacts.js';
import { extractPdfStructured } from '../src/parsing/pdf.js';
import { DocumentParseError } from '../src/parsing/errors.js';
import { inspectZip, unzipOfficeSafe, ZIP_LIMITS } from '../src/parsing/zip.js';
import { createIsolatedDatabase, makeTempDir, requireDatabase, validEnv } from './helpers.js';

const ORIGIN = 'http://localhost:8080';
const ADMIN_EMAIL = 'admin@example.test';
const ADMIN_PASSWORD = 'Admin bootstrap password 123';
const MEMBER_PASSWORD = 'Member activation password 456';

interface H5 {
  app: ReturnType<typeof createApp>;
  db: Database;
  config: ApiConfig;
  storage: LocalBlobStore;
  jobs: JobService;
  baseUrl: string;
  logs: Array<Record<string, unknown>>;
  now: { value: number };
  filesDir: string;
}

async function createHarness(t: any, options: { env?: Record<string, string>; worker?: boolean; reuse?: { dbFixture: any; filesDir: string } } = {}): Promise<H5> {
  const dbFixture = options.reuse?.dbFixture ?? await createIsolatedDatabase('p5');
  const fixture = options.reuse ? { directory: options.reuse.filesDir, cleanup: async () => undefined } : await makeTempDir('p5files');
  if (!options.reuse) {
    t.after(async () => { await fixture.cleanup(); await dbFixture.close(); });
  }
  const db = createDatabase(dbFixture.appUrl);
  t.after(() => db.close());
  if (!options.reuse) await applyMigrations(db);
  const filesDir = path.join(fixture.directory, 'files');
  const config = readConfig(validEnv({ DATABASE_URL: dbFixture.appUrl, ...(options.env ?? {}) }));
  const storage = new LocalBlobStore(filesDir);
  const logs: Array<Record<string, unknown>> = [];
  const now = { value: Date.parse('2026-12-21T00:00:00.000Z') };
  const jobs = new JobService({ connectionString: dbFixture.appUrl, supervise: false, log: () => undefined });
  t.after(() => jobs.stop());
  const app = createApp({
    config, db, storage, jobs, log: entry => logs.push(entry as unknown as Record<string, unknown>),
    clock: () => new Date(now.value), jobEventsPollMs: 25, jobEventsHeartbeatMs: 40,
  });
  t.after(() => app.close());
  await app.listen({ host: '127.0.0.1', port: 0 });
  const baseUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  if (options.worker) await registerDocumentParseWorker({ db, blobStore: storage, jobs, config, cancelPollMs: 25 });
  return { app, db, config, storage, jobs, baseUrl, logs, now, filesDir };
}

function cookiePair(res: Response): string {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie') ?? ''];
  return raw[0].split(';')[0];
}

async function signIn(h: H5, email: string, password: string): Promise<{ cookie: string; csrf: string }> {
  const res = await fetch(`${h.baseUrl}/api/v1/auth/sign-in`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as any;
  return { cookie: cookiePair(res), csrf: body.value.csrfToken };
}

async function bootstrapAdminAccount(h: H5) {
  const result = await bootstrapAdmin(h.db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PASSWORD });
  assert.equal(result.status, 'created');
  return signIn(h, ADMIN_EMAIL, ADMIN_PASSWORD);
}

async function createMember(h: H5, admin: { cookie: string; csrf: string }, email = 'member@example.test') {
  const res = await fetch(`${h.baseUrl}/api/v1/admin/users`, {
    method: 'POST',
    headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('member'), 'content-type': 'application/json' },
    body: JSON.stringify({ email, displayName: '成员' }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  const created = await res.json() as any;
  const act = await fetch(`${h.baseUrl}/api/v1/auth/activate`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ code: created.value.activationCode, password: MEMBER_PASSWORD }) });
  assert.equal(act.status, 200);
  const body = await act.json() as any;
  return { cookie: cookiePair(act), csrf: body.value.csrfToken, userId: created.value.user.id as string };
}

let counter = 0;
function idemKey(prefix = 'p5'): string { counter += 1; return `${prefix}-${Date.now()}-${counter}-key`; }

function makeNote(overrides: Record<string, unknown> = {}) {
  return {
    id: 'note-1', title: '项目一', content: '正文内容', noteType: 'project',
    tags: [], links: [], backlinks: [], dueDates: [],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

async function createNote(h: H5, actor: { cookie: string; csrf: string }, note: Record<string, unknown>) {
  const res = await fetch(`${h.baseUrl}/api/v1/notes/delta`, {
    method: 'POST',
    headers: { origin: ORIGIN, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'idempotency-key': idemKey('note'), 'content-type': 'application/json' },
    body: JSON.stringify({ baseVersions: { [note.id as string]: null }, upserts: [{ note, before: null }], removed: [] }),
  });
  assert.equal(res.status, 200, await res.clone().text());
}

function textBytes(text: string): Uint8Array { return new TextEncoder().encode(text); }

function docxBytes(bodyXml: string, extra: Record<string, Uint8Array> = {}): Uint8Array {
  return zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
    'word/document.xml': strToU8(`<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`),
    ...extra,
  });
}

function pptxBytes(): Uint8Array {
  return zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
    'ppt/slides/slide1.xml': strToU8('<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><a:p><a:r><a:t>幻灯片标题</a:t></a:r></a:p><a:p><a:r><a:t>要点内容</a:t></a:r></a:p></p:sld>'),
    'ppt/notesSlides/notesSlide1.xml': strToU8('<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>演讲备注</a:t></a:r></a:p></p:notes>'),
  });
}

function buildDocx(body: Array<{ text: string; heading?: number }>): Uint8Array {
  const xml = body.map(item => `<w:p>${item.heading ? `<w:pPr><w:pStyle w:val="Heading${item.heading}"/></w:pPr>` : ''}<w:r><w:t>${item.text}</w:t></w:r></w:p>`).join('');
  return docxBytes(xml);
}

async function upload(
  h: H5, actor: { cookie: string; csrf: string }, bytes: Uint8Array, filename: string,
  options: { key?: string; metadata?: unknown; rawMetadata?: string; form?: FormData } = {},
): Promise<Response> {
  let form = options.form;
  if (!form) {
    form = new FormData();
    if (options.rawMetadata !== undefined) form.set('metadata', options.rawMetadata);
    else if (options.metadata !== undefined) form.set('metadata', JSON.stringify(options.metadata));
    form.set('file', new Blob([bytes]), filename);
  }
  return fetch(`${h.baseUrl}/api/v1/documents`, {
    method: 'POST',
    headers: { origin: ORIGIN, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'idempotency-key': options.key ?? idemKey('up') },
    body: form,
  });
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 10_000, intervalMs = 60): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitFor timed out');
}

async function getDoc(h: H5, actor: { cookie: string }, id: string): Promise<any> {
  const res = await fetch(`${h.baseUrl}/api/v1/documents/${id}`, { headers: { cookie: actor.cookie } });
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()).value;
}

async function getJob(h: H5, actor: { cookie: string }, id: string): Promise<any> {
  const res = await fetch(`${h.baseUrl}/api/v1/jobs/${id}`, { headers: { cookie: actor.cookie } });
  return res.json();
}

interface SseEvent { event: string; data: any }
async function readSse(response: Response): Promise<SseEvent[]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events: SseEvent[] = [];
  let currentEvent = 'message';
  let dataLines: string[] = [];
  const flush = () => {
    if (dataLines.length) {
      events.push({ event: currentEvent, data: JSON.parse(dataLines.join('\n')) });
      dataLines = []; currentEvent = 'message';
    }
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (line === '') { flush(); continue; }
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) currentEvent = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
  }
  flush();
  return events;
}

test('migration 006: files/documents/bindings/generated_artifacts constraints and nulls-not-distinct uniqueness', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  const admin = await bootstrapAdminAccount(h);
  const owner = (await h.db.query<{ id: string; workspace_id: string }>(
    "SELECT u.id, w.id AS workspace_id FROM users u JOIN workspaces w ON w.owner_user_id=u.id WHERE u.email=$1", [ADMIN_EMAIL])).rows[0];
  const sha = 'a'.repeat(64);
  const file = await h.db.query<{ id: string }>(
    `INSERT INTO files(workspace_id, sha256, size_bytes, mime_type, storage_key, original_filename, created_by)
     VALUES($1,$2,10,'text/plain','sha256/aa/${sha}','a.txt',$3) RETURNING id`, [owner.workspace_id, sha, owner.id]);
  await assert.rejects(h.db.query(
    `INSERT INTO files(workspace_id, sha256, size_bytes, mime_type, storage_key, created_by) VALUES($1,$2,10,'text/plain','k',$3)`,
    [owner.workspace_id, sha, owner.id]), /duplicate key/);
  await assert.rejects(h.db.query(
    `INSERT INTO files(workspace_id, sha256, size_bytes, mime_type, storage_key, created_by) VALUES($1,'BAD',1,'t','k',$2)`,
    [owner.workspace_id, owner.id]), /check constraint/);
  const doc = await h.db.query<{ id: string }>(
    `INSERT INTO documents(workspace_id, id, file_id, title, original_filename, file_type, mime_type, size_bytes)
     VALUES($1,'doc-1',$2,'标题','a.txt','txt','text/plain',10) RETURNING id`, [owner.workspace_id, file.rows[0].id]);
  assert.equal(doc.rows[0].id, 'doc-1');
  await assert.rejects(h.db.query(
    `INSERT INTO documents(workspace_id, id, file_id, title, original_filename, file_type, mime_type, size_bytes, status)
     VALUES($1,'doc-2',$2,'t','a.txt','txt','text/plain',10,'bogus')`, [owner.workspace_id, file.rows[0].id]), /check constraint/);
  // Binding FK requires an existing note in the same workspace.
  await assert.rejects(h.db.query(
    `INSERT INTO document_note_bindings(workspace_id, document_id, note_id) VALUES($1,'doc-1','missing-note')`, [owner.workspace_id]), /foreign key/);
  await createNote(h, admin, makeNote({ id: 'proj-mig', title: '项目迁移' }));
  await h.db.query(`INSERT INTO document_note_bindings(workspace_id, document_id, note_id) VALUES($1,'doc-1','proj-mig')`, [owner.workspace_id]);
  // generated_artifacts: exactly one of payload/blob_sha256; nulls not distinct unique.
  await assert.rejects(h.db.query(
    `INSERT INTO generated_artifacts(workspace_id, kind, schema_version, document_id, source_version) VALUES($1,'structured_document',1,'doc-1','v1')`, [owner.workspace_id]), /check constraint/);
  await assert.rejects(h.db.query(
    `INSERT INTO generated_artifacts(workspace_id, kind, schema_version, document_id, source_version, payload, blob_sha256)
     VALUES($1,'structured_document',1,'doc-1','v1','{}'::jsonb,$2)`, [owner.workspace_id, sha]), /check constraint/);
  const art = await h.db.query<{ id: string }>(
    `INSERT INTO generated_artifacts(workspace_id, kind, schema_version, document_id, source_version, payload)
     VALUES($1,'structured_document',1,'doc-1','v1','{"a":1}'::jsonb) RETURNING id`, [owner.workspace_id]);
  await assert.rejects(h.db.query(
    `INSERT INTO generated_artifacts(workspace_id, kind, schema_version, document_id, source_version, payload)
     VALUES($1,'structured_document',1,'doc-1','v1','{"a":2}'::jsonb)`, [owner.workspace_id]), /duplicate key/);
  // NULL document_id/source_version compare equal under NULLS NOT DISTINCT.
  const noteArt = await h.db.query<{ id: string }>(
    `INSERT INTO generated_artifacts(workspace_id, kind, schema_version, note_id, payload)
     VALUES($1,'note_artifact',1,'proj-mig','{"n":1}'::jsonb) RETURNING id`, [owner.workspace_id]);
  assert.ok(noteArt.rows[0].id);
  await assert.rejects(h.db.query(
    `INSERT INTO generated_artifacts(workspace_id, kind, schema_version, note_id, payload)
     VALUES($1,'note_artifact',1,'proj-mig','{"n":2}'::jsonb)`, [owner.workspace_id]), /duplicate key/);
  assert.ok(art.rows[0].id);
});

test('documents upload/CRUD/idempotency/content: 201 upload, replay/conflict, dedupe, bindings, patch, soft delete, cross-user 404', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  const admin = await bootstrapAdminAccount(h);
  const member = await createMember(h, admin);
  await createNote(h, admin, makeNote({ id: 'proj-1', title: '项目一' }));
  await createNote(h, admin, makeNote({ id: 'proj-2', title: '项目二' }));
  await createNote(h, admin, makeNote({ id: 'know-1', title: '知识点', noteType: 'knowledge' }));
  await createNote(h, member, makeNote({ id: 'member-proj', title: '成员项目' }));

  const bytes = textBytes('第一章 资料正文 SECRET_DOC_BODY_MARKER\n\n第二段内容。');
  const key = idemKey('upload');
  const res = await upload(h, admin, bytes, '../../dir/reading.txt', {
    key, metadata: { title: '参考资料', category: '课程', projectNoteIds: ['proj-1'] },
  });
  assert.equal(res.status, 201, await res.clone().text());
  const created = (await res.json()).value;
  const doc = created.document;
  const job = created.job;
  assert.equal(doc.title, '参考资料');
  assert.equal(doc.originalFilename, 'reading.txt');
  assert.equal(doc.fileType, 'txt');
  assert.match(doc.mimeType, /^text\/plain/);
  assert.equal(doc.size, bytes.length);
  assert.equal(doc.category, '课程');
  assert.equal(doc.status, 'queued');
  assert.deepEqual(doc.bindings, ['proj-1']);
  assert.equal(doc.parseJobId, job.id);
  assert.equal(job.kind, 'document.parse');
  assert.equal(job.status, 'queued');
  assert.equal(job.id, doc.parseJobId);
  const fileRows = (await h.db.query<{ sha256: string; storage_key: string }>('SELECT sha256, storage_key FROM files')).rows;
  assert.equal(fileRows.length, 1);
  assert.equal(fileRows[0].storage_key, `sha256/${fileRows[0].sha256.slice(0, 2)}/${fileRows[0].sha256}`);
  assert.equal(await h.storage.exists(fileRows[0].sha256), true);

  // Replay same key + same payload → identical document/job, no new rows.
  const replay = await upload(h, admin, bytes, '../../dir/reading.txt', {
    key, metadata: { title: '参考资料', category: '课程', projectNoteIds: ['proj-1'] },
  });
  assert.equal(replay.status, 201);
  const replayed = (await replay.json()).value;
  assert.equal(replayed.document.id, doc.id);
  assert.equal(replayed.job.id, job.id);
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM documents')).rows[0].n, '1');
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM files')).rows[0].n, '1');
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM pgboss.job WHERE name=$1', [DOCUMENT_PARSE_KIND])).rows[0].n, '1');
  // Same key + different metadata/file → 409 idempotency_conflict.
  const conflict1 = await upload(h, admin, bytes, 'reading.txt', { key, metadata: { title: '另一个标题' } });
  assert.equal(conflict1.status, 409);
  assert.equal((await conflict1.json()).error.code, 'idempotency_conflict');
  const conflict2 = await upload(h, admin, textBytes('different content'), 'reading.txt', {
    key, metadata: { title: '参考资料', category: '课程', projectNoteIds: ['proj-1'] },
  });
  assert.equal(conflict2.status, 409);
  assert.equal((await conflict2.json()).error.code, 'idempotency_conflict');
  // Same bytes with a new key → new document reusing the same files row (workspace content dedupe).
  const dup = await upload(h, admin, bytes, 'reading-copy.txt', { metadata: { category: '课程' } });
  assert.equal(dup.status, 201);
  const dupValue = (await dup.json()).value;
  assert.notEqual(dupValue.document.id, doc.id);
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM files')).rows[0].n, '1');
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM documents')).rows[0].n, '2');

  // List/filters/query validation: no storage_key or local paths in responses.
  const listRes = await fetch(`${h.baseUrl}/api/v1/documents`, { headers: { cookie: admin.cookie } });
  assert.equal(listRes.status, 200);
  const listText = await listRes.clone().text();
  assert.equal(listText.includes('storage_key'), false);
  assert.equal(listText.includes('sha256/'), false);
  assert.equal(listText.includes(h.filesDir), false);
  const list = JSON.parse(listText).value.documents as any[];
  assert.equal(list.length, 2);
  assert.equal(list[0].parseJobId !== null, true);
  const filtered = (await (await fetch(`${h.baseUrl}/api/v1/documents?category=${encodeURIComponent('课程')}&projectNoteId=proj-1&status=queued`, { headers: { cookie: admin.cookie } })).json()).value.documents;
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, doc.id);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents?bogus=1`, { headers: { cookie: admin.cookie } })).status, 400);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents?status=nope`, { headers: { cookie: admin.cookie } })).status, 400);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}`, { headers: { cookie: member.cookie } })).status, 404);
  assert.equal((await (await fetch(`${h.baseUrl}/api/v1/documents`, { headers: { cookie: member.cookie } })).json()).value.documents.length, 0);

  // Detail + authenticated content stream.
  const detailRes = await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}`, { headers: { cookie: admin.cookie } });
  assert.equal(detailRes.status, 200);
  const detailText = await detailRes.clone().text();
  assert.equal(detailText.includes('storage_key'), false);
  const detail = JSON.parse(detailText).value;
  assert.deepEqual(detail.bindings, ['proj-1']);
  const contentRes = await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}/content`, { headers: { cookie: admin.cookie } });
  assert.equal(contentRes.status, 200);
  assert.match(contentRes.headers.get('content-type') ?? '', /^text\/plain/);
  assert.equal(contentRes.headers.get('cache-control'), 'private, no-store');
  assert.equal(contentRes.headers.get('x-content-type-options'), 'nosniff');
  assert.match(contentRes.headers.get('content-disposition') ?? '', /^inline; filename="reading\.txt"/);
  assert.deepEqual(new Uint8Array(await contentRes.arrayBuffer()), bytes);
  const dlRes = await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}/content?download=1`, { headers: { cookie: admin.cookie } });
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get('content-disposition') ?? '', /^attachment; filename="reading\.txt"/);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}/content?path=/etc/passwd`, { headers: { cookie: admin.cookie } })).status, 400);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}/content`, { headers: { cookie: member.cookie } })).status, 404);

  // PATCH: category/title/bindings replace; validation failures 422/400; cross-user 404.
  const patch = (actor: { cookie: string; csrf: string }, body: unknown, id = doc.id) => fetch(`${h.baseUrl}/api/v1/documents/${id}`, {
    method: 'PATCH', headers: { origin: ORIGIN, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const patched = await patch(admin, { title: '新标题', category: '新分类', projectNoteIds: ['proj-2'] });
  assert.equal(patched.status, 200, await patched.clone().text());
  const patchedDoc = (await patched.json()).value;
  assert.equal(patchedDoc.title, '新标题');
  assert.equal(patchedDoc.category, '新分类');
  assert.deepEqual(patchedDoc.bindings, ['proj-2']);
  assert.equal(patchedDoc.version, doc.version + 1);
  assert.equal((await patch(admin, { projectNoteIds: ['missing-note'] })).status, 422);
  assert.equal((await patch(admin, { projectNoteIds: ['know-1'] })).status, 422);
  assert.equal((await patch(admin, { projectNoteIds: ['member-proj'] })).status, 422);
  assert.equal((await patch(admin, { unknownField: 'x' })).status, 400);
  assert.equal((await patch(admin, {})).status, 400);
  assert.equal((await patch(member, { category: 'x' })).status, 404);
  const cleared = await patch(admin, { projectNoteIds: [] });
  assert.equal(cleared.status, 200);
  assert.deepEqual((await cleared.json()).value.bindings, []);
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM document_note_bindings WHERE document_id=$1', [doc.id])).rows[0].n, '0');
  const restore = await patch(admin, { projectNoteIds: ['proj-1', 'proj-2'] });
  assert.deepEqual((await restore.json()).value.bindings, ['proj-1', 'proj-2']);

  // DELETE: soft delete, bindings removed, pending job cancelled, content 410, idempotent, cross-user 404.
  const del = await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}`, { method: 'DELETE', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf } });
  assert.equal(del.status, 200);
  assert.deepEqual((await del.json()).value, { deleted: true });
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM document_note_bindings WHERE document_id=$1', [doc.id])).rows[0].n, '0');
  const jobAfter = await getJob(h, admin, job.id);
  assert.equal(jobAfter.value.status, 'cancelled');
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}/content`, { headers: { cookie: admin.cookie } })).status, 410);
  assert.equal((await (await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}/content`, { headers: { cookie: admin.cookie } })).json()).error.code, 'gone');
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}`, { headers: { cookie: admin.cookie } })).status, 404);
  const delAgain = await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}`, { method: 'DELETE', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf } });
  assert.equal(delAgain.status, 200);
  assert.deepEqual((await delAgain.json()).value, { deleted: true });
  const delOther = await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}`, { method: 'DELETE', headers: { origin: ORIGIN, cookie: member.cookie, 'x-csrf-token': member.csrf } });
  assert.equal(delOther.status, 404);
  const listAfter = (await (await fetch(`${h.baseUrl}/api/v1/documents`, { headers: { cookie: admin.cookie } })).json()).value.documents;
  assert.equal(listAfter.some((item: any) => item.id === doc.id), false);
  assert.equal(listAfter.length, 1);

  // Logs never contain file content/path/storage key.
  const logText = JSON.stringify(h.logs);
  for (const needle of ['SECRET_DOC_BODY_MARKER', fileRows[0].storage_key, h.filesDir, 'reading.txt']) {
    assert.equal(logText.includes(needle), false, `logs leaked ${needle}`);
  }
});

test('upload validation/auth: Origin/CSRF/auth/idempotency, metadata strictness, forged/unsupported types 415, bindings 422', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  const admin = await bootstrapAdminAccount(h);
  const bytes = textBytes('hello document');
  // Auth/Origin/CSRF/idempotency gates.
  const noCookie = new FormData(); noCookie.set('file', new Blob([bytes]), 'a.txt');
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents`, { method: 'POST', headers: { origin: ORIGIN, 'idempotency-key': idemKey() }, body: noCookie })).status, 401);
  const noOriginForm = new FormData(); noOriginForm.set('file', new Blob([bytes]), 'a.txt');
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents`, { method: 'POST', headers: { cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey() }, body: noOriginForm })).status, 403);
  const noCsrfForm = new FormData(); noCsrfForm.set('file', new Blob([bytes]), 'a.txt');
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents`, { method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'idempotency-key': idemKey() }, body: noCsrfForm })).status, 403);
  const noKeyForm = new FormData(); noKeyForm.set('file', new Blob([bytes]), 'a.txt');
  const noKeyRes = await fetch(`${h.baseUrl}/api/v1/documents`, { method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf }, body: noKeyForm });
  assert.equal(noKeyRes.status, 400);
  assert.equal((await noKeyRes.json()).error.code, 'idempotency_required');
  // Non-multipart JSON → 415.
  const jsonRes = await fetch(`${h.baseUrl}/api/v1/documents`, { method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey(), 'content-type': 'application/json' }, body: '{}' });
  assert.equal(jsonRes.status, 415);
  // Metadata strict schema / invalid JSON / fileType mismatch / invalid bindings.
  const badJson = await upload(h, admin, bytes, 'a.txt', { rawMetadata: '{bad' });
  assert.equal(badJson.status, 422);
  assert.equal((await badJson.json()).error.code, 'validation_failed');
  const unknownField = await upload(h, admin, bytes, 'a.txt', { metadata: { title: 'x', unknown: 1 } });
  assert.equal(unknownField.status, 422);
  const mismatch = await upload(h, admin, bytes, 'a.txt', { metadata: { fileType: 'pdf' } });
  assert.equal(mismatch.status, 422);
  const badBinding = await upload(h, admin, bytes, 'a.txt', { metadata: { projectNoteIds: ['missing-note'] } });
  assert.equal(badBinding.status, 422);
  assert.equal((await badBinding.json()).error.code, 'validation_failed');
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM documents')).rows[0].n, '0');
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM files')).rows[0].n, '0');
  // Forged / unsupported uploads → 415; nothing persisted, temp cleaned.
  for (const [filename, content] of [
    ['fake.pdf', textBytes('%PDF magic missing')],
    ['fake.docx', textBytes('plain text pretending to be docx')],
    ['fake.pptx', textBytes('plain text pretending to be pptx')],
    ['page.html', textBytes('<html><script>alert(1)</script></html>')],
    ['image.svg', textBytes('<svg onload="alert(1)"></svg>')],
    ['run.exe', textBytes('MZ')],
    ['noext', textBytes('hello')],
  ] as Array<[string, Uint8Array]>) {
    const res = await upload(h, admin, content, filename);
    assert.equal(res.status, 415, `${filename}: ${res.status}`);
    assert.equal((await res.json()).error.code, 'unsupported_media_type');
  }
  // A binary file named .txt (NUL bytes) is rejected as forged text.
  const binaryTxt = await upload(h, admin, new Uint8Array([0x00, 0x01, 0x02, 0x41]), 'binary.txt');
  assert.equal(binaryTxt.status, 415);
  // Valid docx/pptx/md magic accepted.
  const md = await upload(h, admin, textBytes('# 标题\n\n内容'), 'doc.md');
  assert.equal(md.status, 201, await md.clone().text());
  const docx = await upload(h, admin, buildDocx([{ text: '标题', heading: 1 }, { text: '正文' }]), 'doc.docx');
  assert.equal(docx.status, 201, await docx.clone().text());
  const pptx = await upload(h, admin, pptxBytes(), 'deck.pptx');
  assert.equal(pptx.status, 201, await pptx.clone().text());
  // Temp upload files are cleaned up after the multipart loop.
  const tmpDir = path.join(h.filesDir, 'tmp');
  const leftovers = await readdir(tmpDir).catch(() => [] as string[]);
  assert.deepEqual(leftovers.filter(name => name.startsWith('upload.')), []);
});

test('upload limits: LOGINOTE_MAX_UPLOAD_BYTES 413 boundary and workspace quota 413 + concurrent quota race', async t => {
  if (!requireDatabase(t)) return;
  const small = await createHarness(t, { env: { LOGINOTE_MAX_UPLOAD_BYTES: '1024' } });
  const adminSmall = await bootstrapAdminAccount(small);
  const over = await upload(small, adminSmall, textBytes('a'.repeat(2048)), 'big.txt');
  assert.equal(over.status, 413);
  assert.equal((await over.json()).error.code, 'payload_too_large');
  assert.equal((await small.db.query<{ n: string }>('SELECT count(*)::text AS n FROM documents')).rows[0].n, '0');
  const tmpDir = path.join(small.filesDir, 'tmp');
  assert.deepEqual((await readdir(tmpDir).catch(() => [] as string[])).filter(name => name.startsWith('upload.')), []);
  const exact = await upload(small, adminSmall, textBytes('b'.repeat(1024)), 'exact.txt');
  assert.equal(exact.status, 201, await exact.clone().text());

  const quota = await createHarness(t, { env: { LOGINOTE_WORKSPACE_QUOTA_BYTES: '100', LOGINOTE_MAX_UPLOAD_BYTES: '10240' } });
  const adminQuota = await bootstrapAdminAccount(quota);
  const first = await upload(quota, adminQuota, textBytes('q'.repeat(60)), 'q1.txt');
  assert.equal(first.status, 201, await first.clone().text());
  const second = await upload(quota, adminQuota, textBytes('w'.repeat(60)), 'q2.txt');
  assert.equal(second.status, 413);
  const secondBody = (await second.json()).error;
  assert.equal(secondBody.code, 'payload_too_large');
  assert.equal(secondBody.details.limit, 100);
  assert.equal(secondBody.details.used, 60);
  // Two 30-byte uploads race for the remaining 40 bytes: exactly one admitted.
  const [a, b] = await Promise.all([
    upload(quota, adminQuota, textBytes('a'.repeat(30)), 'race-a.txt'),
    upload(quota, adminQuota, textBytes('b'.repeat(30)), 'race-b.txt'),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 413]);
  const used = Number((await quota.db.query<{ used: string }>('SELECT COALESCE(SUM(size_bytes),0)::text AS used FROM files WHERE deleted_at IS NULL')).rows[0].used);
  assert.ok(used <= 100, `quota respected: ${used}`);
  assert.equal(used, 90);

  // Quota 0 = unlimited.
  const unlimited = await createHarness(t, { env: { LOGINOTE_WORKSPACE_QUOTA_BYTES: '0', LOGINOTE_MAX_UPLOAD_BYTES: '10240' } });
  const adminUnlimited = await bootstrapAdminAccount(unlimited);
  const okUnlimited = await upload(unlimited, adminUnlimited, textBytes('u'.repeat(500)), 'u.txt');
  assert.equal(okUnlimited.status, 201, await okUnlimited.clone().text());
});

test('upload rate limit returns 429 rate_limited with Retry-After', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  const admin = await bootstrapAdminAccount(h);
  // Rate limit is consumed before multipart/type validation; rejected type still counts.
  for (let i = 0; i < 30; i += 1) {
    const res = await upload(h, admin, textBytes('x'), 'bad.html');
    assert.equal(res.status, 415, `attempt ${i}`);
  }
  const limited = await upload(h, admin, textBytes('x'), 'ok.txt');
  assert.equal(limited.status, 429);
  const body = await limited.json();
  assert.equal(body.error.code, 'rate_limited');
  assert.ok(body.error.retryAfterSeconds > 0);
  assert.equal(limited.headers.get('retry-after'), String(body.error.retryAfterSeconds));
});

test('resource_state user-state kind: default {}, desktop shape accepted, invalid 422, version conflict 409', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  const admin = await bootstrapAdminAccount(h);
  const get = async () => (await (await fetch(`${h.baseUrl}/api/v1/user-state/resource_state`, { headers: { cookie: admin.cookie } })).json()).value;
  const put = async (value: unknown, expectedVersion: number | null) => fetch(`${h.baseUrl}/api/v1/user-state/resource_state`, {
    method: 'PUT', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ value, expectedVersion }),
  });
  assert.deepEqual(await get(), { kind: 'resource_state', value: {}, version: 0 });
  const shaped = { version: 1, feedback: { k: { key: 'k', noteId: 'n', url: 'https://example.test', rating: 'helpful', updatedAt: '2026-01-01T00:00:00.000Z' } }, health: {}, discoveryPreferences: {} };
  const ok = await put(shaped, null);
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.deepEqual((await ok.json()).value, { version: 1 });
  assert.deepEqual(await get(), { kind: 'resource_state', value: shaped, version: 1 });
  const conflict = await put({}, null);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, 'version_conflict');
  for (const bad of [{ version: 2 }, { version: 1, feedback: 'nope' }, { version: 1, health: [] }, { version: 1, unknownKey: true }, { feedback: {}, extra: 1 }]) {
    const res = await put(bad, 1);
    assert.equal(res.status, 422, JSON.stringify(bad));
    assert.equal((await res.json()).error.code, 'validation_failed');
  }
});

test('parsing worker: TXT/MD/DOCX/PPTX -> structured_document artifact, job progress, job events SSE, artifact reuse on retry', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t, { worker: true });
  const admin = await bootstrapAdminAccount(h);
  const member = await createMember(h, admin);

  const txtText = '第一章 概述\n\n这是中文资料内容。\n\n## 小节\n\n细节 SECRET_PARSE_BODY。';
  const txtRes = await upload(h, admin, textBytes(txtText), 'notes.txt');
  assert.equal(txtRes.status, 201, await txtRes.clone().text());
  const txtCreated = (await txtRes.json()).value;
  const txtDoc = txtCreated.document;
  const txtJobId = txtCreated.job?.id ?? txtDoc.parseJobId;
  const parsedTxt = await waitFor(async () => {
    const doc = await getDoc(h, admin, txtDoc.id);
    // The document status may flip to parsed just before pg-boss marks the job completed; wait for both.
    return doc.status === 'parsed' && doc.parseJobStatus === 'succeeded' ? doc : null;
  });
  assert.equal(parsedTxt.error, null);
  const artifact = (await h.db.query<{ id: string; kind: string; schema_version: number; source_version: string; payload: any; blob_sha256: string | null }>(
    'SELECT id, kind, schema_version, source_version, payload, blob_sha256 FROM generated_artifacts WHERE document_id=$1', [txtDoc.id])).rows[0];
  assert.equal(artifact.kind, 'structured_document');
  assert.equal(artifact.schema_version, 1);
  assert.equal(artifact.source_version.length, 64);
  assert.equal(artifact.blob_sha256, null);
  assert.equal(artifact.payload.schemaVersion, 1);
  assert.equal(artifact.payload.docId, txtDoc.id);
  assert.ok(artifact.payload.normalizedText.includes('细节 SECRET_PARSE_BODY'));
  assert.ok(artifact.payload.blocks.length >= 2);
  assert.ok(artifact.payload.blocks.some((block: any) => block.kind === 'heading'));
  const job = (await getJob(h, admin, txtJobId!)).value;
  assert.equal(job.status, 'succeeded');
  assert.equal(job.progress, 100);
  assert.equal(job.resultRef, `artifact:${artifact.id}`);
  assert.equal(job.kind, 'document.parse');

  // Job events SSE: initial progress + terminal end; owner-only and auth-protected.
  assert.equal((await fetch(`${h.baseUrl}/api/v1/jobs/${txtJobId}/events`)).status, 401);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/jobs/${txtJobId}/events`, { headers: { cookie: member.cookie } })).status, 404);
  const eventsRes = await fetch(`${h.baseUrl}/api/v1/jobs/${txtJobId}/events`, { headers: { cookie: admin.cookie } });
  assert.equal(eventsRes.status, 200);
  assert.match(eventsRes.headers.get('content-type') ?? '', /text\/event-stream/);
  const events = await readSse(eventsRes);
  assert.ok(events.some(event => event.event === 'progress' && event.data.jobId === txtJobId && event.data.status === 'succeeded' && event.data.progress === 100));
  const endEvent = events.find(event => event.event === 'end');
  assert.ok(endEvent, 'terminal end event emitted');
  assert.equal(endEvent!.data.status, 'succeeded');

  // Markdown.
  const mdRes = await upload(h, admin, textBytes('# 标题\n\n段落一\n\n- 列表项'), 'readme.md');
  assert.equal(mdRes.status, 201);
  const mdDoc = (await mdRes.json()).value.document;
  await waitFor(async () => (await getDoc(h, admin, mdDoc.id)).status === 'parsed' && getDoc(h, admin, mdDoc.id));
  const mdArtifact = (await h.db.query<{ payload: any }>("SELECT payload FROM generated_artifacts WHERE document_id=$1 AND kind='structured_document'", [mdDoc.id])).rows[0].payload;
  assert.ok(mdArtifact.normalizedText.includes('段落一'));
  assert.ok(mdArtifact.blocks.some((block: any) => block.kind === 'heading' && block.sectionPath.includes('标题')));

  // DOCX: headings become sectionPath + locator docx paragraphIndex.
  const docxRes = await upload(h, admin, buildDocx([
    { text: '第一章 总论', heading: 1 }, { text: '第一段正文内容' }, { text: '小节标题', heading: 2 }, { text: '第二段正文' },
  ]), 'book.docx');
  assert.equal(docxRes.status, 201, await docxRes.clone().text());
  const docxDoc = (await docxRes.json()).value.document;
  await waitFor(async () => { const d = await getDoc(h, admin, docxDoc.id); return d.status === 'parsed' ? d : null; });
  const docxArtifact = (await h.db.query<{ payload: any }>("SELECT payload FROM generated_artifacts WHERE document_id=$1 AND kind='structured_document'", [docxDoc.id])).rows[0].payload;
  assert.ok(docxArtifact.normalizedText.includes('第一段正文内容'));
  const docxBlock = docxArtifact.blocks.find((block: any) => block.locator?.kind === 'docx'
    && docxArtifact.normalizedText.slice(block.textStart, block.textEnd).includes('第一段正文内容'));
  assert.ok(docxBlock);
  assert.equal(typeof docxBlock.locator.paragraphIndex, 'number');
  assert.ok(docxArtifact.blocks.some((block: any) => block.kind === 'heading' && block.sectionPath.includes('第一章 总论')));

  // PPTX: slides + notes.
  const pptxRes = await upload(h, admin, pptxBytes(), 'slides.pptx');
  assert.equal(pptxRes.status, 201, await pptxRes.clone().text());
  const pptxDoc = (await pptxRes.json()).value.document;
  await waitFor(async () => { const d = await getDoc(h, admin, pptxDoc.id); return d.status === 'parsed' ? d : null; });
  const pptxArtifact = (await h.db.query<{ payload: any }>("SELECT payload FROM generated_artifacts WHERE document_id=$1 AND kind='structured_document'", [pptxDoc.id])).rows[0].payload;
  assert.ok(pptxArtifact.normalizedText.includes('幻灯片标题'));
  assert.ok(pptxArtifact.normalizedText.includes('要点内容'));
  assert.ok(pptxArtifact.normalizedText.includes('演讲备注'));
  assert.ok(pptxArtifact.blocks.some((block: any) => block.locator?.kind === 'pptx' && block.locator.slideIndex === 1));

  // Artifact >256KiB payload is externalized to BlobStore and read back transparently.
  const largeText = '大文本段落内容。'.repeat(20_000);
  const largeRes = await upload(h, admin, textBytes(largeText), 'large.txt');
  assert.equal(largeRes.status, 201);
  const largeDoc = (await largeRes.json()).value.document;
  await waitFor(async () => { const d = await getDoc(h, admin, largeDoc.id); return d.status === 'parsed' ? d : null; }, 15_000);
  const largeArtifact = (await h.db.query<{ id: string; payload: any; blob_sha256: string | null }>(
    "SELECT id, payload, blob_sha256 FROM generated_artifacts WHERE document_id=$1 AND kind='structured_document'", [largeDoc.id])).rows[0];
  assert.equal(largeArtifact.payload, null);
  assert.ok(largeArtifact.blob_sha256 && /^[0-9a-f]{64}$/.test(largeArtifact.blob_sha256));
  assert.equal(await h.storage.exists(largeArtifact.blob_sha256!), true);
  const loaded = await readArtifactPayload(h.db, h.storage, largeArtifact.id) as any;
  assert.ok(loaded.normalizedText.includes('大文本段落内容'));
  assert.equal(loaded.schemaVersion, 1);
  assert.equal((await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM generated_artifacts WHERE document_id=$1 AND kind='structured_document'", [largeDoc.id])).rows[0].n, '1');

  // Retry/restart recovery: existing artifact is reused without re-parsing (even if the blob is gone/corrupt).
  await h.storage.delete(artifact.source_version);
  const retryRes = await fetch(`${h.baseUrl}/api/v1/documents/${txtDoc.id}/parse`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('retry'), 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(retryRes.status, 200, await retryRes.clone().text());
  const retryBody = (await retryRes.json()).value;
  assert.equal(retryBody.document.status, 'queued');
  const retryJobId = retryBody.job?.id ?? retryBody.document.parseJobId;
  await waitFor(async () => { const jobValue = (await getJob(h, admin, retryJobId)).value; return jobValue.status === 'succeeded' ? jobValue : null; });
  const afterRetry = await getDoc(h, admin, txtDoc.id);
  assert.equal(afterRetry.status, 'parsed');
  assert.equal((await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM generated_artifacts WHERE document_id=$1 AND kind='structured_document'", [txtDoc.id])).rows[0].n, '1');
  // Retry endpoint is idempotent and rejects unknown/other-user ids.
  const retryCross = await fetch(`${h.baseUrl}/api/v1/documents/${txtDoc.id}/parse`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: member.cookie, 'x-csrf-token': member.csrf, 'idempotency-key': idemKey('retryx'), 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(retryCross.status, 404);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents/no-such/parse`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('retrym'), 'content-type': 'application/json' }, body: '{}',
  })).status, 404);
});

test('ZIP safety: zip-slip paths, too many entries, size/ratio bombs, encrypted/unsupported entries rejected safely', () => {
  interface EntrySpec { name: string; comp?: number; uncomp?: number; flags?: number; method?: number }
  const central = (entries: EntrySpec[]): Uint8Array => {
    const parts: Buffer[] = [];
    for (const entry of entries) {
      const name = Buffer.from(entry.name, 'utf8');
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(entry.flags ?? 0, 8);
      header.writeUInt16LE(entry.method ?? 8, 10);
      header.writeUInt32LE(entry.comp ?? name.length, 20);
      header.writeUInt32LE(entry.uncomp ?? name.length, 24);
      header.writeUInt16LE(name.length, 28);
      parts.push(header, name);
    }
    const directory = Buffer.concat(parts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(directory.length, 12);
    eocd.writeUInt32LE(0, 16);
    return new Uint8Array(Buffer.concat([directory, eocd]));
  };
  const isParseError = (error: unknown) => error instanceof DocumentParseError && error.code === 'parse_failed';
  for (const name of ['../evil.xml', 'word/../../evil.xml', '/abs.xml', 'a\\b.xml', 'C:/windows.xml', 'a/./b.xml']) {
    assert.throws(() => inspectZip(central([{ name }])), isParseError, name);
  }
  assert.throws(() => inspectZip(central([{ name: 'word/document.xml', flags: 1 }])), isParseError, 'encrypted');
  assert.throws(() => inspectZip(central([{ name: 'word/document.xml', method: 99 }])), isParseError, 'method');
  assert.throws(() => inspectZip(central(Array.from({ length: ZIP_LIMITS.maxEntries + 1 }, (_, index) => ({ name: `f${index}.xml` })))), isParseError, 'entries');
  assert.throws(() => inspectZip(central([{ name: 'word/document.xml', comp: ZIP_LIMITS.maxEntryUncompressedBytes + 1, uncomp: ZIP_LIMITS.maxEntryUncompressedBytes + 1 }])), isParseError, 'entry size');
  assert.throws(() => inspectZip(central(Array.from({ length: 5 }, (_, index) => ({ name: `big${index}.xml`, comp: 45 * 1024 * 1024, uncomp: 45 * 1024 * 1024 })))), isParseError, 'total size');
  assert.throws(() => inspectZip(central([{ name: 'word/document.xml', comp: 1024, uncomp: 10 * 1024 * 1024 }])), isParseError, 'ratio');
  // Real compressed zip bomb (zeros deflate to a tiny payload).
  assert.throws(() => inspectZip(zipSync({ 'word/document.xml': new Uint8Array(1024 * 1024) })), isParseError, 'bomb');
  // Valid docx zip passes.
  const ok = inspectZip(buildDocx([{ text: '正常文档' }]));
  assert.ok(ok.entryCount >= 2);
  assert.ok(ok.names.includes('word/document.xml'));
  // Lying central directory (declared uncompressed size smaller than actual data) must fail safely,
  // never silently truncating via fflate's declared-size stop.
  const realBody = '<w:p><w:r><w:t>' + 'L'.repeat(5000) + '</w:t></w:r></w:p>';
  const lying = docxBytes(realBody);
  // Patch the central-directory uncompressed size for word/document.xml to 10 bytes.
  const view = new DataView(lying.buffer, lying.byteOffset, lying.byteLength);
  for (let offset = 0; offset + 46 <= lying.byteLength; offset += 1) {
    if (view.getUint32(offset, true) !== 0x02014b50) continue;
    const nameLength = view.getUint16(offset + 28, true);
    if (offset + 46 + nameLength > lying.byteLength) continue;
    const name = new TextDecoder().decode(lying.subarray(offset + 46, offset + 46 + nameLength));
    if (name === 'word/document.xml') { view.setUint32(offset + 24, 10, true); break; }
  }
  assert.throws(() => unzipOfficeSafe(lying, name => name === 'word/document.xml'), isParseError, 'declared size mismatch');
});

test('parse worker failures: safe error after pg-boss retry limit, failed job SSE error, no artifact, no path leak', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t, { worker: true });
  const admin = await bootstrapAdminAccount(h);
  const badDocx = zipSync({ '[Content_Types].xml': strToU8('<Types/>') });
  const res = await upload(h, admin, badDocx, 'bad.docx');
  assert.equal(res.status, 201);
  const doc = (await res.json()).value.document;
  const failed = await waitFor(async () => {
    const current = await getDoc(h, admin, doc.id);
    return current.status === 'failed' ? current : null;
  }, 15_000, 100);
  assert.equal(failed.error, '资料解析失败，请稍后重试。');
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM generated_artifacts WHERE document_id=$1', [doc.id])).rows[0].n, '0');
  const job = (await getJob(h, admin, doc.parseJobId)).value;
  assert.equal(job.status, 'failed');
  assert.equal(job.error, '资料解析失败，请稍后重试。');
  assert.equal(String(job.error).includes('/'), false, 'no path in job error');
  // Failed job events SSE: progress + error terminal event.
  const eventsRes = await fetch(`${h.baseUrl}/api/v1/jobs/${doc.parseJobId}/events`, { headers: { cookie: admin.cookie } });
  assert.equal(eventsRes.status, 200);
  const events = await readSse(eventsRes);
  assert.ok(events.some(event => event.event === 'progress' && event.data.jobId === doc.parseJobId));
  const errorEvent = events.find(event => event.event === 'error');
  assert.ok(errorEvent, 'failed job emits error event');
  assert.equal(errorEvent!.data.status, 'failed');
  assert.equal(errorEvent!.data.error, '资料解析失败，请稍后重试。');
  // ZIP-slip docx fails safely as well and writes nothing outside the temp dir.
  const slip = docxBytes('<w:p><w:r><w:t>正文</w:t></w:r></w:p>', { '../evil.txt': strToU8('pwned') });
  const slipRes = await upload(h, admin, slip, 'slip.docx');
  assert.equal(slipRes.status, 201, await slipRes.clone().text());
  const slipDoc = (await slipRes.json()).value.document;
  await waitFor(async () => { const current = await getDoc(h, admin, slipDoc.id); return current.status === 'failed' ? current : null; }, 15_000, 100);
  await assert.rejects(readFile(path.join(path.dirname(h.filesDir), 'evil.txt')));
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM generated_artifacts WHERE document_id=$1', [slipDoc.id])).rows[0].n, '0');
});

test('PDF parse: restricted subprocess timeout/cancel kill; real PyMuPDF extraction when python deps are available', async t => {
  if (!requireDatabase(t)) return;
  const cancelHarness = await createHarness(t, { worker: true, env: { LOGINOTE_PYTHON_BIN: 'python3', LOGINOTE_PARSE_TIMEOUT_MS: '10000', LOGINOTE_PARSE_CONCURRENCY: '1' } });
  const workDir = path.dirname(cancelHarness.filesDir);
  const stub = path.join(workDir, 'stub-sleep.sh');
  await writeFile(stub, '#!/bin/sh\nsleep 10\n');
  await chmod(stub, 0o755);
  const pdfPath = path.join(workDir, 'sample.pdf');
  await writeFile(pdfPath, '%PDF-1.4\n% stub pdf\n');

  // Low-level timeout classification: stub sleeps forever, timeout 250ms → parse_timeout (not generic failure).
  const started = Date.now();
  await assert.rejects(
    extractPdfStructured(pdfPath, { pythonBin: stub, pdfScriptPath: 'unused', timeoutMs: 250 }),
    (error: unknown) => error instanceof DocumentParseError && error.code === 'parse_timeout',
  );
  assert.ok(Date.now() - started < 4_000, 'timeout killed the subprocess promptly');

  // Worker cancellation mid-parse: upload PDF, stub sleeps, cancel job → kills child, doc/job cancelled.
  cancelHarness.config.pythonBin = stub;
  const adminCancel = await bootstrapAdminAccount(cancelHarness);
  const res = await upload(cancelHarness, adminCancel, textBytes('%PDF-1.4\n% fake pdf for stub\n'), 'slow.pdf');
  assert.equal(res.status, 201, await res.clone().text());
  const doc = (await res.json()).value.document;
  await waitFor(async () => { const current = await getDoc(cancelHarness, adminCancel, doc.id); return current.status === 'parsing' ? current : null; }, 8_000, 40);
  const cancelStarted = Date.now();
  const cancelRes = await fetch(`${cancelHarness.baseUrl}/api/v1/jobs/${doc.parseJobId}/cancel`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: adminCancel.cookie, 'x-csrf-token': adminCancel.csrf, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(cancelRes.status, 200, await cancelRes.clone().text());
  assert.equal((await cancelRes.json()).value.status, 'cancel_requested');
  const cancelledDoc = await waitFor(async () => {
    const current = await getDoc(cancelHarness, adminCancel, doc.id);
    return current.status === 'cancelled' ? current : null;
  }, 8_000, 40);
  assert.equal(cancelledDoc.error, null);
  const cancelledJob = await waitFor(async () => {
    const current = (await getJob(cancelHarness, adminCancel, doc.parseJobId)).value;
    return current.status === 'cancelled' ? current : null;
  }, 8_000, 40);
  assert.equal(cancelledJob.status, 'cancelled');
  assert.ok(Date.now() - cancelStarted < 4_000, 'cancel killed the subprocess promptly');
  assert.equal((await cancelHarness.db.query<{ n: string }>('SELECT count(*)::text AS n FROM generated_artifacts WHERE document_id=$1', [doc.id])).rows[0].n, '0');

  // Real PDF extraction via python/pdf_extract.py when the local Python has PyMuPDF + pdfplumber.
  const { spawnSync } = await import('node:child_process');
  const probe = spawnSync('python3', ['-c', 'import fitz, pdfplumber'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    t.diagnostic('local python3 lacks PyMuPDF/pdfplumber; real PDF extraction is verified via container in CI/manual run');
    return;
  }
  t.diagnostic('local python has PyMuPDF/pdfplumber; testing real PDF extraction');
  const pdfScript = path.join(workDir, 'real.pdf');
  const gen = spawnSync('python3', ['-c', [
    'import fitz, sys',
    'doc = fitz.open()',
    "page = doc.new_page()",
    "page.insert_text((72, 72), 'LogiNote PDF extraction test 中文资料', fontname='helv', fontsize=14)",
    'doc.save(sys.argv[1])', 'doc.close()',
  ].join('\n'), pdfScript], { encoding: 'utf8' });
  assert.equal(gen.status, 0, gen.stderr);
  const { PDF_EXTRACT_SCRIPT_PATH } = await import('../src/parsing/paths.js');
  const extracted = await extractPdfStructured(pdfScript, { pythonBin: 'python3', pdfScriptPath: PDF_EXTRACT_SCRIPT_PATH, timeoutMs: 15_000 });
  assert.ok(extracted.blocks.length >= 1);
  assert.ok(extracted.text.includes('LogiNote PDF extraction test'));
  assert.equal(extracted.preprocessing.version, 1);
});


test('upload idempotent replay returns current state: parsed document and live job after completion; 410 gone after delete (no stale 201, no duplicate rows)', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t, { worker: true });
  const admin = await bootstrapAdminAccount(h);
  const bytes = textBytes('幂等重放当前状态测试。\n\n## 章节\n\n第二段。');
  const key = idemKey('replay-state');
  const first = await upload(h, admin, bytes, 'replay.txt', { key, metadata: { title: '重放资料' } });
  assert.equal(first.status, 201);
  const created = (await first.json()).value;
  assert.equal(created.document.status, 'queued');
  // Wait for the background worker to finish parsing.
  const parsed = await waitFor(async () => {
    const doc = await getDoc(h, admin, created.document.id);
    if (doc.status !== 'parsed') return null;
    const jobValue = (await getJob(h, admin, doc.parseJobId)).value;
    return jobValue.status === 'succeeded' ? doc : null;
  });
  assert.equal(parsed.parseJobStatus, 'succeeded');
  // Replay with the same key+payload must report the CURRENT document/job state.
  const replay = await upload(h, admin, bytes, 'replay.txt', { key, metadata: { title: '重放资料' } });
  assert.equal(replay.status, 201, await replay.clone().text());
  const replayed = (await replay.json()).value;
  assert.equal(replayed.document.id, created.document.id);
  assert.equal(replayed.document.status, 'parsed', 'replay reflects current parsed status, not stale queued');
  assert.equal(replayed.document.parseJobStatus, 'succeeded');
  assert.equal(replayed.job.id, parsed.parseJobId);
  assert.equal(replayed.job.status, 'succeeded');
  assert.equal(replayed.job.progress, 100);
  // Replay after a PATCH reflects current title/category/bindings.
  await fetch(`${h.baseUrl}/api/v1/documents/${created.document.id}`, {
    method: 'PATCH', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ title: '重放资料（改）', category: '重放分类', projectNoteIds: [] }),
  });
  const replayAfterPatch = await upload(h, admin, bytes, 'replay.txt', { key, metadata: { title: '重放资料' } });
  const patched = (await replayAfterPatch.json()).value;
  assert.equal(replayed.document.id, patched.document.id);
  assert.equal(patched.document.title, '重放资料（改）');
  assert.equal(patched.document.category, '重放分类');
  // Replay after the document is deleted → 410 gone (no stale 201, no rows recreated).
  const del = await fetch(`${h.baseUrl}/api/v1/documents/${created.document.id}`, { method: 'DELETE', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf } });
  assert.equal(del.status, 200);
  const rowsBefore = Number((await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM files WHERE deleted_at IS NULL")).rows[0].n);
  const replayAfterDelete = await upload(h, admin, bytes, 'replay.txt', { key, metadata: { title: '重放资料' } });
  assert.equal(replayAfterDelete.status, 410, await replayAfterDelete.clone().text());
  assert.equal((await replayAfterDelete.json()).error.code, 'gone');
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM documents')).rows[0].n, '1', 'replay never creates a new document');
  assert.equal(Number((await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM files WHERE deleted_at IS NULL")).rows[0].n), rowsBefore);
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM pgboss.job WHERE name=$1', [DOCUMENT_PARSE_KIND])).rows[0].n, '1', 'replay never creates a new job');
});

test('content download verifies SHA-256 while streaming: corrupt blob aborts the transfer, logs a safe code, other documents unaffected', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  const admin = await bootstrapAdminAccount(h);
  const bytes = textBytes('完整性校验资料正文。');
  const res = await upload(h, admin, bytes, 'integrity.txt');
  assert.equal(res.status, 201);
  const doc = (await res.json()).value.document;
  const file = (await h.db.query<{ sha256: string }>('SELECT sha256 FROM files')).rows[0];
  // Normal download still works and matches bytes.
  const ok = await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}/content`, { headers: { cookie: admin.cookie } });
  assert.equal(ok.status, 200);
  assert.deepEqual(new Uint8Array(await ok.arrayBuffer()), bytes);
  // Streaming behavior: chunks are forwarded before the full file is read (no whole-file buffering).
  // A large-ish (12 MiB) file must download intact via the verified streaming path.
  const bigBytes = new Uint8Array(12 * 1024 * 1024);
  // Printable ASCII only (0x20–0x7e): the upload magic check requires a text-like .txt body.
  for (let index = 0; index < bigBytes.length; index += 1) bigBytes[index] = 0x20 + ((index * 31 + 7) % 0x5f);
  const bigUpload = await upload(h, admin, bigBytes, 'large-stream.txt');
  assert.equal(bigUpload.status, 201, await bigUpload.clone().text());
  const bigDoc = (await bigUpload.json()).value.document;
  const bigContent = await fetch(`${h.baseUrl}/api/v1/documents/${bigDoc.id}/content`, { headers: { cookie: admin.cookie } });
  assert.equal(bigContent.status, 200);
  const bigBody = new Uint8Array(await bigContent.arrayBuffer());
  assert.equal(bigBody.length, bigBytes.length, 'large verified stream delivers full content');
  let matches = true;
  for (let index = 0; index < bigBody.length; index += 1) if (bigBody[index] !== bigBytes[index]) { matches = false; break; }
  assert.ok(matches, 'large verified stream bytes match');
  // Corrupt the on-disk blob (same size, different bytes) → download must not deliver corrupt content.
  const blobPath = (await h.storage.stat(file.sha256))!.path;
  await writeFile(blobPath, textBytes('CORRUPTED-BODY-DIFFERENT-CONTENT'));
  let corruptStatus = 0;
  let corruptBody = Buffer.alloc(0);
  try {
    const corrupt = await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}/content`, { headers: { cookie: admin.cookie } });
    corruptStatus = corrupt.status;
    corruptBody = Buffer.from(await corrupt.arrayBuffer());
  } catch {
    // The aborted transfer rejects the fetch in undici; that is the expected corruption signal.
    corruptStatus = -1;
  }
  assert.notEqual(corruptBody.toString('utf8'), 'CORRUPTED-BODY-DIFFERENT-CONTENT', 'corrupt bytes must not be delivered fully');
  assert.equal(corruptBody.includes('CORRUPTED-BODY-DIFFERENT-CONTENT'), false);
  assert.ok(corruptStatus === -1 || corruptStatus === 200, `corrupt download must be aborted (status ${corruptStatus})`);
  const logText = JSON.stringify(h.logs);
  assert.match(logText, /document_content_integrity_failed|storage_integrity_failed/);
  for (const needle of [h.filesDir, file.sha256, blobPath]) assert.equal(logText.includes(needle), false, `logs leaked ${needle}`);
  // Production sanitizer must not strip the safe event/code (regression: request-log sanitization dropped them).
  const { sanitizeEventLog } = await import('../src/log.js');
  assert.deepEqual(sanitizeEventLog({ event: 'document_content_integrity_failed', code: 'storage_integrity_failed', requestId: 'req-12345678', path: '/data/files/x', sha256: file.sha256 }), {
    event: 'document_content_integrity_failed', code: 'storage_integrity_failed', requestId: 'req-12345678',
  });
  // Another document (same or different blob) is unaffected; restore and confirm normal service.
  await writeFile(blobPath, bytes);
  const restored = await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}/content`, { headers: { cookie: admin.cookie } });
  assert.equal(restored.status, 200);
  assert.deepEqual(new Uint8Array(await restored.arrayBuffer()), bytes);
});

test('PDF script path resolution: dev/repo and container layouts, env override; config exposes memory limit', async t => {
  const { existsSync } = await import('node:fs');
  const { resolvePdfExtractScript } = await import('../src/parsing/paths.js');
  const repoScript = path.resolve(process.cwd(), '../../python/pdf_extract.py');
  // Dev layout (tsx, repository checkout): resolves to the repo python/ script.
  const devPath = resolvePdfExtractScript({});
  assert.equal(existsSync(devPath), true, `dev script missing: ${devPath}`);
  assert.match(devPath, /python\/pdf_extract\.py$/);
  // Container layout (dist/src/parsing inside the worker image) resolves /app/python.
  const containerPath = resolvePdfExtractScript({}, 'file:///app/dist/src/parsing/paths.js');
  assert.equal(containerPath, '/app/python/pdf_extract.py');
  // Dist layout in the repository checkout (apps/web-api/dist/src/parsing) resolves the repo python script.
  const repoDistFrom = new URL('../../../apps/web-api/dist/src/parsing/paths.js', import.meta.url).href;
  const repoDistPath = resolvePdfExtractScript({}, repoDistFrom);
  assert.equal(existsSync(repoDistPath), true, `dist-layout script missing: ${repoDistPath}`);
  assert.ok(repoDistPath.endsWith('/python/pdf_extract.py'), repoDistPath);
  // Env override wins.
  assert.equal(resolvePdfExtractScript({ LOGINOTE_PYTHON_SCRIPT: './custom/pdf_extract.py' }), path.resolve('./custom/pdf_extract.py'));
  // Config exposes the resolved script path and PDF memory limit.
  const config = readConfig(validEnv({ LOGINOTE_PDF_MEMORY_LIMIT_MB: '256', LOGINOTE_PYTHON_SCRIPT: repoScript }));
  assert.equal(config.pdfExtractScriptPath, repoScript);
  assert.equal(config.pdfMemoryLimitMb, 256);
  assert.equal(readConfig(validEnv({})).pdfMemoryLimitMb, 512);
  assert.ok(readConfig(validEnv({})).pdfExtractScriptPath.endsWith('python/pdf_extract.py'));
});

test('job lifecycle helpers: cancel queued parse job syncs document cancelled; job progress is monotonic; retry creates a new job', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  const admin = await bootstrapAdminAccount(h);
  const res = await upload(h, admin, textBytes('排队取消测试'), 'queued.txt');
  assert.equal(res.status, 201, await res.clone().text());
  const doc = (await res.json()).value.document;
  assert.equal(doc.status, 'queued');
  const cancel = await fetch(`${h.baseUrl}/api/v1/jobs/${doc.parseJobId}/cancel`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(cancel.status, 200);
  assert.equal((await cancel.json()).value.status, 'cancelled');
  const afterCancel = await getDoc(h, admin, doc.id);
  assert.equal(afterCancel.status, 'cancelled');
  assert.equal(afterCancel.parseJobStatus, 'cancelled');
  // Retry via POST /documents/:id/parse creates a fresh queued job (idempotent replay returns same job).
  const retryKey = idemKey('parse-retry');
  const retry = await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}/parse`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': retryKey, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(retry.status, 200, await retry.clone().text());
  const retryValue = (await retry.json()).value;
  assert.notEqual(retryValue.job.id, doc.parseJobId);
  assert.equal(retryValue.document.status, 'queued');
  assert.equal(retryValue.document.parseJobId, retryValue.job.id);
  const retryReplay = await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}/parse`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': retryKey, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(retryReplay.status, 200);
  assert.equal((await retryReplay.json()).value.job.id, retryValue.job.id);
  // Active parse job blocks another retry with a different key (409 document_parse_active).
  const blocked = await fetch(`${h.baseUrl}/api/v1/documents/${doc.id}/parse`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('parse-dup'), 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(blocked.status, 409, await blocked.clone().text());
  assert.equal((await blocked.json()).error.code, 'document_parse_active');
  // Progress is monotonic non-decreasing across out-of-order/lower updates.
  const longRunning = await h.jobs.createJob({ userId: (await h.db.query<{ id: string }>('SELECT id FROM users WHERE email=$1', [ADMIN_EMAIL])).rows[0].id, workspaceId: (await h.db.query<{ workspace_id: string }>('SELECT workspace_id FROM documents WHERE id=$1', [doc.id])).rows[0].workspace_id, kind: DOCUMENT_PARSE_KIND, payload: { documentId: doc.id, fileId: 'x' } });
  const progressValues: number[] = [];
  for (const value of [10, 40, 25, 80, 100, 20]) {
    await h.jobs.updateProgress(longRunning.id, { progress: value });
    progressValues.push((await h.jobs.rawJobState(longRunning.id))!.data.progress as number);
  }
  assert.deepEqual(progressValues, [10, 40, 40, 80, 100, 100]);
});

test('chunking mirror parity: packages/core retrieval chunking matches web-api shared copy (desktop semantics unchanged)', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const file of ['chunking.ts', 'sentenceBoundaries.ts', 'snippet.ts', 'model.ts', 'types.ts']) {
    assert.equal(
      (await readFile(new URL(`../src/shared/retrieval/${file}`, import.meta.url), 'utf8')).trim(),
      (await readFile(new URL(`../../../packages/core/src/retrieval/${file}`, import.meta.url), 'utf8')).trim(),
      `${file} out of sync`,
    );
  }
});

test('parallel worker consumers (parse+retrieval) complete orderly and slots free (regression for concurrent consumer registration)', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t, { worker: true });
  const admin = await bootstrapAdminAccount(h);
  // Three concurrent uploads exercise multi-consumer parse registration plus event polling.
  const body = '并发解析与索引资料。\n\n第二段：并发任务完成顺序。';
  const created = await Promise.all([
    upload(h, admin, textBytes(`${body} A`), 'par-a.txt'),
    upload(h, admin, textBytes(`${body} B`), 'par-b.txt'),
    upload(h, admin, textBytes(`${body} C`), 'par-c.txt'),
  ]);
  const docs = await Promise.all(created.map(async res => {
    assert.equal(res.status, 201);
    return (await res.json()).value as { document: { id: string }; job: { id: string } };
  }));
  await Promise.all(docs.map(async created => {
    await waitFor(async () => {
      const doc = await getDoc(h, admin, created.document.id);
      return doc.status === 'parsed' && doc.parseJobStatus === 'succeeded' ? doc : null;
    }, 20_000, 100);
  }));
  for (const created of docs) {
    const doc = await getDoc(h, admin, created.document.id);
    assert.equal(doc.status, 'parsed');
    assert.equal(doc.parseJobStatus, 'succeeded');
  }
  // Worker concurrency slot bookkeeping: all streams finished (no leaked active streams).
  const active = await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM pgboss.job WHERE state='active'");
  assert.equal(active.rows[0].n, '0');
});
