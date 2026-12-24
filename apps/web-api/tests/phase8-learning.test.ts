import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import path from 'node:path';
import { createDatabase, type Database } from '../src/db.js';
import { applyMigrations } from '../src/migrations.js';
import { createApp } from '../src/http.js';
import { readConfig, type ApiConfig } from '../src/config.js';
import { LocalBlobStore } from '../src/storage/blobStore.js';
import { bootstrapAdmin } from '../src/auth/bootstrap.js';
import { getNoteForTextbook } from '../src/textbook/noteWriteBack.js';
import { createIsolatedDatabase, makeTempDir, requireDatabase, validEnv } from './helpers.js';

const ORIGIN = 'http://localhost:8080';
const ADMIN_EMAIL = 'admin@example.test';
const ADMIN_PASSWORD = 'Admin bootstrap password 123';
const FAKE_KEY = 'test-provider-credential-value-learning';

interface FakeScript { chunks?: string[]; usage?: { input: number; output: number } | null; delayMs?: number; hang?: boolean; status?: number; }

/** Fake OpenAI-compatible upstream (SSE) for Phase 8 workflow tests. */
class FakeLlm {
  private server!: http.Server;
  port = 0;
  requests: Array<{ body: any; aborted: boolean; path: string }> = [];
  private queue: FakeScript[] = [];
  private active = new Set<http.ServerResponse>();
  async start(): Promise<void> {
    this.server = http.createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', () => resolve()));
    this.port = (this.server.address() as { port: number }).port;
  }
  async stop(): Promise<void> {
    for (const res of this.active) res.destroy();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
  baseUrl(prefix = '/openai'): string { return `http://127.0.0.1:${this.port}${prefix}`; }
  script(scripts: FakeScript[]): void { this.queue = [...scripts]; }
  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    let body: any = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
    const record = { body, aborted: false, path: req.url || '' };
    this.requests.push(record);
    const script = this.queue.shift() ?? {};
    res.on('close', () => { if (!res.writableEnded) record.aborted = true; });
    if (script.status && script.status >= 400) {
      res.writeHead(script.status, { 'Content-Type': 'application/json' });
      res.end('{"error":"upstream"}');
      return;
    }
    const contentChunks = script.chunks ?? ['{}'];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    this.active.add(res);
    const write = (s: string): void => { if (!res.writableEnded && !res.destroyed) res.write(s); };
    try {
      for (const chunk of contentChunks) {
        if (script.delayMs) await new Promise(resolve => setTimeout(resolve, script.delayMs));
        if (record.aborted || res.destroyed) return;
        write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: chunk } }], model: 'fake-model' })}\n\n`);
      }
      if (script.hang) { await this.waitAbort(req, res); return; }
      const usage = script.usage === undefined ? { input: 100, output: 50 } : script.usage;
      write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...(usage ? { usage: { prompt_tokens: usage.input, completion_tokens: usage.output } } : {}), model: 'fake-model' })}\n\n`);
      write('data: [DONE]\n\n');
    } finally {
      this.active.delete(res);
      if (!res.writableEnded && !res.destroyed) res.end();
    }
  }
  private waitAbort(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    return new Promise(resolve => {
      const done = (): void => { resolve(); try { res.destroy(); } catch { /* ignore */ } };
      req.once('aborted', done); res.once('close', done);
      const timer = setTimeout(done, 20_000); timer.unref?.();
    });
  }
}

interface H8 {
  app: ReturnType<typeof createApp>;
  db: Database;
  config: ApiConfig;
  storage: LocalBlobStore;
  baseUrl: string;
  logs: Array<Record<string, unknown>>;
}

async function createHarness(t: any, options: { llmEnv?: Record<string, string> } = {}): Promise<H8> {
  const dbFixture = await createIsolatedDatabase('p8');
  const fixture = await makeTempDir('p8files');
  t.after(async () => { await fixture.cleanup(); await dbFixture.close(); });
  const db = createDatabase(dbFixture.appUrl);
  t.after(() => db.close());
  await applyMigrations(db);
  const config = readConfig(validEnv({ DATABASE_URL: dbFixture.appUrl, LOGINOTE_EMBEDDER: 'fake', ...(options.llmEnv ?? {}) }));
  const storage = new LocalBlobStore(path.join(fixture.directory, 'files'));
  const logs: Array<Record<string, unknown>> = [];
  const app = createApp({
    config, db, storage, log: entry => logs.push(entry as unknown as Record<string, unknown>),
    clock: () => new Date('2026-12-21T00:00:00.000Z'), jobEventsPollMs: 25, jobEventsHeartbeatMs: 40, keepAliveTimeoutMs: 60_000,
  });
  t.after(() => app.close());
  await app.listen({ host: '127.0.0.1', port: 0 });
  const baseUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  return { app, db, config, storage, baseUrl, logs };
}

function cookiePair(res: Response): string {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie') ?? ''];
  return raw[0].split(';')[0];
}
async function signIn(h: H8, email: string, password: string): Promise<{ cookie: string; csrf: string }> {
  const res = await fetch(`${h.baseUrl}/api/v1/auth/sign-in`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal(res.status, 200, await res.clone().text());
  return { cookie: cookiePair(res), csrf: (await res.json() as any).value.csrfToken };
}
async function bootstrapAdminAccount(h: H8) {
  const result = await bootstrapAdmin(h.db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PASSWORD });
  assert.equal(result.status, 'created');
  return signIn(h, ADMIN_EMAIL, ADMIN_PASSWORD);
}
async function createMemberSession(h: H8, admin: { cookie: string; csrf: string }, email: string, password: string) {
  const res = await fetch(`${h.baseUrl}/api/v1/admin/users`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': `p8-member-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ email, displayName: email.split('@')[0] }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  const created = await res.json() as any;
  const act = await fetch(`${h.baseUrl}/api/v1/auth/activate`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ code: created.value.activationCode, password }) });
  assert.equal(act.status, 200, await act.clone().text());
  return { cookie: cookiePair(act), csrf: (await act.json() as any).value.csrfToken };
}
let counter = 0;
function idemKey(prefix = 'p8'): string { counter += 1; return `${prefix}-${Date.now()}-${counter}-key`; }
function makeNote(overrides: Record<string, unknown> = {}) {
  return {
    id: 'note-1', title: '学习笔记', content: '知识点正文内容。', noteType: 'knowledge',
    tags: [], links: [], backlinks: [], dueDates: [],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}
async function createNote(h: H8, actor: { cookie: string; csrf: string }, note: Record<string, unknown>, key = idemKey('note')): Promise<void> {
  const res = await fetch(`${h.baseUrl}/api/v1/notes/delta`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'idempotency-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ baseVersions: { [note.id as string]: null }, upserts: [{ note, before: null }], removed: [] }),
  });
  assert.equal(res.status, 200, await res.clone().text());
}
function headers(actor: { cookie: string; csrf: string }, key?: string): Record<string, string> {
  return { origin: ORIGIN, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) };
}
async function putState(h: H8, actor: { cookie: string; csrf: string }, kind: string, value: unknown, expectedVersion: number | null): Promise<Response> {
  return fetch(`${h.baseUrl}/api/v1/user-state/${kind}`, { method: 'PUT', headers: headers(actor), body: JSON.stringify({ value, expectedVersion }) });
}
function llmEnv(fake: FakeLlm): Record<string, string> {
  return {
    LLM_PROVIDERS: 'openai', LLM_DEFAULT_PROVIDER: 'openai',
    LLM_OPENAI_TYPE: 'openai-compatible', LLM_OPENAI_BASE_URL: fake.baseUrl(), LLM_OPENAI_API_KEY: FAKE_KEY,
    LLM_OPENAI_MODELS: 'fake-model', LLM_OPENAI_DEFAULT_MODEL: 'fake-model',
    LLM_USER_MONTHLY_TOKEN_QUOTA: '0',
  };
}

const QUICK_CARD = JSON.stringify({ protocol: 'quick-check-card-v2', questions: [
  { id: 'Q1', type: 'application', prompt: '解释导数与变化率的关系。', design: { operation: '解释', scenario: '函数图像', focus: '瞬时变化率', requiredDetail: '给出导数定义' }, criterionIds: ['concept'], referenceIds: ['doc-1'], privateAnswer: { explanation: '导数描述瞬时变化率。', referenceQuotes: [{ referenceId: 'doc-1', quote: '导数描述瞬时变化率。' }] } },
  { id: 'Q2', type: 'choice', prompt: '下列哪项描述导数？', design: { operation: '辨别', scenario: '选择题', focus: '导数含义', requiredDetail: '选择正确选项' }, criterionIds: ['concept'], referenceIds: ['doc-1'], options: [{ id: 'A', text: '瞬时变化率' }, { id: 'B', text: '平均速度' }], privateAnswer: { optionId: 'A', explanation: '导数是瞬时变化率。', referenceQuotes: [{ referenceId: 'doc-1', quote: '导数描述瞬时变化率。' }] } },
] });
const EVALUATION = JSON.stringify({ protocol: 'quick-check-evaluation-v3', sessionId: 'quick-check:test', questionEvaluations: [
  { questionId: 'Q1', criteria: [{ id: 'concept', state: 'pass', evidenceQuotes: ['导数是瞬时变化率'], baseline: { scope: '导数定义', applicability: 'applicable', coverage: 'covered', rule: '导数描述瞬时变化率', referenceQuotes: [{ referenceId: 'doc-1', quote: '导数描述瞬时变化率。' }] }, reason: '用户正确复述' }] },
  { questionId: 'Q2', criteria: [{ id: 'concept', state: 'pass', evidenceQuotes: [], baseline: { scope: '导数含义', applicability: 'applicable', coverage: 'covered', rule: '导数是瞬时变化率', referenceQuotes: [{ referenceId: 'doc-1', quote: '导数描述瞬时变化率。' }] }, reason: '选择正确' }], answerKey: { optionId: 'A', explanation: '导数是瞬时变化率。', referenceQuotes: [{ referenceId: 'doc-1', quote: '导数描述瞬时变化率。' }] } },
] });

test('learning events: append idempotency (same id duplicated, concurrent one accepted), payload bounds, cross-user isolation', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  const admin = await bootstrapAdminAccount(h);
  const url = `${h.baseUrl}/api/v1/learning/episodes`;
  const event = { id: 'ep-1', type: 'review_session', occurredAt: '2026-12-21T10:00:00.000Z', payload: { durationMinutes: 20 } };
  const first = await fetch(url, { method: 'POST', headers: headers(admin), body: JSON.stringify({ events: [event] }) });
  assert.equal(first.status, 200, await first.clone().text());
  assert.deepEqual((await first.json()).value, { accepted: ['ep-1'], duplicated: [] });
  const replay = await fetch(url, { method: 'POST', headers: headers(admin), body: JSON.stringify({ events: [event] }) });
  assert.deepEqual((await replay.json()).value, { accepted: [], duplicated: ['ep-1'] });
  // Concurrent same id: exactly one accepted.
  const [a, b] = await Promise.all([
    fetch(url, { method: 'POST', headers: headers(admin), body: JSON.stringify({ events: [{ ...event, id: 'ep-conc' }] }) }),
    fetch(url, { method: 'POST', headers: headers(admin), body: JSON.stringify({ events: [{ ...event, id: 'ep-conc' }] }) }),
  ]);
  const values = [await a.json(), await b.json()];
  assert.equal(values.filter(value => value.value.accepted.length === 1).length, 1);
  assert.equal((await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM learning_episodes WHERE id='ep-conc'")).rows[0].n, '1');
  // Validation: unknown fields, bad ids, duplicate ids in one batch, non-object payload, oversized payload.
  const bads: Array<[string, unknown]> = [
    ['unknown field', { events: [{ ...event, id: 'x1', extra: 1 }] }],
    ['empty id', { events: [{ ...event, id: '' }] }],
    ['bad date', { events: [{ ...event, id: 'x2', occurredAt: 'nope' }] }],
    ['duplicate batch', { events: [{ ...event, id: 'x3' }, { ...event, id: 'x3' }] }],
    ['payload array', { events: [{ ...event, id: 'x4', payload: [1] }] }],
    ['empty batch', { events: [] }],
  ];
  for (const [label, body] of bads) {
    const res = await fetch(url, { method: 'POST', headers: headers(admin), body: JSON.stringify(body) });
    assert.ok([400, 422].includes(res.status), `${label}: ${res.status}`);
  }
  const huge = { events: [{ ...event, id: 'x5', payload: { text: 'x'.repeat(70_000) } }] };
  assert.equal((await fetch(url, { method: 'POST', headers: headers(admin), body: JSON.stringify(huge) })).status, 413);
  // Events endpoint (learning_events) + kind filter listing.
  const eventsRes = await fetch(`${h.baseUrl}/api/v1/learning/events`, { method: 'POST', headers: headers(admin), body: JSON.stringify({ events: [{ id: 'ev-1', type: 'flow_statistics', occurredAt: '2026-12-21T10:00:00.000Z', payload: { flowMinutes: 30 } }] }) });
  assert.equal(eventsRes.status, 200);
  const list = await (await fetch(`${h.baseUrl}/api/v1/learning/events?kind=flow_statistics`, { headers: { cookie: admin.cookie } })).json();
  assert.equal(list.value.events.length, 1);
  assert.equal(list.value.events[0].id, 'ev-1');
  // Unauthenticated/CSRF-less rejected; cross-user cannot see the admin's episode.
  assert.equal((await fetch(url, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ events: [event] }) })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ events: [event] }) })).status, 403);
  const member = await createMemberSession(h, admin, 'learning-member@example.test', 'Member activation password 456');
  const memberList = await (await fetch(`${h.baseUrl}/api/v1/learning/episodes`, { headers: { cookie: member.cookie } })).json();
  assert.equal(memberList.value.episodes.length, 0);
  // Logs never contain payload content.
  const logText = JSON.stringify(h.logs);
  assert.equal(logText.includes('durationMinutes'), false);
});

test('review records: DSR update in the same transaction (rating updates stability/difficulty, duplicates never re-schedule, note version bump, timezone today window)', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  const admin = await bootstrapAdminAccount(h);
  await createNote(h, admin, makeNote({ id: 'kn-dsr', title: '导数知识点' }));
  const post = (body: unknown) => fetch(`${h.baseUrl}/api/v1/review/records`, { method: 'POST', headers: headers(admin), body: JSON.stringify(body) });
  const record = { id: 'rr-1', noteId: 'kn-dsr', occurredAt: '2026-12-21T10:00:00.000Z', kind: 'single_knowledge', payload: { rating: 'good', overallScore: 72, reviewedAt: '2026-12-21T10:00:00.000Z' } };
  const body = { records: [record] };
  const first = await post(body);
  assert.equal(first.status, 200, await first.clone().text());
  const value = (await first.json()).value;
  assert.deepEqual(value.accepted, ['rr-1']);
  assert.deepEqual(value.duplicated, []);
  assert.equal(value.noteStates.length, 1);
  assert.equal(value.noteStates[0].noteId, 'kn-dsr');
  const state = (await h.db.query<{ data: Record<string, any>; version: number }>("SELECT s.data, s.version FROM note_user_states s WHERE s.note_id='kn-dsr'")).rows[0];
  assert.equal(state.data.dsrState.reviewCount, 1);
  assert.equal(state.data.dsrState.lastReviewedAt, '2026-12-21T10:00:00.000Z');
  assert.equal(state.data.dsrState.conceptMastery, 72);
  assert.equal(state.data.dsrState.conceptMasterySamples, 1);
  assert.ok(state.data.dsrState.difficulty >= 1 && state.data.dsrState.difficulty <= 10);
  const noteRow = (await h.db.query<{ version: number }>("SELECT version FROM notes WHERE id='kn-dsr'")).rows[0];
  assert.equal(noteRow.version, 2, 'note version bumped by the DSR transaction');
  // Duplicate submission does not re-schedule (reviewCount stays 1, note version unchanged).
  const replay = await post(body);
  const replayValue = (await replay.json()).value;
  assert.deepEqual(replayValue.accepted, []);
  assert.deepEqual(replayValue.duplicated, ['rr-1']);
  assert.equal(replayValue.noteStates.length, 0);
  const stateAfter = (await h.db.query<{ data: Record<string, any> }>("SELECT data FROM note_user_states WHERE note_id='kn-dsr'")).rows[0];
  assert.equal(stateAfter.data.dsrState.reviewCount, 1);
  assert.equal((await h.db.query<{ version: number }>("SELECT version FROM notes WHERE id='kn-dsr'")).rows[0].version, 2);
  // Second rating 'again' increments wrong counters + stability decays.
  const second = await post({ records: [{ ...record, id: 'rr-2', occurredAt: '2026-12-22T10:00:00.000Z', payload: { rating: 'again', reviewedAt: '2026-12-22T10:00:00.000Z' } }] });
  assert.equal(second.status, 200);
  const finalState = (await h.db.query<{ data: Record<string, any> }>("SELECT data FROM note_user_states WHERE note_id='kn-dsr'")).rows[0];
  assert.equal(finalState.data.dsrState.reviewCount, 2);
  assert.equal(finalState.data.dsrState.consecutiveWrong, 1);
  assert.ok(finalState.data.dsrState.stability <= state.data.dsrState.stability);
  // Unknown note → 404 non-enumerating; nothing written.
  const missing = await post({ records: [{ ...record, id: 'rr-missing', noteId: 'ghost' }] });
  assert.equal(missing.status, 404);
  assert.equal((await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM review_records WHERE id='rr-missing'")).rows[0].n, '0');
  // Cannot bind another user's note (member sees 404).
  const member = await createMemberSession(h, admin, 'dsr-member@example.test', 'Member activation password 456');
  const stolen = await fetch(`${h.baseUrl}/api/v1/review/records`, { method: 'POST', headers: headers(member), body: JSON.stringify({ records: [{ ...record, id: 'rr-steal' }] }) });
  assert.equal(stolen.status, 404);
  // Timezone "today" window: settings timezone affects the read-model asOfDate (Asia/Shanghai vs UTC).
  const settings = (await (await fetch(`${h.baseUrl}/api/v1/user-state/settings`, { headers: { cookie: admin.cookie } })).json()).value;
  assert.equal((await putState(h, admin, 'settings', { ...settings.value, timezone: 'Asia/Shanghai' }, settings.version === 0 ? null : settings.version)).status, 200);
  const mastery = (await (await fetch(`${h.baseUrl}/api/v1/mastery/read-model`, { headers: { cookie: admin.cookie } })).json()).value;
  assert.equal(mastery.timezone, 'Asia/Shanghai');
  assert.equal(mastery.asOfDate, '2026-12-21');
  // Negative-offset zone: America/Los_Angeles "today" is the previous UTC date for 00:00Z.
  const settings2 = (await (await fetch(`${h.baseUrl}/api/v1/user-state/settings`, { headers: { cookie: admin.cookie } })).json()).value;
  assert.equal((await putState(h, admin, 'settings', { ...settings2.value, timezone: 'America/Los_Angeles' }, settings2.version)).status, 200);
  const h2 = await createHarness(t); const admin2 = await bootstrapAdminAccount(h2);
  await putState(h2, admin2, 'settings', { timezone: 'America/Los_Angeles' }, null);
  const laMastery = (await (await fetch(`${h2.baseUrl}/api/v1/mastery/read-model`, { headers: { cookie: admin2.cookie } })).json()).value;
  assert.equal(laMastery.asOfDate, '2026-12-20', '00:00Z is still the previous day in Los Angeles');
  // Review records listing by noteId.
  const listed = await (await fetch(`${h.baseUrl}/api/v1/review/records?noteId=kn-dsr`, { headers: { cookie: admin.cookie } })).json();
  assert.equal(listed.value.records.length, 2);
});

test('cognition: preview writes nothing; confirm applies revision increments; stale digest/revision → 409; idempotent replay; concurrent confirm one winner; cross-workspace', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  const admin = await bootstrapAdminAccount(h);
  const get = () => fetch(`${h.baseUrl}/api/v1/cognition`, { headers: { cookie: admin.cookie } });
  const initial = (await (await get()).json()).value;
  assert.deepEqual(initial.items, []);
  assert.deepEqual(initial.relations, []);
  const change = [{ kind: 'upsert_item', item: { id: 'cog-1', title: '导数', text: '导数描述瞬时变化率。' } }];
  const previewRes = await fetch(`${h.baseUrl}/api/v1/cognition/preview`, { method: 'POST', headers: headers(admin), body: JSON.stringify({ changes: change }) });
  assert.equal(previewRes.status, 200, await previewRes.clone().text());
  const preview = (await previewRes.json()).value;
  assert.equal(preview.candidateDigest.length > 0, true);
  assert.deepEqual(preview.items, []);
  // Preview wrote nothing.
  const afterPreview = (await (await get()).json()).value;
  assert.deepEqual(afterPreview.items, []);
  // Invalid proposal → 422.
  for (const bad of [{ changes: [{ kind: 'upsert_item', item: { id: 'x' } }] }, { changes: [{ kind: 'weird' }] }, { changes: [] }]) {
    const res = await fetch(`${h.baseUrl}/api/v1/cognition/preview`, { method: 'POST', headers: headers(admin), body: JSON.stringify(bad) });
    assert.equal(res.status === 422 || res.status === 400, true, `${JSON.stringify(bad)}: ${res.status}`);
  }
  // Confirm without key → 400 idempotency_required.
  const confirmBody = { candidateDigest: preview.candidateDigest, changes: change, expectedRevisions: preview.revisions };
  const noKey = await fetch(`${h.baseUrl}/api/v1/cognition/confirm`, { method: 'POST', headers: headers(admin), body: JSON.stringify(confirmBody) });
  assert.equal(noKey.status, 400);
  assert.equal((await noKey.json()).error.code, 'idempotency_required');
  const key = idemKey('cog');
  const confirm = await fetch(`${h.baseUrl}/api/v1/cognition/confirm`, { method: 'POST', headers: headers(admin, key), body: JSON.stringify(confirmBody) });
  assert.equal(confirm.status, 200, await confirm.clone().text());
  const confirmed = (await confirm.json()).value;
  assert.equal(confirmed.items.length, 1);
  assert.equal(confirmed.items[0].revision, 1);
  assert.equal((await (await get()).json()).value.items[0].payload.text, '导数描述瞬时变化率。');
  // Idempotent replay: same key returns the stored result without a second write.
  const replay = await fetch(`${h.baseUrl}/api/v1/cognition/confirm`, { method: 'POST', headers: headers(admin, key), body: JSON.stringify(confirmBody) });
  assert.equal(replay.status, 200);
  const replayed = (await replay.json()).value;
  assert.deepEqual(replayed.items.map((item: any) => item.revision), [1], 'replay does not bump revision');
  // Stale digest after a real change → 409.
  const stale = await fetch(`${h.baseUrl}/api/v1/cognition/confirm`, { method: 'POST', headers: headers(admin, idemKey('cog-stale')), body: JSON.stringify({ ...confirmBody, candidateDigest: preview.candidateDigest }) });
  assert.equal(stale.status, 409);
  const staleBody = (await stale.json()).error;
  assert.equal(staleBody.code, 'version_conflict');
  assert.ok(Array.isArray(staleBody.details.conflicts));
  // Update the item with fresh preview/revisions: revision 2.
  const p2 = (await (await fetch(`${h.baseUrl}/api/v1/cognition/preview`, { method: 'POST', headers: headers(admin), body: JSON.stringify({ changes: [{ kind: 'upsert_item', item: { id: 'cog-1', title: '导数', text: '导数描述瞬时变化率（补充）。' } }] }) })).json()).value;
  const upd = await fetch(`${h.baseUrl}/api/v1/cognition/confirm`, { method: 'POST', headers: headers(admin, idemKey('cog-upd')), body: JSON.stringify({ candidateDigest: p2.candidateDigest, changes: p2.changes, expectedRevisions: p2.revisions }) });
  assert.equal(upd.status, 200);
  assert.equal((await upd.json()).value.items[0].revision, 2);
  // Relations: upsert relation referencing item; delete item soft-deletes it.
  const p3 = (await (await fetch(`${h.baseUrl}/api/v1/cognition/preview`, { method: 'POST', headers: headers(admin), body: JSON.stringify({ changes: [{ kind: 'upsert_relation', relation: { id: 'rel-1', sourceId: 'cog-1', targetId: 'cog-1', relation: 'related' } }] }) })).json()).value;
  const rel = await fetch(`${h.baseUrl}/api/v1/cognition/confirm`, { method: 'POST', headers: headers(admin, idemKey('cog-rel')), body: JSON.stringify({ candidateDigest: p3.candidateDigest, changes: p3.changes, expectedRevisions: p3.revisions }) });
  assert.equal(rel.status, 200);
  assert.equal((await rel.json()).value.relations[0].revision, 1);
  // Concurrent confirms with the same key: one accepted result, both return the same stored shape (no double increment).
  const p4 = (await (await fetch(`${h.baseUrl}/api/v1/cognition/preview`, { method: 'POST', headers: headers(admin), body: JSON.stringify({ changes: [{ kind: 'delete_item', id: 'cog-1' }] }) })).json()).value;
  const raceKey = idemKey('cog-race');
  const raceBody = { candidateDigest: p4.candidateDigest, changes: p4.changes, expectedRevisions: p4.revisions };
  const raceHeaders = headers(admin, raceKey);
  const [r1, r2] = await Promise.all([
    fetch(`${h.baseUrl}/api/v1/cognition/confirm`, { method: 'POST', headers: raceHeaders, body: JSON.stringify(raceBody) }),
    fetch(`${h.baseUrl}/api/v1/cognition/confirm`, { method: 'POST', headers: raceHeaders, body: JSON.stringify(raceBody) }),
  ]);
  const statuses = [r1.status, r2.status];
  assert.ok(statuses.every(status => [200, 409].includes(status)), statuses.join('/'));
  const finalCognition = (await (await get()).json()).value;
  assert.deepEqual(finalCognition.items, [], 'item soft-deleted');
  assert.equal((await h.db.query<{ revision: number; deleted_at: Date | null }>("SELECT revision, deleted_at FROM cognition_items WHERE id='cog-1'")).rows[0].deleted_at !== null, true);
  // Cross-user isolation: member sees an empty cognition library; cannot confirm admin items.
  const member = await createMemberSession(h, admin, 'cog-member@example.test', 'Member activation password 456');
  assert.deepEqual((await (await fetch(`${h.baseUrl}/api/v1/cognition`, { headers: { cookie: member.cookie } })).json()).value.items, []);
});

test('learning workflows: quick-check generate/evaluate with typed schemas and bounded repair; review tutor/scoring; usage/workflow ids; client cannot override prompts', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  const h = await createHarness(t, { llmEnv: llmEnv(fake) });
  const admin = await bootstrapAdminAccount(h);
  const stream = (workflowId: string, input: unknown, key = idemKey(`wf-${workflowId}`)) => fetch(`${h.baseUrl}/api/v1/ai/workflows/${workflowId}/stream`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': key, 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
  const readEvents = async (response: Response) => {
    const text = await response.text();
    const events: Array<{ event: string; data: any }> = [];
    for (const block of text.split('\n\n')) {
      const lines = block.split('\n');
      const event = lines.find(line => line.startsWith('event: '))?.slice(7) ?? '';
      const data = lines.find(line => line.startsWith('data: '))?.slice(6) ?? '';
      if (event) { try { events.push({ event, data: JSON.parse(data) }); } catch { /* ignore */ } }
    }
    return events;
  };
  // quick-check-generate: first upstream response is invalid (missing Q2) → bounded repair; second valid.
  fake.script([{ chunks: ['{"protocol":"quick-check-card-v2","questions":[]}'] }, { chunks: [QUICK_CARD] }]);
  const generate = await stream('quick-check-generate', {
    noteId: 'kn-1', noteTitle: '导数知识点', noteContent: '导数描述瞬时变化率。',
    targets: [{ id: 'concept', label: '导数概念', layer: 'concept', state: 'provisional' }],
    sources: [{ sourceId: 'doc-1', title: '导数资料', text: '导数描述瞬时变化率。' }],
    requestedSlots: ['Q1', 'Q2'],
  });
  assert.equal(generate.status, 200, await generate.clone().text());
  const genEvents = await readEvents(generate);
  const response = genEvents.find(event => event.event === 'chunk' && event.data.type === 'response');
  assert.ok(response, 'response event present');
  assert.equal(response.data.result.protocol, 'quick-check-card-v2');
  assert.deepEqual(response.data.result.questions.map((question: any) => question.id), ['Q1', 'Q2']);
  assert.ok(genEvents.some(event => event.event === 'end'));
  assert.ok(genEvents.some(event => event.event === 'chunk' && event.data.type === 'diagnostics' && String(event.data.text).includes('修复')));
  assert.equal(fake.requests.length, 2, 'one bounded repair call');
  // quick-check-evaluate: strict typed input; invalid shape → 422 without upstream.
  const before = fake.requests.length;
  const invalid = await stream('quick-check-evaluate', { sessionId: 's', noteId: 'n' });
  assert.equal(invalid.status, 422);
  assert.equal((await invalid.json()).error.code, 'validation_failed');
  assert.equal(fake.requests.length, before, 'no upstream call for invalid typed input');
  // Client cannot override prompt/provider/model/apiKey/thinking (unknown fields rejected).
  fake.script([{ chunks: [EVALUATION] }]);
  const override = await stream('quick-check-generate', { noteId: 'n', noteTitle: 't', noteContent: 'x', targets: [{ id: 'concept' }], sources: [{ sourceId: 'doc-1', title: 't', text: 'x' }], systemPromptOverride: 'hack' });
  assert.equal(override.status, 422);
  fake.script([{ chunks: [EVALUATION] }]);
  const evaluate = await stream('quick-check-evaluate', {
    sessionId: 'quick-check:test', noteId: 'kn-1', noteTitle: '导数知识点',
    questions: [
      { id: 'Q1', type: 'application', prompt: '解释导数。', criterionIds: ['concept'], referenceIds: ['doc-1'], answer: { text: '导数是瞬时变化率' } },
      { id: 'Q2', type: 'choice', prompt: '选择导数含义。', criterionIds: ['concept'], referenceIds: ['doc-1'], options: [{ id: 'A', text: '瞬时变化率' }, { id: 'B', text: '平均速度' }], answer: { optionId: 'A' } },
    ],
    sources: [{ sourceId: 'doc-1', title: '导数资料', text: '导数描述瞬时变化率。' }],
    criteria: [{ id: 'concept' }],
  });
  assert.equal(evaluate.status, 200, await evaluate.clone().text());
  const evalEvents = await readEvents(evaluate);
  assert.equal(evalEvents.find(event => event.data?.type === 'response')?.data.result.protocol, 'quick-check-evaluation-v3');
  assert.equal(evalEvents.find(event => event.data?.type === 'response')?.data.result.questionEvaluations.length, 2);
  // review-tutor: streams visible content + response result.
  fake.script([{ chunks: ['你提到了瞬时变化率，很好。\n[意图:无]\n[检验:无]\n那么导数在图像上表示什么？'] }]);
  const tutor = await stream('review-tutor', { noteTitle: '导数知识点', history: [{ role: 'user', content: '导数是变化率' }], projectKnowledgeNames: ['导数'] });
  assert.equal(tutor.status, 200);
  const tutorEvents = await readEvents(tutor);
  assert.ok(tutorEvents.filter(event => event.event === 'chunk' && event.data.type === 'content').length > 0);
  assert.ok(String(tutorEvents.find(event => event.data?.type === 'response')?.data.result.content).includes('导数在图像上'));
  // review-scoring: invalid JSON → one repair, then valid; output validated by schema.
  fake.script([{ chunks: ['not json'] }, { chunks: ['{"accuracyScore":80,"completenessScore":70,"logicScore":75,"relevanceScore":65,"overallRating":"good","feedback":"已展示导数含义","suggestion":"补充图像解释"}'] }]);
  const scoring = await stream('review-scoring', { noteTitle: '导数知识点', history: [{ role: 'user', content: '导数是瞬时变化率' }], evidence: [{ hintLevel: 0, targetKnowledgeNames: ['导数'], answer: '导数是瞬时变化率' }] });
  assert.equal(scoring.status, 200);
  const scoringEvents = await readEvents(scoring);
  const scoringResult = scoringEvents.find(event => event.data?.type === 'response')?.data.result;
  assert.equal(scoringResult.overallRating, 'good');
  assert.equal(scoringResult.accuracyScore, 80);
  // Usage rows record the actual workflow ids and providers.
  const usage = await h.db.query<{ workflow_id: string; provider_id: string }>('SELECT workflow_id, provider_id FROM llm_usage ORDER BY call_index');
  const ids = new Set(usage.rows.map(row => row.workflow_id));
  for (const id of ['quick-check-generate', 'quick-check-evaluate', 'review-tutor', 'review-scoring']) assert.ok(ids.has(id), id);
  assert.ok(usage.rows.every(row => row.provider_id === 'openai'));
  // Logs contain no prompts/answers.
  const logText = JSON.stringify(h.logs);
  assert.equal(logText.includes('瞬时变化率'), false);
  // LLM config lists the new workflows as read-only metadata.
  const configWorkflows = (await (await fetch(`${h.baseUrl}/api/v1/llm/config`, { headers: { cookie: admin.cookie } })).json()).value.workflows.map((item: any) => item.id);
  for (const id of ['quick-check-generate', 'quick-check-evaluate', 'review-tutor', 'review-scoring']) assert.ok(configWorkflows.includes(id), id);
});

test('cognition concurrency: different-key confirms from the same baseline → exactly one wins each round (409 for the rest); relation races; deleted-row recreate keeps revision monotonic', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  const admin = await bootstrapAdminAccount(h);
  const previewFor = async (text: string) => (await (await fetch(`${h.baseUrl}/api/v1/cognition/preview`, {
    method: 'POST', headers: headers(admin), body: JSON.stringify({ changes: [{ kind: 'upsert_item', item: { id: 'cog-race', title: '并发', text } }] }),
  })).json()).value;
  // Multiple rounds: N previews from one baseline, N concurrent confirms with different keys → one 200, rest 409.
  for (let round = 0; round < 4; round += 1) {
    const previews = await Promise.all([previewFor(`第一轮-${round}-甲`), previewFor(`第一轮-${round}-乙`), previewFor(`第一轮-${round}-丙`)]);
    // The three previews share the same baseline revisions (different payloads → different digests).
    assert.deepEqual(new Set(previews.map(preview => JSON.stringify(preview.revisions))).size, 1, 'previews share the same baseline revisions');
    const responses = await Promise.all(previews.map((preview, index) => fetch(`${h.baseUrl}/api/v1/cognition/confirm`, {
      method: 'POST', headers: headers(admin, idemKey(`cog-race-${round}-${index}`)),
      body: JSON.stringify({ candidateDigest: preview.candidateDigest, changes: preview.changes, expectedRevisions: preview.revisions }),
    })));
    const statuses = responses.map(response => response.status);
    assert.equal(statuses.filter(status => status === 200).length, 1, `round ${round}: exactly one winner (${statuses.join(',')})`);
    assert.equal(statuses.filter(status => status === 409).length, previews.length - 1, `round ${round}: others conflict (${statuses.join(',')})`);
    for (const response of responses) {
      if (response.status === 409) {
        const body = (await response.json()).error;
        assert.equal(body.code, 'version_conflict');
        assert.ok(Array.isArray(body.details.conflicts) && body.details.conflicts.length > 0);
        const conflict = body.details.conflicts.find((entry: any) => entry.id === 'cog-race');
        assert.ok(conflict && typeof conflict.currentRevision === 'number', 'conflict carries currentRevision');
      }
    }
    // The applied winner bumped the revision; the next round starts from the new baseline.
    const state = (await (await fetch(`${h.baseUrl}/api/v1/cognition`, { headers: { cookie: admin.cookie } })).json()).value;
    const row = state.items.find((item: any) => item.id === 'cog-race');
    assert.equal(row?.revision, round + 1, `revision ${round + 1}`);
  }
  // Relations: concurrent different-key confirmations of the same baseline relation → one winner, others 409.
  const relationPreviewFor = async (relation: string) => (await (await fetch(`${h.baseUrl}/api/v1/cognition/preview`, {
    method: 'POST', headers: headers(admin), body: JSON.stringify({ changes: [{ kind: 'upsert_relation', relation: { id: 'rel-race', sourceId: 'cog-race', targetId: 'cog-race', relation } }] }),
  })).json()).value;
  const [a, b] = await Promise.all([relationPreviewFor('support'), relationPreviewFor('oppose')]);
  assert.notEqual(a.candidateDigest, b.candidateDigest, 'different changes produce different digests');
  const [ra, rb] = await Promise.all([
    fetch(`${h.baseUrl}/api/v1/cognition/confirm`, { method: 'POST', headers: headers(admin, idemKey('rel-race-a')), body: JSON.stringify({ candidateDigest: a.candidateDigest, changes: a.changes, expectedRevisions: a.revisions }) }),
    fetch(`${h.baseUrl}/api/v1/cognition/confirm`, { method: 'POST', headers: headers(admin, idemKey('rel-race-b')), body: JSON.stringify({ candidateDigest: b.candidateDigest, changes: b.changes, expectedRevisions: b.revisions }) }),
  ]);
  assert.deepEqual([ra.status, rb.status].sort(), [200, 409].sort());
  const relationState = (await (await fetch(`${h.baseUrl}/api/v1/cognition`, { headers: { cookie: admin.cookie } })).json()).value;
  const relationRow = relationState.relations.find((item: any) => item.id === 'rel-race');
  assert.equal(relationRow?.revision, 1);
  // Delete → recreate: stored revision continues (no reset to 1).
  const beforeDelete = relationState.items.find((item: any) => item.id === 'cog-race').revision;
  const delPreview = (await (await fetch(`${h.baseUrl}/api/v1/cognition/preview`, { method: 'POST', headers: headers(admin), body: JSON.stringify({ changes: [{ kind: 'delete_item', id: 'cog-race' }] }) })).json()).value;
  const del = await fetch(`${h.baseUrl}/api/v1/cognition/confirm`, { method: 'POST', headers: headers(admin, idemKey('cog-del')), body: JSON.stringify({ candidateDigest: delPreview.candidateDigest, changes: delPreview.changes, expectedRevisions: delPreview.revisions }) });
  assert.equal(del.status, 200);
  const deletedRow = (await h.db.query<{ revision: number; deleted_at: Date | null }>("SELECT revision, deleted_at FROM cognition_items WHERE id='cog-race'")).rows[0];
  assert.ok(deletedRow.deleted_at);
  assert.equal(deletedRow.revision, beforeDelete + 1, 'delete bumps revision');
  // Recreate from a fresh baseline (live view is empty) → revision continues from the stored deleted row.
  const recreatePreview = (await (await fetch(`${h.baseUrl}/api/v1/cognition/preview`, { method: 'POST', headers: headers(admin), body: JSON.stringify({ changes: [{ kind: 'upsert_item', item: { id: 'cog-race', title: '重建', text: '删除后重建' } }] }) })).json()).value;
  const recreateKey = idemKey('cog-recreate');
  const recreate = await fetch(`${h.baseUrl}/api/v1/cognition/confirm`, { method: 'POST', headers: headers(admin, recreateKey), body: JSON.stringify({ candidateDigest: recreatePreview.candidateDigest, changes: recreatePreview.changes, expectedRevisions: recreatePreview.revisions }) });
  assert.equal(recreate.status, 200, `recreate failed: ${await recreate.clone().text()} | preview=${JSON.stringify(recreatePreview)} | live=${JSON.stringify((await (await fetch(`${h.baseUrl}/api/v1/cognition`, { headers: { cookie: admin.cookie } })).json()).value.items)}`);
  const recreated = (await recreate.json()).value.items.find((item: any) => item.id === 'cog-race');
  assert.equal(recreated.revision, beforeDelete + 2, 'revision monotonic after recreate (not reset to 1)');
  // Same-key replay returns the stored result without bumping the revision again.
  const replay = await fetch(`${h.baseUrl}/api/v1/cognition/confirm`, {
    method: 'POST', headers: headers(admin, recreateKey),
    body: JSON.stringify({ candidateDigest: recreatePreview.candidateDigest, changes: recreatePreview.changes, expectedRevisions: recreatePreview.revisions }),
  });
  assert.equal(replay.status, 200);
  const replayValue = (await replay.json()).value;
  assert.equal(replayValue.items.find((item: any) => item.id === 'cog-race').revision, beforeDelete + 2);
});

test('mastery read model dueToday uses the shared scheduler (consecutiveWrong>=2, never reviewed, low retrievability below 0.6)', async t => {
  if (!requireDatabase(t)) return;
  const { isReviewDue } = await import('../src/shared/learning/index.js');
  const h = await createHarness(t);
  const admin = await bootstrapAdminAccount(h);
  const now = Date.parse('2026-12-21T00:00:00.000Z');
  await createNote(h, admin, makeNote({ id: 'kn-due-never', title: '从未复习', dsrState: { difficulty: 5, stability: 2, lastReviewedAt: null, reviewCount: 0, consecutiveCorrect: 0, consecutiveWrong: 0 } }));
  await createNote(h, admin, makeNote({ id: 'kn-due-wrong', title: '连续错误', dsrState: { difficulty: 5, stability: 2, lastReviewedAt: '2026-12-20T00:00:00.000Z', reviewCount: 3, consecutiveCorrect: 0, consecutiveWrong: 2 } }));
  await createNote(h, admin, makeNote({ id: 'kn-not-due', title: '刚复习', dsrState: { difficulty: 5, stability: 20, lastReviewedAt: '2026-12-20T12:00:00.000Z', reviewCount: 4, consecutiveCorrect: 4, consecutiveWrong: 0 } }));
  // Low stability + 2 days elapsed → retrievability exp(-1) ≈ 0.368 < 0.6 → due (scheduler semantics).
  await createNote(h, admin, makeNote({ id: 'kn-due-fading', title: '衰减到期待复习', dsrState: { difficulty: 5, stability: 2, lastReviewedAt: '2026-12-19T00:00:00.000Z', reviewCount: 2, consecutiveCorrect: 2, consecutiveWrong: 0 } }));
  const mastery = (await (await fetch(`${h.baseUrl}/api/v1/mastery/read-model`, { headers: { cookie: admin.cookie } })).json()).value;
  const rows = mastery.notesMastery as Array<{ noteId: string }>;
  const expectedDue = rows.filter(row => {
    const dsr = ({ 'kn-due-never': { stability: 2, lastReviewedAt: null, reviewCount: 0, consecutiveCorrect: 0, consecutiveWrong: 0 },
      'kn-due-wrong': { stability: 2, lastReviewedAt: '2026-12-20T00:00:00.000Z', reviewCount: 3, consecutiveCorrect: 0, consecutiveWrong: 2 },
      'kn-not-due': { stability: 20, lastReviewedAt: '2026-12-20T12:00:00.000Z', reviewCount: 4, consecutiveCorrect: 4, consecutiveWrong: 0 },
      'kn-due-fading': { stability: 2, lastReviewedAt: '2026-12-19T00:00:00.000Z', reviewCount: 2, consecutiveCorrect: 2, consecutiveWrong: 0 },
    } as Record<string, any>)[row.noteId] ?? {};
    return isReviewDue(dsr, now);
  }).map(row => row.noteId).sort();
  assert.deepEqual(mastery.summary.dueToday, expectedDue.length, 'dueToday matches the shared scheduler');
  assert.deepEqual(expectedDue, ['kn-due-fading', 'kn-due-never', 'kn-due-wrong'].sort());
});

test('read models: profile/mastery shapes with timezone/asOfDate; mastery timeline artifact write; 404 for unknown note; cognitive timeline export data', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  const admin = await bootstrapAdminAccount(h);
  await createNote(h, admin, makeNote({ id: 'kn-model', title: '模型知识点', content: '内容' }));
  await createNote(h, admin, makeNote({ id: 'proj-model', title: '模型项目', noteType: 'project' }));
  const profile = await (await fetch(`${h.baseUrl}/api/v1/profile/read-model`, { headers: { cookie: admin.cookie } })).json();
  assert.equal(profile.value.timezone, 'UTC');
  assert.equal(profile.value.asOfDate, '2026-12-21');
  assert.equal(profile.value.derived.knowledgeCount, 1);
  assert.equal(profile.value.derived.projectCount, 1);
  assert.ok(Array.isArray(profile.value.evidenceSummary) === false && typeof profile.value.evidenceSummary === 'string');
  const mastery = await (await fetch(`${h.baseUrl}/api/v1/mastery/read-model`, { headers: { cookie: admin.cookie } })).json();
  assert.equal(mastery.value.notesMastery.length, 1);
  assert.equal(mastery.value.notesMastery[0].band, 'unassessed');
  assert.equal(mastery.value.timeline.version, 1);
  assert.ok(Array.isArray(mastery.value.timeline.weeks));
  assert.equal((await fetch(`${h.baseUrl}/api/v1/mastery/read-model?noteId=ghost`, { headers: { cookie: admin.cookie } })).status, 404);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/mastery/read-model?noteId=kn-model`, { headers: { cookie: admin.cookie } })).status, 200);
  // Timeline write → read model returns the stored timeline.
  const put = await fetch(`${h.baseUrl}/api/v1/mastery/timeline`, { method: 'PUT', headers: headers(admin), body: JSON.stringify({ timeline: { version: 1, weeks: [{ weekStart: '2026-12-14', weekEnd: '2026-12-20', newMastered: 2, masteredCount: 5, reasoning: { conceptScore: 0, judgmentScore: 0, logicScore: 0, vulnerabilityCount: 0, vulnerabilityBreakdown: {} }, analysisCount: 1, study: { activeDays: 3, dailyMinutes: [20, 0, 0, 0, 0, 0, 0], dailyReviewActive: [0, 0, 0, 0, 0, 0, 0] }, errorRate: 0 }] } }) });
  assert.equal(put.status, 200, await put.clone().text());
  const stored = (await (await fetch(`${h.baseUrl}/api/v1/mastery/read-model`, { headers: { cookie: admin.cookie } })).json()).value.timeline;
  assert.equal(stored.weeks.length, 1);
  assert.equal(stored.weeks[0].newMastered, 2);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/mastery/timeline`, { method: 'PUT', headers: { origin: ORIGIN, cookie: admin.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ timeline: { version: 1, weeks: [] } }) })).status, 403);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/mastery/timeline`, { method: 'PUT', headers: headers(admin), body: JSON.stringify({ timeline: { version: 2, weeks: [] } }) })).status, 422);
  // Unauthenticated read models → 401.
  assert.equal((await fetch(`${h.baseUrl}/api/v1/profile/read-model`)).status, 401);
  assert.equal((await fetch(`${h.baseUrl}/api/v1/mastery/read-model`)).status, 401);
  // Cross-user read-model does not leak admin notes: member sees an empty workspace model.
  const member = await createMemberSession(h, admin, 'model-member@example.test', 'Member activation password 456');
  const memberProfile = (await (await fetch(`${h.baseUrl}/api/v1/profile/read-model`, { headers: { cookie: member.cookie } })).json()).value;
  assert.equal(memberProfile.derived.knowledgeCount, 0);
});
