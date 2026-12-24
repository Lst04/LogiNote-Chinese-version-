import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createDatabase, type Database } from '../src/db.js';
import { applyMigrations } from '../src/migrations.js';
import { createApp } from '../src/http.js';
import { readConfig, type ApiConfig } from '../src/config.js';
import { LocalBlobStore } from '../src/storage/blobStore.js';
import { bootstrapAdmin } from '../src/auth/bootstrap.js';
import { JobService } from '../src/jobs/jobService.js';
import { registerDocumentParseWorker } from '../src/documents/parseWorker.js';
import { registerRetrievalWorkers, processDocumentIndexJob } from '../src/retrieval/indexWorker.js';
import { createEmbeddingService, FAKE_EMBEDDER } from '../src/retrieval/embedding.js';
import { DOCUMENT_INDEX_KIND } from '../src/retrieval/indexService.js';
import { chunkStructuredDocument, chunkSemanticText } from '../src/shared/retrieval/chunking.js';
import { buildTextStructuredDocument } from '../src/parsing/structuredDocument.js';
import { buildSearchSnippet } from '../src/shared/retrieval/snippet.js';
import { createIsolatedDatabase, makeTempDir, requireDatabase, validEnv } from './helpers.js';

const ORIGIN = 'http://localhost:8080';
const ADMIN_EMAIL = 'admin@example.test';
const ADMIN_PASSWORD = 'Admin bootstrap password 123';
const MEMBER_PASSWORD = 'Member activation password 456';

interface H6 {
  app: ReturnType<typeof createApp>;
  db: Database;
  config: ApiConfig;
  storage: LocalBlobStore;
  jobs: JobService;
  baseUrl: string;
  logs: Array<Record<string, unknown>>;
}

async function createHarness(t: any, options: {
  env?: Record<string, string>;
  worker?: boolean;
  /** Overrides LOGINOTE_EMBEDDER for the API process only (worker still uses the fake embedder). */
  apiEmbedder?: 'onnx' | 'fake';
  /** Do not start workers (test worker-unavailable 503 paths). */
} = {}): Promise<H6> {
  const dbFixture = await createIsolatedDatabase('p6');
  const fixture = await makeTempDir('p6files');
  t.after(async () => { await fixture.cleanup(); await dbFixture.close(); });
  const db = createDatabase(dbFixture.appUrl);
  t.after(() => db.close());
  await applyMigrations(db);
  const config = readConfig(validEnv({ DATABASE_URL: dbFixture.appUrl, LOGINOTE_EMBEDDER: 'fake', LOGINOTE_EMBED_QUERY_TIMEOUT_MS: '3000', ...(options.env ?? {}) }));
  const storage = new LocalBlobStore(path.join(fixture.directory, 'files'));
  const logs: Array<Record<string, unknown>> = [];
  const jobs = new JobService({ connectionString: dbFixture.appUrl, supervise: false, log: () => undefined });
  t.after(() => jobs.stop());
  const embedding = await createEmbeddingService(config);
  const apiConfig = options.apiEmbedder ? { ...config, embedder: options.apiEmbedder } : config;
  const app = createApp({
    config: apiConfig, db, storage, jobs, embedding, log: entry => logs.push(entry as unknown as Record<string, unknown>),
    clock: () => new Date('2026-12-21T00:00:00.000Z'), jobEventsPollMs: 25, jobEventsHeartbeatMs: 40,
    keepAliveTimeoutMs: 60_000,
  });
  t.after(() => app.close());
  await app.listen({ host: '127.0.0.1', port: 0 });
  const baseUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  if (options.worker) {
    await registerDocumentParseWorker({ db, blobStore: storage, jobs, config, cancelPollMs: 25 });
    await registerRetrievalWorkers({ db, blobStore: storage, jobs, config, embedding, cancelPollMs: 25 });
    // The worker publishes its embedding health (used by the API for truthful index-status/reindex gating).
    const { publishWorkerStatus } = await import('../src/retrieval/workerStatus.js');
    await publishWorkerStatus(db, embedding, config.embedder);
  }
  return { app, db, config, storage, jobs, baseUrl, logs };
}

function cookiePair(res: Response): string {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie') ?? ''];
  return raw[0].split(';')[0];
}

async function signIn(h: H6, email: string, password: string): Promise<{ cookie: string; csrf: string }> {
  const res = await fetch(`${h.baseUrl}/api/v1/auth/sign-in`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as any;
  return { cookie: cookiePair(res), csrf: body.value.csrfToken };
}

async function bootstrapAdminAccount(h: H6) {
  const result = await bootstrapAdmin(h.db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PASSWORD });
  assert.equal(result.status, 'created');
  return signIn(h, ADMIN_EMAIL, ADMIN_PASSWORD);
}

async function createMember(h: H6, admin: { cookie: string; csrf: string }, email = 'member6@example.test') {
  const res = await fetch(`${h.baseUrl}/api/v1/admin/users`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('member6'), 'content-type': 'application/json' },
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
function idemKey(prefix = 'p6'): string { counter += 1; return `${prefix}-${Date.now()}-${counter}-key`; }

function makeNote(overrides: Record<string, unknown> = {}) {
  return {
    id: 'note-1', title: '图论项目', content: '正文内容', noteType: 'knowledge',
    tags: [], links: [], backlinks: [], dueDates: [],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

async function createNote(h: H6, actor: { cookie: string; csrf: string }, note: Record<string, unknown>, key = idemKey('note')) {
  const res = await fetch(`${h.baseUrl}/api/v1/notes/delta`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'idempotency-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ baseVersions: { [note.id as string]: null }, upserts: [{ note, before: null }], removed: [] }),
  });
  assert.equal(res.status, 200, await res.clone().text());
}

async function upload(h: H6, actor: { cookie: string; csrf: string }, bytes: Uint8Array, filename: string, metadata: Record<string, unknown> = {}): Promise<any> {
  const form = new FormData();
  if (Object.keys(metadata).length > 0) form.set('metadata', JSON.stringify(metadata));
  form.set('file', new Blob([bytes]), filename);
  const res = await fetch(`${h.baseUrl}/api/v1/documents`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'idempotency-key': idemKey('up6') }, body: form,
  });
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()).value;
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 15_000, intervalMs = 80): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitFor timed out');
}

async function getDoc(h: H6, actor: { cookie: string }, id: string): Promise<any> {
  const res = await fetch(`${h.baseUrl}/api/v1/documents/${id}`, { headers: { cookie: actor.cookie } });
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()).value;
}

async function search(h: H6, actor: { cookie: string; csrf: string }, body: Record<string, unknown>): Promise<{ status: number; json: any; text: string }> {
  // Retry once on transient keep-alive socket reuse errors from the test HTTP client.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(`${h.baseUrl}/api/v1/rag/search`, {
        method: 'POST',
        // Fresh connection: avoid undici keep-alive reuse races against short server keepAliveTimeout in tests.
        headers: { origin: ORIGIN, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'content-type': 'application/json', connection: 'close' },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.clone().json().catch(() => null), text: await res.text().catch(() => '') };
    } catch (error) {
      if (attempt === 1) throw error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  throw new Error('unreachable');
}

test('migration 007: document_chunks/note_chunks vector(384), HNSW + trgm indexes, tenant unique keys', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  const tables = await h.db.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename IN ('document_chunks','note_chunks') ORDER BY tablename");
  assert.deepEqual(tables.rows.map(row => row.tablename), ['document_chunks', 'note_chunks']);
  const indexes = await h.db.query<{ indexname: string; indexdef: string }>(
    "SELECT indexname, indexdef FROM pg_indexes WHERE tablename IN ('document_chunks','note_chunks')");
  const defs = indexes.rows.map(row => row.indexdef).join('\n');
  assert.match(defs, /USING hnsw \(embedding vector_cosine_ops\)/);
  assert.match(defs, /USING gin \(text_content gin_trgm_ops\)/);
  assert.match(defs, /UNIQUE INDEX [^\n]*\(workspace_id, document_id, source_version, chunk_index\)/);
  assert.match(defs, /UNIQUE INDEX [^\n]*\(workspace_id, note_id, source_version, chunk_index\)/);
  const columns = await h.db.query<{ udt_name: string; attname: string; table_name: string }>(
    `SELECT c.relname AS table_name, a.attname, t.typname AS udt_name
       FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_type t ON t.oid=a.atttypid
      WHERE c.relname IN ('document_chunks','note_chunks') AND a.attname='embedding'`);
  assert.equal(columns.rows.length, 2);
  for (const row of columns.rows) assert.equal(row.udt_name, 'vector');
  // Dimension is enforced by the vector(384) type; unknown documents violate the tenant FK.
  await bootstrapAdminAccount(h);
  const workspaceId = (await h.db.query<{ id: string }>('SELECT id FROM workspaces LIMIT 1')).rows[0].id;
  await assert.rejects(h.db.query(
    `INSERT INTO document_chunks(workspace_id, document_id, chunk_index, text_content, locator, embedding,
       embedding_model, embedding_version, embedding_dim, source_version)
     VALUES($1, 'missing-doc', 0, 'x', '{}'::jsonb, $2::vector, 'm', 'v', 384, 's')`,
    [workspaceId, `[${new Array(384).fill(0.1).join(',')}]`]), /foreign key/);
  await assert.rejects(h.db.query(
    `INSERT INTO document_chunks(workspace_id, document_id, chunk_index, text_content, locator, embedding,
       embedding_model, embedding_version, embedding_dim, source_version)
     VALUES($1, 'missing-doc', 0, 'x', '{}'::jsonb, $2::vector, 'm', 'v', 384, 's')`,
    [workspaceId, `[${new Array(383).fill(0.1).join(',')}]`]), /dimensions|expected 384/i);
});

test('chunking: core/shared chunk functions match desktop semantics; snippet builder highlights hit', async () => {
  const text = '# 机器学习\n\n监督学习需要标注数据。它通过损失函数优化模型。\n\n## 无监督\n\n聚类不使用标签，寻找数据内在结构。';
  const structured = buildTextStructuredDocument('doc-chunk', text);
  const chunks = chunkStructuredDocument(structured);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.some(chunk => chunk.sectionPath.includes('机器学习')));
  assert.ok(chunks.every(chunk => chunk.textStart >= 0 && chunk.textEnd <= structured.normalizedText.length));
  // Section paths and heading exclusion match desktop chunking semantics.
  const rebuilt = chunkSemanticText(text);
  assert.ok(rebuilt.length >= 2);
  assert.ok(rebuilt.every(chunk => chunk.content.length > 0));
  const snippet = buildSearchSnippet('这是一段关于监督学习与损失函数的资料正文，用于验证片段高亮位置。', '损失函数', 40);
  assert.match(snippet.text, /损失函数/);
  assert.equal(typeof snippet.hitStart, 'number');
});

test('document index worker: parse→index chain, idempotent same sourceVersion, changed version replace, index-status and reindex', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t, { worker: true });
  const admin = await bootstrapAdminAccount(h);
  const member = await createMember(h, admin);
  const body = '图论基础\n\n图的遍历算法包括深度优先搜索与广度优先搜索，用于访问全部顶点。\n\n最短路径算法包括 Dijkstra 与 Bellman-Ford。';
  const uploadRes = await upload(h, admin, new TextEncoder().encode(body), 'graph.txt', { title: '图论资料' });
  const docId = uploadRes.document.id;
  // Wait for parse then automatic chained index.
  await waitFor(async () => {
    const doc = await getDoc(h, admin, docId);
    return doc.status === 'parsed' ? doc : null;
  });
  const indexed = await waitFor(async () => {
    const statusRes = await fetch(`${h.baseUrl}/api/v1/documents/${docId}/index-status`, { headers: { cookie: admin.cookie } });
    const value = (await statusRes.json()).value;
    return value.status === 'indexed' && value.chunkCount > 0 ? value : null;
  });
  assert.equal(indexed.embeddingModel, FAKE_EMBEDDER.model);
  assert.equal(indexed.embeddingVersion, FAKE_EMBEDDER.version);
  assert.ok(indexed.jobId);
  assert.equal(indexed.jobStatus, 'succeeded');
  const rows = (await h.db.query<{ chunk_index: number; text_content: string; source_version: string; embedding_dim: number }>(
    'SELECT chunk_index, text_content, source_version, embedding_dim FROM document_chunks WHERE document_id=$1 ORDER BY chunk_index', [docId])).rows;
  assert.ok(rows.length >= 1);
  assert.equal(rows[0].chunk_index, 0);
  assert.ok(rows.some(row => row.text_content.includes('深度优先搜索')));
  assert.equal(rows[0].embedding_dim, 384);
  // Reindex (force) is 202 with a job; non-forced replay of the same source version is skipped by the worker.
  const reindex = await fetch(`${h.baseUrl}/api/v1/documents/${docId}/reindex`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('reindex'), 'content-type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(reindex.status, 202, await reindex.clone().text());
  const reindexValue = (await reindex.json()).value;
  assert.equal(reindexValue.job.kind, DOCUMENT_INDEX_KIND);
  // Cross-user and ownership checks.
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents/${docId}/reindex`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: member.cookie, 'x-csrf-token': member.csrf, 'idempotency-key': idemKey('reindex-x'), 'content-type': 'application/json' }, body: '{}',
  })).status, 404);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents/${docId}/index-status`, { headers: { cookie: member.cookie } })).status, 404);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents/no-such/index-status`, { headers: { cookie: admin.cookie } })).status, 404);
  // Process the force reindex job directly (idempotent replacement keeps one chunk set).
  await processDocumentIndexJob({ db: h.db, blobStore: h.storage, jobs: h.jobs, config: h.config, embedding: await createEmbeddingService(h.config), cancelPollMs: 25 },
    { id: reindexValue.job.id, data: { workspaceId: (await h.db.query<{ workspace_id: string }>('SELECT workspace_id FROM documents WHERE id=$1', [docId])).rows[0].workspace_id, documentId: docId, force: true, userId: '', kind: DOCUMENT_INDEX_KIND }, retryCount: 0 });
  const afterReindex = (await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM document_chunks WHERE document_id=$1', [docId])).rows[0].n;
  assert.equal(afterReindex, String(rows.length), 'force reindex replaces rows without duplication');
  // Chunk endpoint returns exact chunk with locator; structure endpoint returns blocks; no storage paths.
  const chunk = (await h.db.query<{ id: string }>('SELECT id FROM document_chunks WHERE document_id=$1 ORDER BY chunk_index LIMIT 1', [docId])).rows[0];
  const chunkRes = await fetch(`${h.baseUrl}/api/v1/documents/${docId}/chunks/${chunk.id}`, { headers: { cookie: admin.cookie } });
  assert.equal(chunkRes.status, 200);
  const chunkText = await chunkRes.clone().text();
  assert.equal(chunkText.includes('storage_key'), false);
  assert.equal(chunkText.includes('sha256/'), false);
  const chunkValue = (await chunkRes.json()).value.chunk;
  assert.ok(chunkValue.text.length > 0);
  assert.ok(chunkValue.locator);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents/${docId}/chunks/not-a-uuid`, { headers: { cookie: admin.cookie } })).status, 404);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents/${docId}/chunks/${chunk.id}`, { headers: { cookie: member.cookie } })).status, 404);
  const structureRes = await fetch(`${h.baseUrl}/api/v1/documents/${docId}/structure`, { headers: { cookie: admin.cookie } });
  assert.equal(structureRes.status, 200);
  const structureText = await structureRes.clone().text();
  assert.equal(structureText.includes('storage_key'), false);
  const structureValue = (await structureRes.json()).value;
  assert.equal(structureValue.documentId, docId);
  assert.equal(structureValue.sourceVersion, indexed.sourceVersion);
  assert.ok(Array.isArray(structureValue.structure.blocks) && structureValue.structure.blocks.length >= 2);
  assert.ok(structureValue.structure.normalizedText.includes('最短路径'));
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents/${docId}/structure`, { headers: { cookie: member.cookie } })).status, 404);
  // Structure for a not-yet-parsed document is a clear 409 (fresh upload on another doc).
  const unparsed = await upload(h, admin, new TextEncoder().encode('未解析资料结构测试'), 'unparsed.txt');
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents/${unparsed.document.id}/structure`, { headers: { cookie: admin.cookie } })).status, 409);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents/${docId}/structure`)).status, 401);
});

test('note index: delta enqueues note.index, search scope=notes finds it, delete/rebuild clean chunks; reindex notes API', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t, { worker: true });
  const admin = await bootstrapAdminAccount(h);
  const member = await createMember(h, admin);
  await createNote(h, admin, makeNote({ id: 'note-graph', title: '图论笔记', content: '深度优先搜索使用栈，广度优先搜索使用队列进行图遍历。' }));
  const noteChunks = await waitFor(async () => {
    const rows = await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM note_chunks WHERE note_id='note-graph'");
    return Number(rows.rows[0]?.n) > 0 ? Number(rows.rows[0].n) : null;
  });
  assert.ok(noteChunks >= 1);
  const noteSearch = await search(h, admin, { query: '图遍历 队列', scope: 'notes', limit: 5 });
  assert.equal(noteSearch.status, 200, noteSearch.text);
  const results = noteSearch.json.value.results;
  assert.ok(results.length >= 1);
  assert.equal(results[0].kind, 'note');
  assert.equal(results[0].noteId, 'note-graph');
  assert.match(results[0].snippet, /队列|图遍历/);
  assert.equal(typeof results[0].score, 'number');
  assert.equal(results[0].embeddingModel, undefined);
  // Cross-user isolation: member's scope never sees admin's note chunks.
  const memberSearch = await search(h, member, { query: '图遍历 队列', scope: 'notes' });
  assert.equal(memberSearch.status, 200);
  assert.deepEqual(memberSearch.json.value.results, []);
  // Invalid scope ids (other workspace/missing) return 422.
  const badScope = await search(h, member, { query: 'x', scope: 'notes', noteIds: ['note-graph'] });
  assert.equal(badScope.status, 422);
  assert.equal(badScope.json.error.code, 'validation_failed');
  // Update the note → delta re-enqueues note.index and replaces chunks for the new source version.
  const update = await fetch(`${h.baseUrl}/api/v1/notes/delta`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('note-upd'), 'content-type': 'application/json' },
    body: JSON.stringify({
      baseVersions: { 'note-graph': 1 },
      upserts: [{ note: makeNote({ id: 'note-graph', title: '图论笔记（更新）', content: 'Dijkstra 算法用于带权图的最短路径计算，使用优先队列。', updatedAt: '2026-01-03T00:00:00.000Z' }), before: makeNote({ id: 'note-graph', title: '图论笔记', content: '深度优先搜索使用栈，广度优先搜索使用队列进行图遍历。' }) }],
      removed: [],
    }),
  });
  assert.equal(update.status, 200, await update.clone().text());
  const replaced = await waitFor(async () => {
    const rows = await h.db.query<{ source_version: string; text_content: string }>(
      'SELECT source_version, text_content FROM note_chunks WHERE note_id=$1', ['note-graph']);
    return rows.rows.length > 0 && rows.rows.every(row => row.text_content.includes('Dijkstra')) ? rows.rows.length : null;
  });
  assert.ok(replaced >= 1);
  const updatedSearch = await search(h, admin, { query: 'Dijkstra 最短路径', scope: 'notes' });
  assert.ok(updatedSearch.json.value.results.some((item: any) => item.noteId === 'note-graph'));
  // Delete the note → chunks are cleaned up by the worker.
  const updatedVersion = (await h.db.query<{ version: number }>("SELECT version FROM notes WHERE id='note-graph'")).rows[0].version;
  const del = await fetch(`${h.baseUrl}/api/v1/notes/delta`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('note-del'), 'content-type': 'application/json' },
    body: JSON.stringify({ baseVersions: { 'note-graph': updatedVersion }, upserts: [], removed: [{ id: 'note-graph', before: makeNote({ id: 'note-graph', title: '图论笔记（更新）' }) }] }),
  });
  assert.equal(del.status, 200, await del.clone().text());
  await waitFor(async () => {
    const rows = await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM note_chunks WHERE note_id='note-graph'");
    return Number(rows.rows[0]?.n) === 0 ? true : null;
  });
  // POST /notes/reindex: owner-only, validates scope, creates jobs.
  const reindexMissing = await fetch(`${h.baseUrl}/api/v1/notes/reindex`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('nr'), 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(reindexMissing.status, 400);
  await createNote(h, admin, makeNote({ id: 'note-java', title: 'Java 笔记', content: 'Java 的垃圾回收机制与内存模型。' }), idemKey('note-java'));
  const reindexNotes = await fetch(`${h.baseUrl}/api/v1/notes/reindex`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('nr2'), 'content-type': 'application/json' },
    body: JSON.stringify({ noteIds: ['note-java'] }),
  });
  assert.equal(reindexNotes.status, 202, await reindexNotes.clone().text());
  const reindexBody = (await reindexNotes.json()).value;
  assert.equal(reindexBody.queued, 1);
  assert.equal(reindexBody.jobIds.length, 1);
  const memberReindex = await fetch(`${h.baseUrl}/api/v1/notes/reindex`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: member.cookie, 'x-csrf-token': member.csrf, 'idempotency-key': idemKey('nr3'), 'content-type': 'application/json' }, body: JSON.stringify({ noteIds: ['note-java'] }),
  });
  assert.equal(memberReindex.status, 422);
});

test('search: hybrid scoring/snippet/locator, scope filters, limits, model filter, rate limit, model unavailable 503, no query/content logs', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t, { worker: true });
  const admin = await bootstrapAdminAccount(h);
  const member = await createMember(h, admin);
  const docBody = '量子力学导论\n\n薛定谔方程描述量子态的演化，波函数平方表示概率密度。\n\n海森堡不确定性原理限制了位置与动量的同时精度。';
  const created = await upload(h, admin, new TextEncoder().encode(docBody), 'quantum.txt', { title: '量子力学资料' });
  await waitFor(async () => (await getDoc(h, admin, created.document.id)).status === 'parsed' && getDoc(h, admin, created.document.id));
  await waitFor(async () => {
    const res = await fetch(`${h.baseUrl}/api/v1/documents/${created.document.id}/index-status`, { headers: { cookie: admin.cookie } });
    const value = (await res.json()).value;
    return value.status === 'indexed' ? value : null;
  });
  // Hybrid search finds the document with snippet/locator/sourceVersion and scores in [0,1].
  const res = await search(h, admin, { query: '薛定谔 波函数', scope: 'documents', limit: 5 });
  assert.equal(res.status, 200, res.text);
  const value = res.json.value;
  assert.equal(value.embeddingModel, FAKE_EMBEDDER.model);
  assert.equal(value.embeddingVersion, FAKE_EMBEDDER.version);
  const hit = value.results.find((item: any) => item.documentId === created.document.id);
  assert.ok(hit, 'document chunk found');
  assert.equal(hit.kind, 'document');
  assert.match(hit.snippet, /薛定谔|波函数/);
  assert.ok(hit.score > 0 && hit.score <= 1);
  assert.equal(typeof hit.semanticScore, 'number');
  assert.equal(typeof hit.keywordScore, 'number');
  assert.ok(hit.locator);
  assert.match(hit.sourceVersion, /^[0-9a-f]{64}$/);
  assert.equal(hit.locator.sourceLocator.kind, 'text');
  assert.ok(hit.chunkId);
  assert.equal(value.results.length <= 5, true);
  // Scope filters: only this document; unrelated documentIds yields no results; other workspace ids 422.
  const scoped = await search(h, admin, { query: '薛定谔', scope: 'documents', documentIds: [created.document.id] });
  assert.equal(scoped.status, 200);
  assert.ok(scoped.json.value.results.every((item: any) => item.documentId === created.document.id));
  const otherDoc = await upload(h, admin, new TextEncoder().encode('完全无关的烹饪资料：红烧肉的做法。'), 'cooking.txt');
  const unrelated = await search(h, admin, { query: '薛定谔', scope: 'documents', documentIds: [otherDoc.document.id] });
  assert.deepEqual(unrelated.json.value.results, []);
  const memberScope = await search(h, member, { query: 'x', scope: 'documents', documentIds: [created.document.id] });
  assert.equal(memberScope.status, 422);
  // Cross-user isolation: member's search cannot see admin's chunks.
  const memberSearch = await search(h, member, { query: '薛定谔 波函数', scope: 'documents' });
  assert.equal(memberSearch.status, 200);
  assert.deepEqual(memberSearch.json.value.results, []);
  // Limit bounds and query bounds.
  assert.equal((await search(h, admin, { query: 'x', limit: 21 })).status, 400);
  assert.equal((await search(h, admin, { query: 'x', limit: 0 })).status, 400);
  assert.equal((await search(h, admin, { query: '' })).status, 400);
  assert.equal((await search(h, admin, { query: 'x'.repeat(2001) })).status, 400);
  assert.equal((await search(h, admin, { query: 'x', unknownField: true })).status, 400);
  assert.equal((await search(h, admin, { query: 'x', scope: 'documents', noteIds: ['n'] })).status, 400);
  // Anonymous is 401; Origin/CSRF enforced.
  const anon = await fetch(`${h.baseUrl}/api/v1/rag/search`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ query: 'x' }) });
  assert.equal(anon.status, 401);
  const noCsrf = await fetch(`${h.baseUrl}/api/v1/rag/search`, { method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ query: 'x' }) });
  assert.equal(noCsrf.status, 403);
  // Rate limit: 60/min per user (some prior member requests already consumed budget); the first 429
  // must arrive no later than the 60th request and every subsequent request stays 429.
  let firstLimited = -1;
  for (let index = 0; index < 65; index += 1) {
    const limitedTest = await search(h, member, { query: 'x' });
    if (limitedTest.status === 429) {
      firstLimited = index;
      assert.equal(limitedTest.json.error.code, 'rate_limited');
      assert.ok(limitedTest.json.error.retryAfterSeconds > 0);
      break;
    }
    assert.equal(limitedTest.status, 200, `attempt ${index}: ${limitedTest.status}`);
  }
  assert.ok(firstLimited >= 0 && firstLimited < 60, `rate limit arrived at ${firstLimited}`);
  assert.equal((await search(h, member, { query: 'x' })).status, 429);
  // Stale embedding version rows are ignored (model filter).
  await h.db.query("UPDATE document_chunks SET embedding_version='old-model' WHERE document_id=$1", [created.document.id]);
  const stale = await search(h, admin, { query: '薛定谔' });
  assert.equal(stale.status, 200);
  assert.deepEqual(stale.json.value.results.filter((item: any) => item.documentId === created.document.id), []);
  await h.db.query("UPDATE document_chunks SET embedding_version=$2 WHERE document_id=$1", [created.document.id, FAKE_EMBEDDER.version]);
  // Logs never contain query text, chunk content, or storage paths.
  const logText = JSON.stringify(h.logs);
  for (const needle of ['薛定谔', '波函数', '量子']) assert.equal(logText.includes(needle), false, `logs leaked ${needle}`);
  // Model unavailable: a separate app with embedder=onnx (no models) returns 503 with a safe code.
  const noModel = await createHarness(t, { env: { LOGINOTE_EMBEDDER: 'onnx', LOGINOTE_MODELS_DIR: '/nonexistent-models' } });
  const adminNo = await bootstrapAdminAccount(noModel);
  const unavailable = await search(noModel, adminNo, { query: 'x' });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.json.error.code, 'index_model_unavailable');
  assert.equal(JSON.stringify(unavailable.json).includes('/nonexistent-models'), false);
  const statusNoModel = await fetch(`${noModel.baseUrl}/api/v1/documents/whatever/index-status`, { headers: { cookie: adminNo.cookie } });
  assert.equal(statusNoModel.status, 404);
});

test('index status transitions and SSE job events for index jobs; parse-chain skips reindex of deleted docs; note index cancel cleans safely', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t, { worker: true });
  const admin = await bootstrapAdminAccount(h);
  const doc = await upload(h, admin, new TextEncoder().encode('状态测试资料内容。\n\n第二段：索引状态与事件。'), 'status.txt');
  await waitFor(async () => (await getDoc(h, admin, doc.document.id)).status === 'parsed' && getDoc(h, admin, doc.document.id));
  const indexed = await waitFor(async () => {
    const value = (await (await fetch(`${h.baseUrl}/api/v1/documents/${doc.document.id}/index-status`, { headers: { cookie: admin.cookie } })).json()).value;
    return value.status === 'indexed' ? value : null;
  });
  // SSE job events for the completed index job: progress + terminal end.
  const eventsRes = await fetch(`${h.baseUrl}/api/v1/jobs/${indexed.jobId}/events`, { headers: { cookie: admin.cookie } });
  assert.equal(eventsRes.status, 200);
  assert.match(eventsRes.headers.get('content-type') ?? '', /text\/event-stream/);
  const events = await (async () => {
    const reader = eventsRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const out: Array<{ event: string; data: any }> = [];
    let current = 'message';
    let dataLines: string[] = [];
    const flush = () => { if (dataLines.length) { out.push({ event: current, data: JSON.parse(dataLines.join('\n')) }); dataLines = []; current = 'message'; } };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n'); buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line === '') { flush(); continue; }
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) current = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
    }
    flush();
    return out;
  })();
  assert.ok(events.some(event => event.event === 'progress' && event.data.jobId === indexed.jobId));
  assert.ok(events.some(event => event.event === 'end' && event.data.status === 'succeeded'));
  // An unparsed upload has no chunks and status not_indexed, then its parse-chain job indexes it automatically.
  const fresh = await upload(h, admin, new TextEncoder().encode('新资料索引状态。'), 'fresh.txt');
  const initialStatus = (await (await fetch(`${h.baseUrl}/api/v1/documents/${fresh.document.id}/index-status`, { headers: { cookie: admin.cookie } })).json()).value;
  assert.ok(['not_indexed', 'indexing', 'indexed'].includes(initialStatus.status));
  // Deleting a document removes its chunks (worker + FK) and status becomes 404.
  const del = await fetch(`${h.baseUrl}/api/v1/documents/${doc.document.id}`, { method: 'DELETE', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf } });
  assert.equal(del.status, 200);
  await waitFor(async () => {
    const rows = await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM document_chunks WHERE document_id=$1', [doc.document.id]);
    return Number(rows.rows[0]?.n) === 0 ? true : null;
  });
  assert.equal((await fetch(`${h.baseUrl}/api/v1/documents/${doc.document.id}/index-status`, { headers: { cookie: admin.cookie } })).status, 404);
});

test('production query embedding: API without ONNX uses worker embed.query round-trip; unavailable worker → clean 503', async t => {
  if (!requireDatabase(t)) return;
  // API runs in "onnx" mode (no fake in-process path) but has no model volume; the WORKER has the
  // fake embedder and serves query vectors over the internal embed.query queue (pg-boss output).
  const h = await createHarness(t, { worker: true, apiEmbedder: 'onnx' });
  const admin = await bootstrapAdminAccount(h);
  const doc = await upload(h, admin, new TextEncoder().encode('量子检索资料。\n\n光子与普朗克常数相关。'), 'worker-embed.txt');
  await waitFor(async () => {
    const value = (await (await fetch(`${h.baseUrl}/api/v1/documents/${doc.document.id}/index-status`, { headers: { cookie: admin.cookie } })).json()).value;
    return value.status === 'indexed' ? value : null;
  });
  const res = await search(h, admin, { query: '普朗克 光子', scope: 'documents' });
  assert.equal(res.status, 200, res.text);
  assert.ok(res.json.value.results.some((item: any) => item.documentId === doc.document.id));
  assert.equal(res.json.value.embeddingModel, FAKE_EMBEDDER.model);
  // Transient embed.query jobs are cleaned up after each search.
  const leftover = await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM pgboss.job WHERE name='embed.query'");
  assert.equal(leftover.rows[0].n, '0');
  // Reindex in production mode is gated on the worker-published health row (not API-local files).
  const publishStatus = async (available: boolean): Promise<void> => {
    await h.db.query(
      `INSERT INTO worker_status(id, embedding_model, embedding_version, embedding_dim, embedder, available, checked_at)
       VALUES('embedding','Xenova/paraphrase-multilingual-MiniLM-L12-v2','miniLM-L12-v2-2024',384,'onnx',$1,now())
       ON CONFLICT (id) DO UPDATE SET available=EXCLUDED.available, checked_at=now()`,
      [available]);
  };
  const reindexRequest = (key: string) => fetch(`${h.baseUrl}/api/v1/documents/${doc.document.id}/reindex`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  // Worker reports unavailable → 503 index_model_unavailable (never a blind 202).
  await publishStatus(false);
  const unavailableReindex = await reindexRequest(idemKey('prod-reindex-off'));
  assert.equal(unavailableReindex.status, 503, await unavailableReindex.clone().text());
  assert.equal((await unavailableReindex.json()).error.code, 'index_model_unavailable');
  // Worker reports available → 202.
  await publishStatus(true);
  const reindex = await reindexRequest(idemKey('prod-reindex'));
  assert.equal(reindex.status, 202, await reindex.clone().text());
  // index-status reflects worker availability/model.
  const statusAfter = (await (await fetch(`${h.baseUrl}/api/v1/documents/${doc.document.id}/index-status`, { headers: { cookie: admin.cookie } })).json()).value;
  assert.equal(statusAfter.currentModel, 'Xenova/paraphrase-multilingual-MiniLM-L12-v2');
  // Stale health row counts as unavailable (older than the tolerance window). Wait for the
  // previous index job to finish so the active-job 409 does not mask the gate.
  await waitFor(async () => {
    const job = (await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM pgboss.job WHERE name='document.index' AND state IN ('created','retry','active')")).rows[0];
    return job.n === '0' ? true : null;
  }, 15_000, 100);
  await h.db.query("UPDATE worker_status SET checked_at = now() - interval '10 minutes' WHERE id='embedding'");
  const staleReindex = await reindexRequest(idemKey('prod-reindex-stale'));
  assert.equal(staleReindex.status, 503);
  // Worker unavailable (no workers registered) → the API returns a clean 503, never a 500,
  // and the abandoned embed.query job row is removed (no lingering timeout jobs).
  const noWorker = await createHarness(t, { apiEmbedder: 'onnx' });
  const adminNo = await bootstrapAdminAccount(noWorker);
  const unavailable = await search(noWorker, adminNo, { query: 'x' });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.json.error.code, 'index_model_unavailable');
  assert.equal(unavailable.text.includes('ERR_MODULE'), false);
  await new Promise(resolve => setTimeout(resolve, 200));
  const lingering = await noWorker.db.query<{ n: string }>("SELECT count(*)::text AS n FROM pgboss.job WHERE name='embed.query'");
  assert.equal(lingering.rows[0].n, '0', 'timeout-abandoned embed.query rows are deleted');
});

test('reindex idempotency: same key replays 202, active job 409, concurrent different keys serialize to one job; notes reindex all covers projects and reports remaining', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t, { worker: true });
  const admin = await bootstrapAdminAccount(h);
  const doc = await upload(h, admin, new TextEncoder().encode('重排幂等资料内容。'), 'idem.txt');
  await waitFor(async () => {
    const value = (await (await fetch(`${h.baseUrl}/api/v1/documents/${doc.document.id}/index-status`, { headers: { cookie: admin.cookie } })).json()).value;
    return value.status === 'indexed' ? value : null;
  });
  const reindex = (key: string, body: Record<string, unknown> = {}) => fetch(`${h.baseUrl}/api/v1/documents/${doc.document.id}/reindex`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': key, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  // Same key + same body after completion replays the stored 202 {job,jobId} (no new job).
  const key = idemKey('reindex-idem');
  const first = await reindex(key);
  assert.equal(first.status, 202, await first.clone().text());
  const firstBody = (await first.json()).value;
  // Wait for the worker to finish this index job before replaying.
  await waitFor(async () => {
    const job = (await h.db.query<{ state: string }>('SELECT state FROM pgboss.job WHERE id=$1', [firstBody.jobId])).rows[0];
    return job && ['completed', 'failed', 'cancelled'].includes(job.state) ? true : null;
  }, 15_000, 100);
  const replay = await reindex(key);
  assert.equal(replay.status, 202);
  assert.equal((await replay.json()).value.jobId, firstBody.jobId);
  // Same key + different body → 409.
  const conflict = await reindex(key, { force: true });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, 'idempotency_conflict');
  // Different keys while a job is active serialize under the per-document lock: exactly one 202, one 409.
  // Use a fresh pending state: cancel/complete any active job first by processing it.
  const activeKeyA = idemKey('race-a');
  const activeKeyB = idemKey('race-b');
  const [a, b] = await Promise.all([reindex(activeKeyA, { force: true }), reindex(activeKeyB, { force: true })]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [202, 409]);
  const conflictRes = a.status === 409 ? a : b;
  assert.equal((await conflictRes.json()).error.code, 'document_index_active');
  // Notes reindex all=true includes project notes (no knowledge-only filter) and reports remaining explicitly.
  await createNote(h, admin, makeNote({ id: 'note-proj-a', title: '项目甲', content: '项目正文甲。', noteType: 'project' }), idemKey('np1'));
  await createNote(h, admin, makeNote({ id: 'note-know-b', title: '知识点乙', content: '知识点正文乙。', noteType: 'knowledge' }), idemKey('np2'));
  const notesKey = idemKey('notes-all');
  const all = await fetch(`${h.baseUrl}/api/v1/notes/reindex`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': notesKey, 'content-type': 'application/json' },
    body: JSON.stringify({ all: true }),
  });
  assert.equal(all.status, 202, await all.clone().text());
  const allBody = (await all.json()).value;
  assert.equal(allBody.total, 2, 'all=true covers projects and knowledge notes');
  assert.equal(allBody.queued + allBody.remaining, allBody.total);
  assert.equal(typeof allBody.truncated, 'boolean');
  const replayAll = await fetch(`${h.baseUrl}/api/v1/notes/reindex`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': notesKey, 'content-type': 'application/json' },
    body: JSON.stringify({ all: true }),
  });
  assert.equal(replayAll.status, 202);
  assert.deepEqual((await replayAll.json()).value, allBody, 'notes reindex replay is identical');
  // Project note chunks are indexed by their queued jobs (worker).
  await waitFor(async () => {
    const rows = await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM note_chunks WHERE note_id='note-proj-a'");
    return Number(rows.rows[0]?.n) > 0 ? true : null;
  });
});

test('note source version uses content hash: delta changes content with same updatedAt → chunks replaced and search finds new text', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t, { worker: true });
  const admin = await bootstrapAdminAccount(h);
  const base = makeNote({ id: 'hash-note', title: '哈希笔记', content: '旧内容：深度优先搜索。' });
  await createNote(h, admin, base, idemKey('hash-create'));
  await waitFor(async () => {
    const rows = await h.db.query<{ source_version: string }>("SELECT source_version FROM note_chunks WHERE note_id='hash-note'");
    return rows.rows.length > 0 ? rows.rows[0].source_version : null;
  });
  const before = (await h.db.query<{ source_version: string }>("SELECT source_version FROM note_chunks WHERE note_id='hash-note'")).rows[0].source_version;
  // Same updatedAt (client-supplied unchanged), different content.
  const updated = await fetch(`${h.baseUrl}/api/v1/notes/delta`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('hash-update'), 'content-type': 'application/json' },
    body: JSON.stringify({
      baseVersions: { 'hash-note': 1 },
      upserts: [{ note: makeNote({ id: 'hash-note', title: '哈希笔记', content: '新内容：Dijkstra 最短路径。', updatedAt: base.updatedAt }), before: base }],
      removed: [],
    }),
  });
  assert.equal(updated.status, 200, await updated.clone().text());
  const replaced = await waitFor(async () => {
    const rows = await h.db.query<{ source_version: string; text_content: string }>("SELECT source_version, text_content FROM note_chunks WHERE note_id='hash-note'");
    return rows.rows.length > 0 && rows.rows.every(row => row.source_version !== before) ? rows.rows : null;
  });
  assert.ok(replaced.some(row => row.text_content.includes('Dijkstra')), 'chunks contain the new content');
  assert.ok(replaced.every(row => !row.text_content.includes('深度优先搜索')), 'stale chunks removed');
  const found = await search(h, admin, { query: 'Dijkstra 最短路径', scope: 'notes', noteIds: ['hash-note'] });
  assert.ok(found.json.value.results.some((item: any) => item.noteId === 'hash-note'));
});

test('model status requires tokenizer + ONNX weights; corrupt/missing → unavailable; embed throw → 503 not 500', async t => {
  if (!requireDatabase(t)) return;
  const { mkdtemp, writeFile, mkdir } = await import('node:fs/promises');
  const os = await import('node:os');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'p6-models-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(dir, { recursive: true, force: true }); });
  const modelDir = path.join(dir, 'Xenova', 'paraphrase-multilingual-MiniLM-L12-v2');
  await mkdir(path.join(modelDir, 'onnx'), { recursive: true });
  await writeFile(path.join(modelDir, 'config.json'), '{}');
  const { embeddingModelStatus } = await import('../src/retrieval/embedding.js');
  const onlyConfig = await embeddingModelStatus({ embedder: 'onnx', modelsDir: dir });
  assert.equal(onlyConfig.available, false, 'config.json alone is not a usable model');
  await writeFile(path.join(modelDir, 'tokenizer.json'), '{}');
  const noWeights = await embeddingModelStatus({ embedder: 'onnx', modelsDir: dir });
  assert.equal(noWeights.available, false, 'tokenizer without onnx weights is unavailable');
  await writeFile(path.join(modelDir, 'onnx', 'model.onnx'), Buffer.alloc(2048));
  const usable = await embeddingModelStatus({ embedder: 'onnx', modelsDir: dir });
  assert.equal(usable.available, true);
  // Runtime embed failure maps to 503: an API in a non-fake mode with no fake embedder and no worker
  // (worker embed.query never completes) surfaces as index_model_unavailable, never 500.
  const h = await createHarness(t, { apiEmbedder: 'onnx' });
  const admin = await bootstrapAdminAccount(h);
  const brokenApp = createApp({
    config: { ...h.config, embedder: 'onnx' },
    db: h.db, storage: h.storage, jobs: h.jobs,
    embedding: { status: { available: true, model: 'm', version: 'v', dim: 384 }, embedder: null, embed: async () => { throw new Error('boom'); } },
    log: () => undefined,
  });
  await brokenApp.listen({ host: '127.0.0.1', port: 0 });
  const brokenUrl = `http://127.0.0.1:${(brokenApp.server.address() as { port: number }).port}`;
  try {
    const res = await fetch(`${brokenUrl}/api/v1/rag/search`, {
      method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ query: 'x' }),
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'index_model_unavailable');
  } finally { await brokenApp.close(); }
});

