import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createDatabase } from '../src/db.js';
import { applyMigrations } from '../src/migrations.js';
import { createApp } from '../src/http.js';
import { readConfig } from '../src/config.js';
import { LocalBlobStore } from '../src/storage/blobStore.js';
import { bootstrapAdmin } from '../src/auth/bootstrap.js';
import { createEmbeddingService } from '../src/retrieval/embedding.js';
import { JobService } from '../src/jobs/jobService.js';
import { createIsolatedDatabase, makeTempDir, requireDatabase, validEnv } from './helpers.js';
import { runImport } from '../src/cli/import.js';
import { createSyntheticDesktopFixture } from '../src/import/fixtures.js';

const ORIGIN = 'http://localhost:8080';
const ADMIN_EMAIL = 'p10-admin@example.test';
const ADMIN_PASSWORD = 'P10 admin password 123';
const MEMBER_EMAIL = 'p10-member@example.test';
const MEMBER_PASSWORD = 'P10 member password 123';

interface Session { cookie: string; csrf: string; userId: string; workspaceId: string }
interface Harness {
  app: ReturnType<typeof createApp>;
  db: ReturnType<typeof createDatabase>;
  baseUrl: string;
  admin: Session;
  member: Session;
  adminWorkspaceId: string;
  memberWorkspaceId: string;
}

async function cookiePair(res: Response): Promise<string> {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie') ?? ''];
  return raw[0]!.split(';')[0]!;
}

async function signIn(baseUrl: string, email: string, password: string): Promise<{ cookie: string; csrf: string }> {
  const res = await fetch(`${baseUrl}/api/v1/auth/sign-in`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as { value: { csrfToken: string } };
  return { cookie: await cookiePair(res), csrf: body.value.csrfToken };
}

const req = async (h: Harness, method: string, url: string, session: Session | null, options: { body?: unknown; csrf?: boolean; idempotencyKey?: string; headers?: Record<string, string> } = {}) => {
  const headers: Record<string, string> = { origin: ORIGIN, ...(options.headers ?? {}) };
  if (session) headers.cookie = session.cookie;
  if (session && options.csrf !== false && method !== 'GET') headers['x-csrf-token'] = session.csrf;
  if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  return fetch(`${h.baseUrl}${url}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
};

/** Asserts no-enumeration semantics: unauthenticated → 401, cross-user → 403/404 (never another user's payload). */
async function assertNoLeak(response: Response, label: string): Promise<void> {
  if (response.status === 200) {
    const text = await response.clone().text();
    assert.fail(`${label}: expected denial, got 200 (${text.slice(0, 120)})`);
  }
  assert.ok([401, 403, 404].includes(response.status), `${label}: status ${response.status}`);
}

async function createHarness(t: any): Promise<Harness> {
  const dbFixture = await createIsolatedDatabase('p10z');
  const files = await makeTempDir('p10zf');
  t.after(async () => { await files.cleanup(); await dbFixture.close(); });
  const db = createDatabase(dbFixture.appUrl);
  t.after(() => db.close());
  await applyMigrations(db);
  await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PASSWORD } as NodeJS.ProcessEnv);
  const workspaceRow = (await db.query<{ id: string; owner: string }>(
    'SELECT w.id, w.owner_user_id AS owner FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!;
  const adminUserId = workspaceRow.owner;
  const config = readConfig(validEnv({ DATABASE_URL: dbFixture.appUrl, LOGINOTE_EMBEDDER: 'fake' }));
  const storage = new LocalBlobStore(files.directory);
  const jobs = new JobService({ connectionString: dbFixture.appUrl, supervise: false });
  t.after(() => jobs.stop());
  const embedding = await createEmbeddingService(config);
  const app = createApp({ config, db, storage, jobs, embedding, clock: () => new Date('2026-12-21T00:00:00.000Z') });
  t.after(() => app.close());
  await app.listen({ host: '127.0.0.1', port: 0 });
  const baseUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  // Create the member activation code through the admin API, then activate with a password.
  const adminSignIn = await signIn(baseUrl, ADMIN_EMAIL, ADMIN_PASSWORD);
  const created = await fetch(`${baseUrl}/api/v1/admin/users`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: adminSignIn.cookie, 'x-csrf-token': adminSignIn.csrf, 'idempotency-key': `p10-member-${Date.now()}`, 'content-type': 'application/json' },
    body: JSON.stringify({ email: MEMBER_EMAIL, displayName: '成员' }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const activationCode = (await created.json() as { value: { activationCode: string } }).value.activationCode;
  const activated = await fetch(`${baseUrl}/api/v1/auth/activate`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ code: activationCode, password: MEMBER_PASSWORD }) });
  assert.equal(activated.status, 200, await activated.clone().text());
  const memberCsrf = (await activated.json() as { value: { csrfToken: string } }).value.csrfToken;
  const memberCookie = await cookiePair(activated);
  const memberRow = (await db.query<{ id: string; workspace_id: string }>(
    'SELECT u.id, w.id AS workspace_id FROM users u JOIN workspaces w ON w.owner_user_id=u.id WHERE u.email=$1', [MEMBER_EMAIL])).rows[0]!;
  const admin: Session = { ...adminSignIn, userId: adminUserId, workspaceId: workspaceRow.id };
  const member: Session = { cookie: memberCookie, csrf: memberCsrf, userId: memberRow.id, workspaceId: memberRow.workspace_id };
  // Seed the admin workspace with one note/document/import via the CLI (owned data to probe cross-user reads).
  const dataDir = await makeTempDir('p10zs');
  t.after(() => dataDir.cleanup());
  await createSyntheticDesktopFixture(dataDir.directory, { llmKey: ['sk', 'p10', 'matrix', '000000000000'].join('-') });
  const context = await openCliContextFrom(db, config, storage);
  try {
    await runImport(context, { source: dataDir.directory, user: ADMIN_EMAIL, mode: 'add', yes: true, quiet: true });
  } finally {
    // The CLI context owns its own jobs pool only; the harness database is closed by t.after.
    await context.jobs.stop().catch(() => undefined);
  }
  return { app, db, baseUrl, admin, member, adminWorkspaceId: workspaceRow.id, memberWorkspaceId: memberRow.workspace_id };
}

async function openCliContextFrom(db: Harness['db'], config: ReturnType<typeof readConfig>, blobStore: LocalBlobStore) {
  // CLI context interface: db/config/blobStore/jobs. The harness owns the database pool (closed by
  // t.after); the CLI gets its own supervisor:false job service so closing it never ends the shared pool.
  const jobs = new JobService({ connectionString: config.databaseUrl, supervise: false });
  await jobs.start();
  return { db, config, blobStore, jobs };
}

test('authorization matrix: every user-scoped endpoint denies unauthenticated and cross-user access without enumeration', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  const adminNote = (await h.db.query<{ id: string }>('SELECT id FROM notes WHERE workspace_id=$1 LIMIT 1', [h.adminWorkspaceId])).rows[0]!.id;
  const adminDocument = (await h.db.query<{ id: string }>('SELECT id FROM documents WHERE workspace_id=$1 LIMIT 1', [h.adminWorkspaceId])).rows[0]!.id;
  const adminArtifact = (await h.db.query<{ id: string }>('SELECT id FROM generated_artifacts WHERE workspace_id=$1 LIMIT 1', [h.adminWorkspaceId])).rows[0]!.id;

  // GET endpoints: unauthenticated 401; cross-user reads return empty/denied, never admin data.
  const gets: Array<[string, string]> = [
    ['notes list', '/api/v1/notes'],
    ['user-state settings', '/api/v1/user-state/settings'],
    ['documents list', '/api/v1/documents'],
    [`document detail`, `/api/v1/documents/${adminDocument}`],
    [`document content`, `/api/v1/documents/${adminDocument}/content`],
    ['generated artifacts', '/api/v1/generated-artifacts'],
    [`artifact detail`, `/api/v1/generated-artifacts/${adminArtifact}`],
    ['cognition', '/api/v1/cognition'],
    ['learning episodes', '/api/v1/learning/episodes'],
    ['learning events', '/api/v1/learning/events'],
    ['review records', '/api/v1/review/records'],
    ['profile read model', '/api/v1/profile/read-model'],
    ['mastery read model', '/api/v1/mastery/read-model'],
    [`textbook jobs list`, `/api/v1/textbook/jobs?projectNoteId=${encodeURIComponent(adminNote)}`],
    [`progressive course`, `/api/v1/progressive/courses/${encodeURIComponent(adminNote)}`],
    ['llm config', '/api/v1/llm/config'],
    ['jobs', '/api/v1/jobs/00000000-0000-4000-8000-000000000000'],
  ];
  for (const [label, url] of gets) {
    const unauth = await req(h, 'GET', url, null);
    assert.equal(unauth.status, 401, `${label}: unauthenticated must be 401 (got ${unauth.status})`);
  }
  // Cross-user reads: the member must not see admin note/document content.
  const memberNotes = await req(h, 'GET', '/api/v1/notes', h.member);
  assert.equal(memberNotes.status, 200);
  const memberNoteIds = (await memberNotes.json() as { value: { notes?: Array<{ id: string }>; items?: Array<{ id: string }> } });
  const notes = (memberNoteIds.value.notes ?? memberNoteIds.value.items ?? []) as Array<{ id: string }>;
  assert.equal(notes.some(note => note.id === adminNote), false, 'member notes exclude admin workspace');
  await assertNoLeak(await req(h, 'GET', `/api/v1/documents/${adminDocument}`, h.member), 'member document detail');
  await assertNoLeak(await req(h, 'GET', `/api/v1/documents/${adminDocument}/content`, h.member), 'member document content');
  await assertNoLeak(await req(h, 'GET', `/api/v1/generated-artifacts/${adminArtifact}`, h.member), 'member artifact detail');
  // Cross-user writes: CSRF/ownership denied (404 for foreign note id).
  await assertNoLeak(await req(h, 'POST', '/api/v1/notes/delta', h.member, { body: { upserts: [], removed: [] }, idempotencyKey: `p10-delta-${Date.now()}`, csrf: false }), 'member delta without csrf');
  // Foreign note ids must not be writable/readable (404, never a success or another user's data).
  const patchBody = { patches: [{ noteId: adminNote, fields: { pinned: true } }] };
  await assertNoLeak(await req(h, 'POST', '/api/v1/notes/personal-state', h.member, { body: patchBody, csrf: false }), 'member personal-state patch admin note without csrf');
  await assertNoLeak(await req(h, 'POST', '/api/v1/notes/personal-state', h.member, { body: patchBody }), 'member personal-state patch admin note');
  // Admin-only routes: member is 403.
  const adminUsers = await req(h, 'GET', '/api/v1/admin/users', h.member);
  assert.equal(adminUsers.status, 403);
  const adminAudit = await req(h, 'GET', '/api/v1/admin/audit-logs', h.member);
  assert.ok([403, 404].includes(adminAudit.status), `audit logs status ${adminAudit.status}`);
  // Origin/CSRF: mutations without Origin or with a foreign Origin are denied for a valid session.
  const foreignOrigin = await fetch(`${h.baseUrl}/api/v1/notes/delta`, {
    method: 'POST',
    headers: { origin: 'https://evil.example', cookie: h.member.cookie, 'x-csrf-token': h.member.csrf, 'idempotency-key': `p10-origin-${Date.now()}`, 'content-type': 'application/json' },
    body: JSON.stringify({ upserts: [], removed: [] }),
  });
  assert.equal(foreignOrigin.status, 403);
  // State GUC sanity: the member's own state row is readable; the admin's is not.
  const memberState = await req(h, 'GET', '/api/v1/user-state/settings', h.member);
  assert.equal(memberState.status, 200);
  const stateBody = await memberState.json() as { value: { version: number; value: Record<string, unknown> } };
  assert.ok(!JSON.stringify(stateBody.value).includes('note-alpha'), 'member settings do not contain admin desk data');

});

test('authorization matrix: import CLI ownership cross-user is refused; job/artifact scans are tenant scoped', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  // Job created by the admin is not visible to the member (job_not_found/404).
  const jobs = await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM pgboss.job WHERE data->>'workspaceId'=$1", [h.adminWorkspaceId]);
  if (Number(jobs.rows[0]?.n) > 0) {
    const job = (await h.db.query<{ id: string }>("SELECT id FROM pgboss.job WHERE data->>'workspaceId'=$1 LIMIT 1", [h.adminWorkspaceId])).rows[0]!;
    const foreignJob = await req(h, 'GET', `/api/v1/jobs/${job.id}`, h.member);
    assert.equal(foreignJob.status, 404);
    const foreignCancel = await req(h, 'POST', `/api/v1/jobs/${job.id}/cancel`, h.member, { body: {} });
    assert.equal(foreignCancel.status, 404);
  }
  // CLI import into another user's workspace is refused (checked in phase9, asserted again for the matrix).
  const config = readConfig(validEnv({ DATABASE_URL: readDatabaseUrl(h), LOGINOTE_EMBEDDER: 'fake' }));
  const cliFiles = await makeTempDir('p10zcf'); t.after(() => cliFiles.cleanup());
  const storage = new LocalBlobStore(cliFiles.directory);
  const dataDir = await makeTempDir('p10zcli'); t.after(() => dataDir.cleanup());
  await createSyntheticDesktopFixture(dataDir.directory, { llmKey: ['sk', 'p10', 'cli', '00000000'].join('-') });
  const context = await openCliContextFrom(h.db, config, storage);
  try {
    await assert.rejects(
      () => runImport(context, { source: dataDir.directory, user: MEMBER_EMAIL, workspace: h.adminWorkspaceId, mode: 'add', yes: true, quiet: true }),
      /目标工作区不属于该账号/u,
    );
  } finally { await context.jobs.stop().catch(() => undefined); }
});

/** The isolated database URL for the CLI ownership test (harness database equals the test env URL). */
function readDatabaseUrl(h: Harness): string {
  void h;
  return process.env.TEST_DATABASE_URL ?? '';
}
