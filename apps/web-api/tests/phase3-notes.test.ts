import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createDatabase, type Database } from '../src/db.js';
import { applyMigrations } from '../src/migrations.js';
import { createApp } from '../src/http.js';
import { readConfig, type ApiConfig } from '../src/config.js';
import { LocalBlobStore } from '../src/storage/blobStore.js';
import { bootstrapAdmin } from '../src/auth/bootstrap.js';
import { createIsolatedDatabase, makeTempDir, requireDatabase, validEnv } from './helpers.js';

const ORIGIN = 'http://localhost:8080';
const ADMIN_EMAIL = 'admin@example.test';
const ADMIN_PASSWORD = 'Admin bootstrap password 123';
const MEMBER_PASSWORD = 'Member activation password 456';

interface Harness {
  app: ReturnType<typeof createApp>;
  db: Database;
  config: ApiConfig;
  logs: Array<Record<string, unknown>>;
  now: { value: number };
}

async function createHarness(t: any, overrides: { env?: Record<string, string>; config?: Partial<ApiConfig> } = {}): Promise<Harness> {
  const dbFixture = await createIsolatedDatabase('p3');
  const fixture = await makeTempDir('p3files');
  t.after(async () => { await fixture.cleanup(); await dbFixture.close(); });
  const db = createDatabase(dbFixture.appUrl);
  t.after(() => db.close());
  await applyMigrations(db);
  const base = readConfig(validEnv({ DATABASE_URL: dbFixture.appUrl, ...overrides.env }));
  const config: ApiConfig = { ...base, ...overrides.config };
  const storage = new LocalBlobStore(path.join(fixture.directory, 'files'));
  const logs: Array<Record<string, unknown>> = [];
  const now = { value: Date.parse('2026-12-21T00:00:00.000Z') };
  const app = createApp({ config, db, storage, log: entry => logs.push(entry as unknown as Record<string, unknown>), clock: () => new Date(now.value) });
  t.after(() => app.close());
  return { app, db, config, logs, now };
}

function setCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  assert.equal(typeof value, 'string');
  return String(value);
}
function cookiePair(res: { headers: Record<string, unknown> }): string {
  return setCookie(res).split(';')[0];
}

let idemCounter = 0;
const idemKey = (prefix = 'p3') => `${prefix}-${Date.now()}-${++idemCounter}-key`;

async function login(h: Harness, email: string, password: string) {
  const res = await h.app.inject({ method: 'POST', url: '/api/v1/auth/sign-in', headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: { email, password } });
  assert.equal(res.statusCode, 200, res.body);
  return { cookie: cookiePair(res), csrf: res.json().value.csrfToken as string, dto: res.json().value };
}

function headers(actor: { cookie: string; csrf?: string }, extra: Record<string, string> = {}): Record<string, string> {
  return {
    origin: ORIGIN, cookie: actor.cookie, 'content-type': 'application/json',
    ...(actor.csrf ? { 'x-csrf-token': actor.csrf } : {}), ...extra,
  };
}

async function bootstrap(h: Harness) {
  const result = await bootstrapAdmin(h.db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PASSWORD });
  assert.equal(result.status, 'created');
}

/** Creates a second member account and returns its activated session actor. */
async function createMember(h: Harness, admin: { cookie: string; csrf: string }, email = 'member@example.test', password = MEMBER_PASSWORD) {
  const created = await h.app.inject({
    method: 'POST', url: '/api/v1/admin/users', headers: headers(admin, { 'idempotency-key': idemKey('member') }),
    payload: { email, displayName: '成员' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const activated = await h.app.inject({ method: 'POST', url: '/api/v1/auth/activate', headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: { code: created.json().value.activationCode, password } });
  assert.equal(activated.statusCode, 200, activated.body);
  return { id: created.json().value.user.id as string, cookie: cookiePair(activated), csrf: activated.json().value.csrfToken as string };
}

function makeNote(overrides: Record<string, unknown> = {}) {
  return {
    id: 'note-1', title: '笔记一', content: '正文内容', noteType: 'knowledge',
    tags: ['tag'], links: [], backlinks: [], dueDates: [],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

async function getNotes(h: Harness, actor: { cookie: string }) {
  const res = await h.app.inject({ method: 'GET', url: '/api/v1/notes', headers: { cookie: actor.cookie } });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().value as { notes: Array<Record<string, any>>; knowledgeLifecycle: Record<string, unknown> };
}

async function sendDelta(h: Harness, actor: { cookie: string; csrf: string }, body: unknown, key = idemKey('delta')) {
  return h.app.inject({ method: 'POST', url: '/api/v1/notes/delta', headers: headers(actor, { 'idempotency-key': key }), payload: body as any });
}

async function createNoteDelta(h: Harness, actor: { cookie: string; csrf: string }, note: Record<string, unknown>, key = idemKey('create')) {
  return sendDelta(h, actor, { baseVersions: { [note.id as string]: null }, upserts: [{ note, before: null }], removed: [] }, key);
}

test('auth/permissions: anonymous 401, missing Origin 403, missing CSRF 403, missing Idempotency-Key 400, workspace params rejected', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD);
  // Anonymous (no cookie).
  assert.equal((await h.app.inject({ method: 'GET', url: '/api/v1/notes' })).statusCode, 401);
  assert.equal((await h.app.inject({ method: 'GET', url: '/api/v1/notes/knowledge-lifecycle' })).statusCode, 401);
  assert.equal((await h.app.inject({ method: 'POST', url: '/api/v1/notes/delta', headers: { origin: ORIGIN, 'content-type': 'application/json', 'idempotency-key': idemKey() }, payload: { upserts: [], removed: [], baseVersions: {} } })).statusCode, 401);
  assert.equal((await h.app.inject({ method: 'POST', url: '/api/v1/notes/personal-state', headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: { patches: [] } })).statusCode, 401);
  assert.equal((await h.app.inject({ method: 'POST', url: '/api/v1/notes/reading-positions', headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: { updates: [] } })).statusCode, 401);
  assert.equal((await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/preview', headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: [] })).statusCode, 401);
  // Missing Origin for mutations.
  const noOrigin = await h.app.inject({ method: 'POST', url: '/api/v1/notes/delta', headers: { cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json', 'idempotency-key': idemKey() }, payload: { upserts: [], removed: [], baseVersions: {} } });
  assert.equal(noOrigin.statusCode, 403);
  assert.equal(noOrigin.json().error.code, 'origin_forbidden');
  // Missing CSRF.
  const noCsrf = await h.app.inject({ method: 'POST', url: '/api/v1/notes/delta', headers: { origin: ORIGIN, cookie: admin.cookie, 'content-type': 'application/json', 'idempotency-key': idemKey() }, payload: { upserts: [], removed: [], baseVersions: {} } });
  assert.equal(noCsrf.statusCode, 403);
  assert.equal(noCsrf.json().error.code, 'csrf_invalid');
  // Missing Idempotency-Key.
  const noKey = await h.app.inject({ method: 'POST', url: '/api/v1/notes/delta', headers: headers(admin), payload: { upserts: [], removed: [], baseVersions: {} } });
  assert.equal(noKey.statusCode, 400);
  assert.equal(noKey.json().error.code, 'idempotency_required');
  // Client-supplied workspace/owner parameters are rejected.
  const withWorkspace = await h.app.inject({ method: 'GET', url: '/api/v1/notes?workspaceId=other', headers: { cookie: admin.cookie } });
  assert.equal(withWorkspace.statusCode, 200, 'query params are ignored; response is scoped to session workspace');
  assert.deepEqual((await getNotes(h, admin)).notes, []);
  const bodyWorkspace = await h.app.inject({ method: 'POST', url: '/api/v1/notes/delta', headers: headers(admin, { 'idempotency-key': idemKey() }), payload: { workspaceId: 'other', baseVersions: {}, upserts: [], removed: [] } });
  assert.equal(bodyWorkspace.statusCode, 400);
  assert.equal(bodyWorkspace.json().error.code, 'invalid_request');
  const patchWorkspace = await h.app.inject({ method: 'POST', url: '/api/v1/notes/personal-state', headers: headers(admin), payload: { patches: [{ noteId: 'x', fields: { pinned: true }, workspaceId: 'other' }] } });
  assert.equal(patchWorkspace.statusCode, 400);
});

test('GET notes: empty default, create/merge/version/legacy roundtrip, knowledge-lifecycle endpoint', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD);
  const empty = await getNotes(h, admin);
  assert.deepEqual(empty.notes, []);
  assert.deepEqual(empty.knowledgeLifecycle, { version: 1, entries: [] });
  const lifecycle = await h.app.inject({ method: 'GET', url: '/api/v1/notes/knowledge-lifecycle', headers: { cookie: admin.cookie } });
  assert.equal(lifecycle.statusCode, 200);
  assert.deepEqual(lifecycle.json().value, { kind: 'knowledge_lifecycle', value: { version: 1, entries: [] }, version: 0 });

  // Create a project note with sharable, personal, and unknown legacy fields.
  const project = makeNote({
    id: 'proj-1', title: '学习项目', noteType: 'project', content: '项目正文',
    tags: ['计划'], aliases: ['项目别名'], links: ['知-1'], pinned: true, isFavorite: false, color: '#abc',
    planMeta: { status: 'active' }, arguments: undefined, customLegacyField: { keep: [1, 2, 3] },
  });
  delete (project as any).arguments;
  const created = await createNoteDelta(h, admin, project);
  assert.equal(created.statusCode, 200, created.body);
  assert.deepEqual(created.json().value, { applied: { upserts: [{ id: 'proj-1', version: 1 }], removed: [], derivedLinks: [] } });
  const knowledge = makeNote({ id: '知-1', title: '知识点一', noteType: 'knowledge', content: '知识正文', parentId: 'proj-1' });
  assert.equal((await createNoteDelta(h, admin, knowledge)).statusCode, 200);

  const loaded = await getNotes(h, admin);
  const loadedProject = loaded.notes.find(note => note.id === 'proj-1')!;
  assert.equal(loadedProject.version, 1);
  assert.equal(loadedProject.title, '学习项目');
  assert.equal(loadedProject.pinned, true);
  assert.equal(loadedProject.color, '#abc');
  assert.deepEqual(loadedProject.aliases, ['项目别名']);
  assert.deepEqual(loadedProject.planMeta, { status: 'active' });
  assert.deepEqual(loadedProject.customLegacyField, { keep: [1, 2, 3] }, 'unknown legacy fields survive roundtrip');
  const loadedKnowledge = loaded.notes.find(note => note.id === '知-1')!;
  assert.equal(loadedKnowledge.parentId, 'proj-1');
  assert.equal(loadedKnowledge.version, 1);
  // Backlinks are derived from peer links (proj-1 links 知-1).
  assert.equal(loadedProject.backlinks.length, 0);
  // Personal state is stored per user, never in shared data.
  const sharableRow = await h.db.query<{ data: Record<string, unknown> }>("SELECT data FROM notes WHERE id='proj-1'");
  assert.equal('pinned' in sharableRow.rows[0].data, false);
  assert.equal('customLegacyField' in sharableRow.rows[0].data, false);

  // Update: change title/content and only personal field; legacy + untouched fields preserved.
  const before = loadedProject as any;
  const after = { ...before, title: '学习项目 v2', content: '新正文', pinned: false, updatedAt: '2026-01-03T00:00:00.000Z' };
  const updated = await sendDelta(h, admin, { baseVersions: { 'proj-1': 1 }, upserts: [{ note: after, before }], removed: [] });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.deepEqual(updated.json().value.applied.upserts, [{ id: 'proj-1', version: 2 }]);
  const afterLoad = (await getNotes(h, admin)).notes.find(note => note.id === 'proj-1')!;
  assert.equal(afterLoad.version, 2);
  assert.equal(afterLoad.title, '学习项目 v2');
  assert.equal(afterLoad.pinned, false);
  assert.deepEqual(afterLoad.customLegacyField, { keep: [1, 2, 3] });
  assert.deepEqual(afterLoad.planMeta, { status: 'active' });
  assert.equal(afterLoad.createdAt, '2026-01-01T00:00:00.000Z', 'createdAt raw string preserved');

  // Soft delete: hidden from GET, tombstone visible in DB, version bumped.
  const removed = await sendDelta(h, admin, { baseVersions: { '知-1': 1 }, upserts: [], removed: [{ id: '知-1', before: loadedKnowledge }] });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.deepEqual(removed.json().value.applied.removed, [{ id: '知-1', version: 2 }]);
  const afterDelete = await getNotes(h, admin);
  assert.equal(afterDelete.notes.some(note => note.id === '知-1'), false);
  const tombstone = await h.db.query<{ deleted_at: Date | null; version: number }>("SELECT deleted_at, version FROM notes WHERE id='知-1'");
  assert.ok(tombstone.rows[0].deleted_at);
  assert.equal(tombstone.rows[0].version, 2);
});

test('delta: baseVersions conflicts roll back atomically across multiple notes; missing coverage 422; tombstone not silently revived', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD);
  const a = makeNote({ id: 'a' });
  const b = makeNote({ id: 'b' });
  assert.equal((await sendDelta(h, admin, { baseVersions: { a: null, b: null }, upserts: [{ note: a, before: null }, { note: b, before: null }], removed: [] })).statusCode, 200);
  // Advance a to version 2.
  const aNow = (await getNotes(h, admin)).notes.find(note => note.id === 'a')!;
  assert.equal((await sendDelta(h, admin, { baseVersions: { a: 1 }, upserts: [{ note: { ...aNow, title: 'A2', updatedAt: '2026-01-05T00:00:00.000Z' }, before: aNow }], removed: [] })).statusCode, 200);

  // Multi-note delta: update a (stale base 1) + update b (valid base 1) → whole delta rejected, b untouched.
  const bNow = (await getNotes(h, admin)).notes.find(note => note.id === 'b')!;
  const conflict = await sendDelta(h, admin, {
    baseVersions: { a: 1, b: 1 },
    upserts: [
      { note: { ...aNow, title: 'A-stale', updatedAt: '2026-01-06T00:00:00.000Z' }, before: aNow },
      { note: { ...bNow, title: 'B-changed', updatedAt: '2026-01-06T00:00:00.000Z' }, before: bNow },
    ], removed: [],
  });
  assert.equal(conflict.statusCode, 409);
  const body = conflict.json().error;
  assert.equal(body.code, 'version_conflict');
  assert.deepEqual(body.details.conflicts, [{ id: 'a', expectedVersion: 1, currentVersion: 2 }]);
  const afterConflict = await getNotes(h, admin);
  assert.equal(afterConflict.notes.find(note => note.id === 'a')!.title, 'A2');
  assert.equal(afterConflict.notes.find(note => note.id === 'b')!.title, '笔记一');
  assert.equal(afterConflict.notes.find(note => note.id === 'b')!.version, 1, 'rolled back all writes');

  // Create with baseVersions null when id exists → 409 with currentVersion.
  const dup = await createNoteDelta(h, admin, makeNote({ id: 'a' }));
  assert.equal(dup.statusCode, 409);
  assert.deepEqual(dup.json().error.details.conflicts, [{ id: 'a', expectedVersion: null, currentVersion: 2 }]);
  // Update an id that does not exist (base integer) → 409 currentVersion null.
  const missingRow = await sendDelta(h, admin, { baseVersions: { ghost: 3 }, upserts: [{ note: makeNote({ id: 'ghost' }), before: makeNote({ id: 'ghost' }) }], removed: [] });
  assert.equal(missingRow.statusCode, 409);
  assert.deepEqual(missingRow.json().error.details.conflicts, [{ id: 'ghost', expectedVersion: 3, currentVersion: null }]);

  // Missing baseVersions coverage → 422 validation_failed with issues.
  const uncovered = await sendDelta(h, admin, { baseVersions: {}, upserts: [{ note: makeNote({ id: 'new-1' }), before: null }], removed: [] });
  assert.equal(uncovered.statusCode, 422);
  assert.equal(uncovered.json().error.code, 'validation_failed');
  assert.equal(uncovered.json().error.details.issues[0].path, 'baseVersions');
  // Duplicate id within delta (case-insensitive) → 400.
  const dupInDelta = await sendDelta(h, admin, { baseVersions: { x: null, X: null }, upserts: [{ note: makeNote({ id: 'x' }), before: null }, { note: makeNote({ id: 'X' }), before: null }], removed: [] });
  assert.equal(dupInDelta.statusCode, 400);
  assert.equal(dupInDelta.json().error.code, 'invalid_request');
  // Case collision with existing note id → 409 id_case_conflict.
  const caseConflict = await createNoteDelta(h, admin, makeNote({ id: 'A' }));
  assert.equal(caseConflict.statusCode, 409);
  assert.equal(caseConflict.json().error.details.reason, 'id_case_conflict');

  // Delete b (version 2), then trying to upsert the tombstone id via delta never revives it.
  const removedB = await sendDelta(h, admin, { baseVersions: { b: 1 }, upserts: [], removed: [{ id: 'b', before: bNow }] });
  assert.equal(removedB.statusCode, 200);
  assert.deepEqual(removedB.json().value.applied.removed, [{ id: 'b', version: 2 }]);
  const reviveAttempt = await sendDelta(h, admin, { baseVersions: { b: 2 }, upserts: [{ note: { ...bNow, title: 'revive' }, before: bNow }], removed: [] });
  assert.equal(reviveAttempt.statusCode, 409);
  assert.equal(reviveAttempt.json().error.details.reason, 'note_deleted');
  // Tombstone counts as existing: baseVersions null for b → 409.
  const tombstoneNull = await sendDelta(h, admin, { baseVersions: { b: null }, upserts: [{ note: makeNote({ id: 'b' }), before: null }], removed: [] });
  assert.equal(tombstoneNull.statusCode, 409);
  assert.deepEqual(tombstoneNull.json().error.details.conflicts, [{ id: 'b', expectedVersion: null, currentVersion: 2 }]);
});

test('delta: idempotency replay/conflict, derivedLinks baseline, knowledgeMerges update knowledge_lifecycle', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD);
  const key = idemKey('idem-delta');
  const note = makeNote({ id: 'n1' });
  const first = await sendDelta(h, admin, { baseVersions: { n1: null }, upserts: [{ note, before: null }], removed: [] }, key);
  assert.equal(first.statusCode, 200);
  const replay = await sendDelta(h, admin, { baseVersions: { n1: null }, upserts: [{ note, before: null }], removed: [] }, key);
  assert.equal(replay.statusCode, 200);
  assert.deepEqual(replay.json().value, first.json().value);
  const conflict = await sendDelta(h, admin, { baseVersions: { n1: null }, upserts: [{ note: makeNote({ id: 'n1', title: 'different' }), before: null }], removed: [] }, key);
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().error.code, 'idempotency_conflict');
  assert.equal((await getNotes(h, admin)).notes.length, 1);

  // derivedLinks: peer n2 updated by a title-change; stale expectedUpdatedAt → 409.
  const n2 = makeNote({ id: 'n2', title: '旧标题', updatedAt: '2026-01-02T00:00:00.000Z' });
  assert.equal((await createNoteDelta(h, admin, n2)).statusCode, 200);
  const staleLinks = await sendDelta(h, admin, { baseVersions: { n2: 1 }, upserts: [], removed: [], derivedLinks: [{ id: 'n2', links: ['n1'], expectedUpdatedAt: '2026-01-01T00:00:00.000Z', expectedTitle: '旧标题' }] });
  assert.equal(staleLinks.statusCode, 409);
  assert.equal(staleLinks.json().error.details.reason, 'derived_links_baseline');
  const wrongTitle = await sendDelta(h, admin, { baseVersions: { n2: 1 }, upserts: [], removed: [], derivedLinks: [{ id: 'n2', links: ['n1'], expectedUpdatedAt: '2026-01-02T00:00:00.000Z', expectedTitle: '其他标题' }] });
  assert.equal(wrongTitle.statusCode, 409);
  const okLinks = await sendDelta(h, admin, { baseVersions: { n2: 1 }, upserts: [], removed: [], derivedLinks: [{ id: 'n2', links: ['n1'], expectedUpdatedAt: '2026-01-02T00:00:00.000Z', expectedTitle: '旧标题' }] });
  assert.equal(okLinks.statusCode, 200, okLinks.body);
  assert.deepEqual(okLinks.json().value.applied.derivedLinks, [{ id: 'n2', version: 2 }]);
  const afterLinks = (await getNotes(h, admin)).notes.find(item => item.id === 'n2')!;
  assert.deepEqual(afterLinks.links, ['n1']);
  assert.equal(afterLinks.version, 2);

  // knowledgeMerges: two knowledge notes (k1 source removed, k2 target upserted).
  assert.equal((await createNoteDelta(h, admin, makeNote({ id: 'k1', title: '知识点一', noteType: 'knowledge' }))).statusCode, 200);
  assert.equal((await createNoteDelta(h, admin, makeNote({ id: 'k2', title: '知识点二', noteType: 'knowledge' }))).statusCode, 200);
  const k2Now = (await getNotes(h, admin)).notes.find(item => item.id === 'k2')!;
  const k1Now = (await getNotes(h, admin)).notes.find(item => item.id === 'k1')!;
  // Merge validation: source must be in removed and target in upserts.
  const badMerge = await sendDelta(h, admin, { baseVersions: { k1: 1, k2: 1 }, upserts: [], removed: [], knowledgeMerges: [{ sourceId: 'k1', targetId: 'k2' }] });
  assert.equal(badMerge.statusCode, 400);
  const merge = await sendDelta(h, admin, {
    baseVersions: { k1: 1, k2: 1 },
    upserts: [{ note: { ...k2Now, title: '合并后的知识点', updatedAt: '2026-01-07T00:00:00.000Z' }, before: k2Now }],
    removed: [{ id: 'k1', before: k1Now }],
    knowledgeMerges: [{ sourceId: 'k1', targetId: 'k2' }],
  });
  assert.equal(merge.statusCode, 200, merge.body);
  const lifecycleRow = await h.db.query<{ value: { version: number; entries: Array<{ id: string; title: string; targetId?: string }> } }>("SELECT value FROM user_settings WHERE kind='knowledge_lifecycle'");
  assert.equal(lifecycleRow.rows.length, 1);
  const entry = lifecycleRow.rows[0].value.entries.find(row => row.id === 'k1');
  assert.ok(entry);
  assert.equal(entry!.targetId, 'k2');
  assert.equal(entry!.title, '知识点一');
  const lifecycleApi = await h.app.inject({ method: 'GET', url: '/api/v1/notes/knowledge-lifecycle', headers: { cookie: admin.cookie } });
  assert.equal(lifecycleApi.json().value.value.entries[0].id, 'k1');
  const notesAfterMerge = await getNotes(h, admin);
  assert.equal(notesAfterMerge.notes.some(item => item.id === 'k1'), false);
  assert.equal(notesAfterMerge.notes.find(item => item.id === 'k2')!.title, '合并后的知识点');
  assert.equal((notesAfterMerge.knowledgeLifecycle.entries as Array<unknown>).length, 1);
});

test('personal-state: allowed fields only, 404 non-enumerating, 409 version, versions sync with notes', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD);
  assert.equal((await createNoteDelta(h, admin, makeNote({ id: 'n1' }))).statusCode, 200);
  const patch = (body: unknown) => h.app.inject({ method: 'POST', url: '/api/v1/notes/personal-state', headers: headers(admin), payload: body as any });
  // Allowed personal fields only; sharable fields rejected with 422.
  const forbidden = await patch({ patches: [{ noteId: 'n1', fields: { title: 'hack' } }] });
  assert.equal(forbidden.statusCode, 422);
  assert.equal(forbidden.json().error.code, 'validation_failed');
  assert.equal(forbidden.json().error.details.issues[0].path, 'patches[0].fields.title');
  const unknownField = await patch({ patches: [{ noteId: 'n1', fields: { someUnknown: 1 } }] });
  assert.equal(unknownField.statusCode, 422);
  const ok = await patch({ patches: [{ noteId: 'n1', fields: { pinned: true, isFavorite: true, color: '#123456', questions: [{ id: 'q1', question: '?' }] } }] });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(ok.json().value, { versions: [{ noteId: 'n1', version: 2 }] });
  let loaded = (await getNotes(h, admin)).notes.find(item => item.id === 'n1')!;
  assert.equal(loaded.pinned, true);
  assert.equal(loaded.version, 2);
  assert.deepEqual(loaded.questions, [{ id: 'q1', question: '?' }]);
  assert.equal(loaded.title, '笔记一', 'sharable fields untouched');
  const stateRow = await h.db.query<{ version: number; data: Record<string, unknown> }>("SELECT version, data FROM note_user_states WHERE note_id='n1'");
  assert.equal(stateRow.rows[0].version, 2, 'note_user_states.version synced with notes.version');
  assert.equal(stateRow.rows[0].data.pinned, true);
  // 409 when expectedVersion stale.
  const stale = await patch({ patches: [{ noteId: 'n1', fields: { pinned: false }, expectedVersion: 1 }] });
  assert.equal(stale.statusCode, 409);
  assert.deepEqual(stale.json().error.details.conflicts, [{ id: 'n1', expectedVersion: 1, currentVersion: 2 }]);
  // Correct expectedVersion works; null removes the field.
  const next = await patch({ patches: [{ noteId: 'n1', fields: { pinned: null, color: '#ffffff' }, expectedVersion: 2 }] });
  assert.equal(next.statusCode, 200, next.body);
  assert.deepEqual(next.json().value, { versions: [{ noteId: 'n1', version: 3 }] });
  loaded = (await getNotes(h, admin)).notes.find(item => item.id === 'n1')!;
  assert.equal('pinned' in loaded, false);
  assert.equal(loaded.color, '#ffffff');
  assert.equal(loaded.version, 3);
  // Unknown note id and cross-user note id both 404 with the same shape.
  const missing = await patch({ patches: [{ noteId: 'ghost', fields: { pinned: true } }] });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error.code, 'not_found');
  // Whole-batch atomic: valid + missing in same request → 404 and no version bump.
  const batch = await patch({ patches: [{ noteId: 'n1', fields: { color: '#000000' } }, { noteId: 'ghost', fields: { pinned: true } }] });
  assert.equal(batch.statusCode, 404);
  assert.equal((await getNotes(h, admin)).notes.find(item => item.id === 'n1')!.version, 3);
  // Soft-deleted note → 404.
  assert.equal((await createNoteDelta(h, admin, makeNote({ id: 'del' }))).statusCode, 200);
  const delNote = (await getNotes(h, admin)).notes.find(item => item.id === 'del')!;
  assert.equal((await sendDelta(h, admin, { baseVersions: { del: 1 }, upserts: [], removed: [{ id: 'del', before: delNote }] })).statusCode, 200);
  assert.equal((await patch({ patches: [{ noteId: 'del', fields: { pinned: true } }] })).statusCode, 404);
  // Anonymous / CSRF.
  assert.equal((await h.app.inject({ method: 'POST', url: '/api/v1/notes/personal-state', headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: { patches: [] } })).statusCode, 401);
  const noCsrf = await h.app.inject({ method: 'POST', url: '/api/v1/notes/personal-state', headers: { origin: ORIGIN, cookie: admin.cookie, 'content-type': 'application/json' }, payload: { patches: [{ noteId: 'n1', fields: { pinned: true } }] } });
  assert.equal(noCsrf.statusCode, 403);
});

test('reading-positions: project notes with matching textbook revision only; validation, 404, version bump', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD);
  const textbook = { schemaVersion: 1, textbookId: 'tb1', regionId: 'r1', revisionId: 'rev-1' };
  assert.equal((await createNoteDelta(h, admin, makeNote({ id: 'proj', noteType: 'project', textbook }))).statusCode, 200);
  assert.equal((await createNoteDelta(h, admin, makeNote({ id: 'know', noteType: 'knowledge' }))).statusCode, 200);
  const send = (body: unknown) => h.app.inject({ method: 'POST', url: '/api/v1/notes/reading-positions', headers: headers(admin), payload: body as any });
  const ok = await send({ updates: [{ noteId: 'proj', state: { revisionId: 'rev-1', lastReadAt: '2026-01-05T00:00:00.000Z', blockAnchor: 'b-1', scrollTop: 120 } }] });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(ok.json().value, { versions: [{ noteId: 'proj', version: 2 }] });
  const loaded = (await getNotes(h, admin)).notes.find(item => item.id === 'proj')!;
  assert.deepEqual(loaded.textbookReadingState, { revisionId: 'rev-1', lastReadAt: '2026-01-05T00:00:00.000Z', blockAnchor: 'b-1', scrollTop: 120 });
  assert.equal(loaded.version, 2);
  // Older lastReadAt for same revision is ignored (version unchanged).
  const older = await send({ updates: [{ noteId: 'proj', state: { revisionId: 'rev-1', lastReadAt: '2026-01-04T00:00:00.000Z', scrollTop: 10 } }] });
  assert.equal(older.statusCode, 200);
  assert.deepEqual(older.json().value, { versions: [{ noteId: 'proj', version: 2 }] });
  assert.equal((await getNotes(h, admin)).notes.find(item => item.id === 'proj')!.textbookReadingState.scrollTop, 120);
  // Wrong revision → 409; non-project → 422; unknown note → 404; bad shape → 422.
  assert.equal((await send({ updates: [{ noteId: 'proj', state: { revisionId: 'rev-2', lastReadAt: '2026-01-06T00:00:00.000Z' } }] })).statusCode, 409);
  assert.equal((await send({ updates: [{ noteId: 'know', state: { revisionId: 'rev-1', lastReadAt: '2026-01-05T00:00:00.000Z' } }] })).statusCode, 422);
  assert.equal((await send({ updates: [{ noteId: 'ghost', state: { revisionId: 'rev-1', lastReadAt: '2026-01-05T00:00:00.000Z' } }] })).statusCode, 404);
  const bad = await send({ updates: [{ noteId: 'proj', state: { revisionId: 'rev-1', lastReadAt: 'not-a-date' } }] });
  assert.equal(bad.statusCode, 422);
  assert.equal(bad.json().error.code, 'validation_failed');
  // Personal-state patch on untouched personal field keeps reading state.
  const patch = await h.app.inject({ method: 'POST', url: '/api/v1/notes/personal-state', headers: headers(admin), payload: { patches: [{ noteId: 'proj', fields: { pinned: true } }] } });
  assert.equal(patch.statusCode, 200);
  const afterPatch = (await getNotes(h, admin)).notes.find(item => item.id === 'proj')!;
  assert.equal(afterPatch.textbookReadingState.blockAnchor, 'b-1');
  assert.equal(afterPatch.version, 3);
});

test('import: preview/restore missing, replace with expected baseline, legacy, revive tombstone, idempotency, validation limits, 50MB body limit', async t => {
  if (!requireDatabase(t)) return;
  // Override the import body limit to a small value to exercise 413 without allocating 50MB.
  const h = await createHarness(t, { config: { importMaxBytes: 64 * 1024 } });
  await bootstrap(h);
  const admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD);
  assert.equal((await createNoteDelta(h, admin, makeNote({ id: 'existing', title: '现有' }))).statusCode, 200);

  const backup = [
    makeNote({ id: 'existing', title: '备份版本', content: '备份正文', customLegacy: { a: 1 }, pinned: true }),
    makeNote({ id: 'new-note', title: '新笔记', parentId: 'existing', dueDates: [{ id: 't1', taskText: '任务', dueDate: '2026-02-01', completed: false, priority: 'high' }] }),
  ];
  const preview = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/preview', headers: headers(admin), payload: backup as any });
  assert.equal(preview.statusCode, 200, preview.body);
  assert.deepEqual(preview.json().value, { total: 2, added: 1, existing: 1 });
  // Preview requires auth + Origin + CSRF (global rules).
  assert.equal((await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/preview', headers: { origin: ORIGIN, cookie: admin.cookie, 'content-type': 'application/json' }, payload: backup as any })).statusCode, 403);
  // Invalid backup → 422 validation_failed with issues; non-array → 400 invalid_request.
  const invalid = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/preview', headers: headers(admin), payload: [{ id: '../bad', title: 'x', content: 'y', noteType: 'knowledge', createdAt: 'bad', updatedAt: 'bad', tags: [], links: [], backlinks: [], dueDates: [] }] as any });
  assert.equal(invalid.statusCode, 422);
  assert.equal(invalid.json().error.code, 'validation_failed');
  assert.ok(invalid.json().error.details.issues[0].message.length > 0);
  const notArray = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/preview', headers: headers(admin), payload: { notes: [] } as any });
  assert.equal(notArray.statusCode, 400);
  // Duplicate ids (case-insensitive) → 422; prototype pollution key → 422.
  const dup = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/preview', headers: headers(admin), payload: [makeNote({ id: 'X' }), makeNote({ id: 'x' })] as any });
  assert.equal(dup.statusCode, 422);
  const pollutedPayload = JSON.stringify([makeNote({ id: 'p1' })]).replace('"id":"p1"', '"id":"p1","__proto__":{"evil":true}');
  const pollutedRes = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/preview', headers: { ...headers(admin), 'content-type': 'application/json' }, payload: pollutedPayload });
  assert.equal(pollutedRes.statusCode, 422);
  assert.match(JSON.stringify(pollutedRes.json().error), /不支持的对象字段/);

  // missing mode: skips existing, adds new; personal fields go to note_user_states; legacy preserved.
  const restoreKey = idemKey('restore');
  const missingBody = { notes: backup, mode: 'missing', expected: [(await getNotes(h, admin)).notes[0]] };
  const restoreMissing = await h.app.inject({
    method: 'POST', url: '/api/v1/notes/import/restore', headers: headers(admin, { 'idempotency-key': restoreKey }),
    payload: missingBody as any,
  });
  assert.equal(restoreMissing.statusCode, 200, restoreMissing.body);
  assert.deepEqual(restoreMissing.json().value, { added: 1, replaced: 0, skipped: 1 });
  let loaded = await getNotes(h, admin);
  assert.equal(loaded.notes.find(item => item.id === 'existing')!.title, '现有');
  const added = loaded.notes.find(item => item.id === 'new-note')!;
  assert.equal(added.parentId, 'existing');
  assert.equal(added.version, 1);
  assert.equal(added.updatedAt, '2026-01-02T00:00:00.000Z');
  // Replay with same key + same body returns the same result and adds nothing.
  const replay = await h.app.inject({
    method: 'POST', url: '/api/v1/notes/import/restore', headers: headers(admin, { 'idempotency-key': restoreKey }),
    payload: missingBody as any,
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().value, { added: 1, replaced: 0, skipped: 1 });
  // Same key, different body → 409 idempotency_conflict.
  const conflictKey = await h.app.inject({
    method: 'POST', url: '/api/v1/notes/import/restore', headers: headers(admin, { 'idempotency-key': restoreKey }),
    payload: { notes: backup, mode: 'replace' },
  });
  assert.equal(conflictKey.statusCode, 409);
  assert.equal(conflictKey.json().error.code, 'idempotency_conflict');

  // replace with stale expected baseline → 409 import_baseline_changed.
  const currentExisting = (await getNotes(h, admin)).notes.find(item => item.id === 'existing')!;
  const staleExpected = [{ ...currentExisting, title: 'stale preview title' }];
  const baselineConflict = await h.app.inject({
    method: 'POST', url: '/api/v1/notes/import/restore', headers: headers(admin, { 'idempotency-key': idemKey('restore-stale') }),
    payload: { notes: backup, mode: 'replace', expected: staleExpected },
  });
  assert.equal(baselineConflict.statusCode, 409);
  assert.equal(baselineConflict.json().error.code, 'import_baseline_changed');
  // replace with valid baseline (all currently live notes that appear in the backup): replaces both, keeps legacy + personal.
  const liveBaseline = (await getNotes(h, admin)).notes;
  const replace = await h.app.inject({
    method: 'POST', url: '/api/v1/notes/import/restore', headers: headers(admin, { 'idempotency-key': idemKey('restore-replace') }),
    payload: { notes: backup, mode: 'replace', expected: liveBaseline },
  });
  assert.equal(replace.statusCode, 200, replace.body);
  assert.deepEqual(replace.json().value, { added: 0, replaced: 2, skipped: 0 });
  loaded = await getNotes(h, admin);
  const replaced = loaded.notes.find(item => item.id === 'existing')!;
  assert.equal(replaced.title, '备份版本');
  assert.equal(replaced.version, 2);
  assert.deepEqual(replaced.customLegacy, { a: 1 });
  assert.equal(replaced.pinned, true);

  // Cyclic parent chain in backup → 422.
  const cyclic = [
    makeNote({ id: 'c1', parentId: 'c2' }),
    makeNote({ id: 'c2', parentId: 'c1' }),
  ];
  const cyclicRes = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/restore', headers: headers(admin, { 'idempotency-key': idemKey('restore-cycle') }), payload: { notes: cyclic, mode: 'missing' } });
  assert.equal(cyclicRes.statusCode, 422);
  assert.match(cyclicRes.json().error.details.issues[0].message, /循环父项目/);

  // Case conflict with an existing distinct id → 409.
  const caseBackup = [makeNote({ id: 'EXISTING' })];
  const caseRes = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/restore', headers: headers(admin, { 'idempotency-key': idemKey('restore-case') }), payload: { notes: caseBackup, mode: 'missing' } });
  assert.equal(caseRes.statusCode, 409);

  // Tombstone: missing skips; replace revives with version+1.
  assert.equal((await createNoteDelta(h, admin, makeNote({ id: 'tomb' }))).statusCode, 200);
  const tombNote = (await getNotes(h, admin)).notes.find(item => item.id === 'tomb')!;
  assert.equal((await sendDelta(h, admin, { baseVersions: { tomb: 1 }, upserts: [], removed: [{ id: 'tomb', before: tombNote }] })).statusCode, 200);
  const tombBackup = [makeNote({ id: 'tomb', title: '复活笔记' })];
  const skipTomb = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/restore', headers: headers(admin, { 'idempotency-key': idemKey('restore-tomb-skip') }), payload: { notes: tombBackup, mode: 'missing' } });
  assert.equal(skipTomb.statusCode, 200);
  assert.deepEqual(skipTomb.json().value, { added: 0, replaced: 0, skipped: 1 });
  assert.equal((await getNotes(h, admin)).notes.some(item => item.id === 'tomb'), false);
  const reviveTomb = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/restore', headers: headers(admin, { 'idempotency-key': idemKey('restore-tomb-revive') }), payload: { notes: tombBackup, mode: 'replace' } });
  assert.equal(reviveTomb.statusCode, 200, reviveTomb.body);
  assert.deepEqual(reviveTomb.json().value, { added: 0, replaced: 1, skipped: 0 });
  const revived = (await getNotes(h, admin)).notes.find(item => item.id === 'tomb')!;
  assert.equal(revived.title, '复活笔记');
  assert.equal(revived.version, 3, 'revive bumps tombstone version');

  // Body limit (importMaxBytes override = 64KB) → 413 payload_too_large; malformed JSON → 400 invalid_json; missing idempotency key on restore → 400.
  const big = JSON.stringify([makeNote({ id: 'big', content: 'x'.repeat(80 * 1024) })]);
  const tooBig = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/preview', headers: headers(admin), payload: big });
  assert.equal(tooBig.statusCode, 413);
  assert.equal(tooBig.json().error.code, 'payload_too_large');
  const malformed = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/preview', headers: headers(admin), payload: '{"broken":' });
  assert.equal(malformed.statusCode, 400);
  assert.equal(malformed.json().error.code, 'invalid_json');
  const noKeyRestore = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/restore', headers: headers(admin), payload: { notes: tombBackup, mode: 'missing' } });
  assert.equal(noKeyRestore.statusCode, 400);
  assert.equal(noKeyRestore.json().error.code, 'idempotency_required');
});

test('cross-user isolation: members have separate workspaces; admin cannot read member notes; same 404 shape', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD);
  const alice = await createMember(h, admin, 'alice@example.test');
  const bob = await createMember(h, admin, 'bob@example.test', 'Bob activation password 789');
  assert.equal((await createNoteDelta(h, alice, makeNote({ id: 'alice-note', title: 'Alice 私人笔记', content: '机密' }))).statusCode, 200);
  assert.equal((await createNoteDelta(h, bob, makeNote({ id: 'bob-note', title: 'Bob 笔记' }))).statusCode, 200);
  // Each sees only their own notes.
  assert.deepEqual((await getNotes(h, alice)).notes.map(note => note.id), ['alice-note']);
  assert.deepEqual((await getNotes(h, bob)).notes.map(note => note.id), ['bob-note']);
  const adminNotes = await getNotes(h, admin);
  assert.equal(adminNotes.notes.length, 0, 'admin has own empty workspace and no admin read path');
  // Bob cannot override or delete/read Alice's note via any endpoint (acting on his own workspace by id).
  const bobDelta = await sendDelta(h, bob, { baseVersions: { 'alice-note': null }, upserts: [{ note: makeNote({ id: 'alice-note', title: 'hijack' }), before: null }], removed: [] });
  assert.equal(bobDelta.statusCode, 200, 'create in bob workspace is a distinct note, not an overwrite of alice');
  const aliceAfter = await getNotes(h, alice);
  assert.equal(aliceAfter.notes.find(note => note.id === 'alice-note')!.title, 'Alice 私人笔记');
  assert.equal(aliceAfter.notes.length, 1);
  const bobPatchAlice = await h.app.inject({ method: 'POST', url: '/api/v1/notes/personal-state', headers: headers(bob), payload: { patches: [{ noteId: 'alice-note', fields: { pinned: true } }] } });
  // bob has his own alice-note copy (created above) → patch applies to bob's copy only.
  assert.equal(bobPatchAlice.statusCode, 200);
  assert.equal((await getNotes(h, alice)).notes[0].pinned, undefined);
  // Bob personal-state on an id he does not own → 404 same shape as ghost.
  const bobMissing = await h.app.inject({ method: 'POST', url: '/api/v1/notes/personal-state', headers: headers(bob), payload: { patches: [{ noteId: 'alice-only', fields: { pinned: true } }] } });
  const bobGhost = await h.app.inject({ method: 'POST', url: '/api/v1/notes/personal-state', headers: headers(bob), payload: { patches: [{ noteId: 'no-such-id', fields: { pinned: true } }] } });
  assert.equal(bobMissing.statusCode, 404);
  assert.equal(bobGhost.statusCode, 404);
  assert.equal(bobMissing.json().error.message, bobGhost.json().error.message);
  // Import into bob's workspace never touches alice.
  const importRes = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/restore', headers: headers(bob, { 'idempotency-key': idemKey('bob-import') }), payload: { notes: [makeNote({ id: 'imported', title: 'Bob 导入' })], mode: 'missing' } });
  assert.equal(importRes.statusCode, 200);
  assert.equal((await getNotes(h, alice)).notes.some(note => note.id === 'imported'), false);
  // Database rows are partitioned by workspace_id.
  const rows = await h.db.query<{ workspace_id: string; n: string }>('SELECT workspace_id, count(*)::text AS n FROM notes GROUP BY workspace_id');
  assert.ok(rows.rows.length >= 2);
  // Logs never contain note title/content.
  const serialized = JSON.stringify(h.logs);
  assert.equal(serialized.includes('机密'), false);
  assert.equal(serialized.includes('Alice 私人笔记'), false);
  for (const entry of h.logs) {
    const keys = Object.keys(entry).sort().filter(key => key !== 'errorCode');
    assert.deepEqual(keys, ['durationMs', 'method', 'requestId', 'route', 'status']);
  }
});

test('notes write rate limiting returns 429 with Retry-After', async t => {
  if (!requireDatabase(t)) return;
  // Keep the test fast: personal-state limit is 300/min; assert the import limit (30/min) instead.
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD);
  const sample = [makeNote({ id: 'preview-sample' })];
  for (let i = 0; i < 30; i += 1) {
    const res = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/preview', headers: headers(admin), payload: sample as any });
    assert.equal(res.statusCode, 200, `preview ${i}: ${res.body}`);
  }
  const limited = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/preview', headers: headers(admin), payload: sample as any });
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().error.code, 'rate_limited');
  assert.equal(limited.headers['retry-after'], String(limited.json().error.retryAfterSeconds));
});

test('web-api shared pure modules exactly mirror packages/core sources', async () => {
  const { readFile } = await import('node:fs/promises');
  const pairs: Array<[string, string]> = [
    ['../src/shared/types.ts', '../../../packages/core/src/types.ts'],
    ['../src/shared/noteFields.ts', '../../../packages/core/src/noteFields.ts'],
    ['../src/shared/noteJsonBackup.ts', '../../../packages/core/src/noteJsonBackup.ts'],
    ['../src/shared/noteBackupValidation.ts', '../../../packages/core/src/noteBackupValidation.ts'],
    ['../src/shared/flowStructure.ts', '../../../packages/core/src/flowStructure.ts'],
    ['../src/shared/vaultDelta.ts', '../../../packages/core/src/vaultDelta.ts'],
    ['../src/shared/knowledgeLifecycle.ts', '../../../packages/core/src/knowledgeLifecycle.ts'],
    ['../src/userState/kinds.ts', '../../../packages/core/src/userStateKinds.ts'],
    ['../src/shared/planResearch.ts', '../../../packages/core/src/planResearch.ts'],
  ];
  for (const [backendPath, corePath] of pairs) {
    let coreUrl = new URL(corePath, import.meta.url);
    try { await readFile(coreUrl); } catch { coreUrl = new URL(`../../${corePath.replace('../../../', '')}`, import.meta.url); }
    const backend = await readFile(new URL(backendPath, import.meta.url), 'utf8');
    const shared = await readFile(coreUrl, 'utf8');
    if (backend.includes('Canonical shared version')) {
      const strip = (text: string) => text.slice(text.indexOf('export const USER_STATE_KINDS')).trim();
      assert.equal(strip(backend), strip(shared), `${backendPath} out of sync with packages/core`);
    } else if (backend.includes('export type * from')) {
      const strip = (text: string) => text.includes('export type *') ? text.slice(text.indexOf('export type *')).trim() : text.trim();
      assert.equal(strip(backend), strip(shared), `${backendPath} out of sync with packages/core`);
    } else {
      assert.equal(backend.trim(), shared.trim(), `${backendPath} out of sync with packages/core`);
    }
  }
});

test('personal-state: clearing the last field and clearing one of two fields persists', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD);
  assert.equal((await createNoteDelta(h, admin, makeNote({ id: 'clr' }))).statusCode, 200);
  const patch = (body: unknown) => h.app.inject({ method: 'POST', url: '/api/v1/notes/personal-state', headers: headers(admin), payload: body as any });
  // One of two fields cleared.
  assert.equal((await patch({ patches: [{ noteId: 'clr', fields: { pinned: true, color: '#111111' } }] })).statusCode, 200);
  const oneCleared = await patch({ patches: [{ noteId: 'clr', fields: { pinned: null } }] });
  assert.equal(oneCleared.statusCode, 200, oneCleared.body);
  let loaded = (await getNotes(h, admin)).notes.find(note => note.id === 'clr')!;
  assert.equal('pinned' in loaded, false, 'cleared field must not be returned');
  assert.equal(loaded.color, '#111111');
  assert.equal(loaded.version, 3);
  // Clearing the last remaining field removes the state row but still bumps the note version.
  const lastCleared = await patch({ patches: [{ noteId: 'clr', fields: { color: null } }] });
  assert.equal(lastCleared.statusCode, 200, lastCleared.body);
  assert.deepEqual(lastCleared.json().value, { versions: [{ noteId: 'clr', version: 4 }] });
  loaded = (await getNotes(h, admin)).notes.find(note => note.id === 'clr')!;
  assert.equal('color' in loaded, false, 'last cleared field must not be returned');
  assert.equal(loaded.version, 4);
  const rows = await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM note_user_states WHERE note_id='clr'");
  assert.equal(rows.rows[0].n, '0', 'empty state row removed');
  // A subsequent patch can re-create personal state based on the bumped version.
  const recreated = await patch({ patches: [{ noteId: 'clr', fields: { isFavorite: true }, expectedVersion: 4 }] });
  assert.equal(recreated.statusCode, 200, recreated.body);
  assert.deepEqual(recreated.json().value, { versions: [{ noteId: 'clr', version: 5 }] });
  assert.equal((await getNotes(h, admin)).notes.find(note => note.id === 'clr')!.isFavorite, true);
});

test('personal-state and delta validate personal fields; invalid flowStructure is 422 and never poisons GET /notes', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD);
  assert.equal((await createNoteDelta(h, admin, makeNote({ id: 'val' }))).statusCode, 200);
  const patch = (fields: Record<string, unknown>) => h.app.inject({ method: 'POST', url: '/api/v1/notes/personal-state', headers: headers(admin), payload: { patches: [{ noteId: 'val', fields }] } });
  // Invalid argumentFlowStructures → 422 validation_failed (no 500 on later GET).
  const badFlow = await patch({ argumentFlowStructures: { d1: { version: 2, nodes: [] } } });
  assert.equal(badFlow.statusCode, 422);
  assert.equal(badFlow.json().error.code, 'validation_failed');
  assert.equal(badFlow.json().error.details.issues[0].path, 'patches[0].fields.argumentFlowStructures.d1');
  // Valid flow structure accepted and merged back on GET.
  const validFlow = { version: 1, nodes: [{ id: 'n1', role: 'claim', text: '结论', rawQuote: '原文' }], arguments: [], relations: [], unresolved: [] };
  const okFlow = await patch({ argumentFlowStructures: { d1: validFlow } });
  assert.equal(okFlow.statusCode, 200, okFlow.body);
  // Stored as private state; GET /notes stays healthy (flow structures are only projected onto matching argumentDocs).
  const storedFlow = await h.db.query<{ data: Record<string, any> }>("SELECT data FROM note_user_states WHERE note_id='val'");
  assert.deepEqual(storedFlow.rows[0].data.argumentFlowStructures.d1, validFlow);
  assert.equal((await h.app.inject({ method: 'GET', url: '/api/v1/notes', headers: { cookie: admin.cookie } })).statusCode, 200);
  // Field type errors.
  for (const fields of [
    { pinned: 'yes' }, { isFavorite: 1 }, { color: 123 }, { questions: 'bad' }, { questions: [1] },
    { learningReviewRecords: {} }, { textbookReadingState: { revisionId: '', lastReadAt: 'x' } },
    { learningContentMigration: 'bad' }, { dsrState: { reviewCount: 'many' } }, { communityImport: { accountId: 1 } },
    { progressiveProgress: { version: 2, pageId: 'C1', completedPageIds: [], updatedAt: new Date().toISOString() } },
    { progressiveProgress: { version: 1, pageId: '', completedPageIds: [], updatedAt: new Date().toISOString() } },
  ]) {
    const res = await patch(fields as Record<string, unknown>);
    assert.equal(res.statusCode, 422, JSON.stringify(fields));
    assert.equal(res.json().error.code, 'validation_failed');
  }
  // Delta with invalid personal field or invalid argumentDocs flowStructure → 422, nothing written.
  const current = (await getNotes(h, admin)).notes.find(note => note.id === 'val')!;
  const badDeltaFlow = await sendDelta(h, admin, {
    baseVersions: { val: current.version },
    upserts: [{ note: { ...current, argumentDocs: [{ doc_id: 'd1', nodes: [], edges: [], flowStructure: { version: 3 } }] }, before: current }],
    removed: [],
  });
  assert.equal(badDeltaFlow.statusCode, 422);
  assert.equal(badDeltaFlow.json().error.code, 'validation_failed');
  assert.ok(badDeltaFlow.json().error.details.issues.some((issue: { path: string }) => issue.path.includes('argumentDocs[0].flowStructure')));
  const badDeltaPersonal = await sendDelta(h, admin, {
    baseVersions: { val: current.version },
    upserts: [{ note: { ...current, pinned: 'not-boolean' }, before: current }],
    removed: [],
  });
  assert.equal(badDeltaPersonal.statusCode, 422);
  assert.equal((await getNotes(h, admin)).notes.find(note => note.id === 'val')!.version, current.version, 'rejected delta wrote nothing');
  // Defensive read: corrupt stored flowStructure directly in DB must not break GET /notes for the whole workspace.
  await h.db.query(`UPDATE note_user_states SET data = '{"argumentFlowStructures":{"broken":{"version":99}}}'::jsonb WHERE note_id='val'`);
  await h.db.query(`UPDATE notes SET data = jsonb_set(data, '{argumentDocs}', '[{"doc_id":"x","nodes":[],"edges":[]}]'::jsonb) WHERE id='val'`);
  const stillWorks = await h.app.inject({ method: 'GET', url: '/api/v1/notes', headers: { cookie: admin.cookie } });
  assert.equal(stillWorks.statusCode, 200, stillWorks.body);
  assert.equal(stillWorks.json().value.notes.length, 1);
  assert.equal(stillWorks.json().value.notes[0].argumentFlowStructures, undefined, 'invalid stored flow skipped on read');
});

test('delta input shape validation: bad note fields and excessive JSON depth return 422 without 500', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD);
  const base = makeNote({ id: 'shape' });
  const cases: Array<[string, Record<string, unknown>]> = [
    ['bad textbook', { ...base, textbook: { schemaVersion: 2 } }],
    ['bad reading state', { ...base, textbookReadingState: { revisionId: 'r', lastReadAt: 'nope' } }],
    ['bad tags', { ...base, tags: ['ok', 1] }],
    ['bad links', { ...base, links: 'not-array' }],
    ['bad dueDates', { ...base, dueDates: [{ id: 't', taskText: 'x', dueDate: 'bad', completed: false, priority: 'high' }] }],
    ['bad parentId', { ...base, parentId: '../x' }],
    ['bad timestamps', { ...base, createdAt: 'not-a-date' }],
    ['bad noteType', { ...base, noteType: 'other' }],
    ['resources not objects', { ...base, resources: ['x'] }],
    ['referenceSources not array', { ...base, referenceSources: 'x' }],
  ];
  for (const [label, note] of cases) {
    const res = await sendDelta(h, admin, { baseVersions: { shape: null }, upserts: [{ note, before: null }], removed: [] });
    assert.equal(res.statusCode, 422, `${label}: ${res.statusCode} ${res.body}`);
    assert.equal(res.json().error.code, 'validation_failed', label);
    assert.ok(res.json().error.details.issues.length > 0, label);
  }
  assert.equal((await getNotes(h, admin)).notes.length, 0, 'no invalid note was written');
  // Excessive nesting (depth 200) returns 422 validation_failed instead of 500.
  let deep: Record<string, unknown> = { leaf: true };
  for (let i = 0; i < 200; i += 1) deep = { next: deep };
  const deepRes = await sendDelta(h, admin, { baseVersions: { shape: null }, upserts: [{ note: { ...base, legacyNested: deep }, before: null }], removed: [] });
  assert.ok([400, 422].includes(deepRes.statusCode), String(deepRes.statusCode));
  assert.equal(deepRes.json().error.code, deepRes.statusCode === 422 ? 'validation_failed' : 'invalid_request');
  // Deep nesting on import preview also rejected cleanly.
  const deepImport = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/preview', headers: headers(admin), payload: [{ ...base, legacyNested: deep, dueDates: [] }] as any });
  assert.ok([400, 422].includes(deepImport.statusCode), String(deepImport.statusCode));
  // IVF: verify a second valid delta still works.
  const ok = await createNoteDelta(h, admin, makeNote({ id: 'shape' }));
  assert.equal(ok.statusCode, 200, ok.body);
});

test('concurrency: restore replace and delta update serialize; restore missing and delta create serialize', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD);
  // Seed a note (v1) and prepare a backup replacement for the same id.
  const original = makeNote({ id: 'race-1', title: '原始', content: '原始正文' });
  assert.equal((await createNoteDelta(h, admin, original)).statusCode, 200);
  const live = (await getNotes(h, admin)).notes.find(note => note.id === 'race-1')!;
  const backupNotes = [makeNote({ id: 'race-1', title: '备份标题', content: '备份正文', updatedAt: '2026-01-10T00:00:00.000Z' })];
  // Run a delta update (base v1) and a restore replace (expected v1 baseline) concurrently.
  const deltaReq = sendDelta(h, admin, {
    baseVersions: { 'race-1': 1 },
    upserts: [{ note: { ...live, title: '增量更新', content: '增量正文', updatedAt: '2026-01-09T00:00:00.000Z', version: undefined }, before: live }],
    removed: [],
  });
  const restoreReq = h.app.inject({
    method: 'POST', url: '/api/v1/notes/import/restore',
    headers: headers(admin, { 'idempotency-key': idemKey('race-restore') }),
    payload: { notes: backupNotes, mode: 'replace', expected: [live] },
  });
  const [deltaRes, restoreRes] = await Promise.all([deltaReq, restoreReq]);
  // Exactly one wins; the other sees the changed baseline (409 or success based on order) — never a 500 or lost row.
  assert.ok([200, 409].includes(deltaRes.statusCode), `delta ${deltaRes.statusCode}: ${deltaRes.body}`);
  assert.ok([200, 409].includes(restoreRes.statusCode), `restore ${restoreRes.statusCode}: ${restoreRes.body}`);
  assert.ok(deltaRes.statusCode === 409 || restoreRes.statusCode === 409, 'concurrent writers must not both succeed');
  const after = (await getNotes(h, admin)).notes.find(note => note.id === 'race-1')!;
  assert.equal(after.version, 2);
  assert.ok(['增量更新', '备份标题'].includes(after.title));

  // Concurrent delta create + restore missing for the same new id: exactly one creates, other conflicts/409 or skips.
  const newId = 'race-new';
  const newNote = makeNote({ id: newId, title: '新建', content: '新建正文', createdAt: '2026-01-11T00:00:00.000Z', updatedAt: '2026-01-11T00:00:00.000Z' });
  const createDelta = sendDelta(h, admin, { baseVersions: { [newId]: null }, upserts: [{ note: newNote, before: null }], removed: [] });
  const restoreMissing = h.app.inject({
    method: 'POST', url: '/api/v1/notes/import/restore',
    headers: headers(admin, { 'idempotency-key': idemKey('race-missing') }),
    payload: { notes: [makeNote({ id: newId, title: '导入新建', content: '导入正文' })], mode: 'missing' },
  });
  const [createRes, missingRes] = await Promise.all([createDelta, restoreMissing]);
  assert.ok([200, 409].includes(createRes.statusCode), `delta ${createRes.statusCode}: ${createRes.body}`);
  assert.equal(missingRes.statusCode, 200, missingRes.body);
  const afterNew = (await getNotes(h, admin)).notes.filter(note => note.id === newId);
  assert.equal(afterNew.length, 1);
  if (createRes.statusCode === 200) {
    assert.deepEqual(missingRes.json().value, { added: 0, replaced: 0, skipped: 1 });
  } else {
    assert.equal(createRes.json().error.code, 'version_conflict');
    assert.deepEqual(missingRes.json().value, { added: 1, replaced: 0, skipped: 0 });
  }
});

test('delta with very deep JSON nesting (5000 levels) returns 422/400, never 500, before idempotency fingerprinting', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD);
  // Build a raw JSON string with 5000 nested objects inside an unknown legacy field (avoid JSON.stringify stack issues by string concatenation).
  const depth = 5000;
  const nested = '{"a":'.repeat(depth) + '1' + '}'.repeat(depth);
  const note = makeNote({ id: 'deep' });
  const baseJson = JSON.stringify({ baseVersions: { deep: null }, upserts: [{ note, before: null }], removed: [] });
  const marker = '"__LEGACY_MARKER__"';
  const payload = baseJson.replace('"id":"deep"', `"id":"deep","legacyNested":${marker}`).replace(marker, nested);
  const res = await h.app.inject({
    method: 'POST', url: '/api/v1/notes/delta',
    headers: headers(admin, { 'idempotency-key': idemKey('deep-delta') }), payload,
  });
  assert.ok([400, 422].includes(res.statusCode), `expected 400/422, got ${res.statusCode}: ${res.body.slice(0, 200)}`);
  assert.ok(['validation_failed', 'invalid_request'].includes(res.json().error.code), res.body.slice(0, 200));
  // Same for import preview/restore (raw deep JSON).
  const importPayload = '[' + JSON.stringify({ ...note, id: 'deep-imp' }).replace('"updatedAt":"2026-01-02T00:00:00.000Z"', `"updatedAt":"2026-01-02T00:00:00.000Z","legacyNested":${nested}`) + ']';
  const preview = await h.app.inject({ method: 'POST', url: '/api/v1/notes/import/preview', headers: headers(admin), payload: importPayload });
  assert.ok([400, 422].includes(preview.statusCode), `preview ${preview.statusCode}: ${preview.body.slice(0, 200)}`);
  const restore = await h.app.inject({
    method: 'POST', url: '/api/v1/notes/import/restore',
    headers: headers(admin, { 'idempotency-key': idemKey('deep-restore') }),
    payload: `{"mode":"missing","notes":${importPayload}}`,
  });
  assert.ok([400, 422].includes(restore.statusCode), `restore ${restore.statusCode}: ${restore.body.slice(0, 200)}`);
  // Workspace still healthy afterwards and not polluted by deep payloads.
  const after = await h.app.inject({ method: 'GET', url: '/api/v1/notes', headers: { cookie: admin.cookie } });
  assert.equal(after.statusCode, 200);
  assert.equal(after.json().value.notes.length, 0);
});
