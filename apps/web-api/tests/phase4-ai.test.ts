import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createDatabase, type Database } from '../src/db.js';
import { applyMigrations } from '../src/migrations.js';
import { createApp } from '../src/http.js';
import { readConfig, type ApiConfig } from '../src/config.js';
import { LocalBlobStore } from '../src/storage/blobStore.js';
import { bootstrapAdmin } from '../src/auth/bootstrap.js';
import { readLlmConfig, publicLlmConfig, providerEnvKey, isPlaceholderSecret } from '../src/llm/config.js';
import { JobService } from '../src/jobs/jobService.js';
import { createIsolatedDatabase, makeTempDir, requireDatabase, validEnv } from './helpers.js';

const ORIGIN = 'http://localhost:8080';
const ADMIN_EMAIL = 'admin@example.test';
const ADMIN_PASSWORD = 'Admin bootstrap password 123';
const FAKE_KEY = 'test-provider-credential-value-1234';

type ProviderKind = 'openai-compatible' | 'anthropic' | 'gemini' | 'ollama';

interface FakeScript {
  chunks?: string[];
  usage?: { input: number; output: number } | null;
  finishReason?: string;
  status?: number;
  errorBody?: string;
  delayMs?: number;
  /** Keep the connection open after sending chunks until the client aborts. */
  hang?: boolean;
  /** Accept the connection and request body but never send response headers (first-byte timeout test). */
  noResponse?: boolean;
  /** Send 200 headers then never send any body chunk (first-chunk portion of the first-byte timeout). */
  headersOnly?: boolean;
  /** For status>=400: send error headers then never finish the error body (stalled error-body timeout test). */
  stallErrorBody?: boolean;
}

const DEFAULT_PLAN = JSON.stringify({
  isComplete: true, rootTitle: '测试学习计划',
  planMeta: { summary: '测试计划' },
  planTree: [{ key: 'p1', title: '核心20%：基础能力', startDate: '2026-01-01', dueDate: '2026-01-10', children: [] }],
});
const DEFAULT_TASKS = JSON.stringify({ tasks: ['完成 [[概念A]] 的练习', '阅读 [[概念B]] 资料'] });

class FakeLlm {
  private server!: http.Server;
  port = 0;
  requests: Array<{ path: string; body: any; aborted: boolean }> = [];
  private scripts: Partial<Record<ProviderKind, FakeScript[]>> = {};
  private defaultChunks: Record<ProviderKind, string[]> = {
    'openai-compatible': [DEFAULT_PLAN], anthropic: [DEFAULT_PLAN], gemini: [DEFAULT_PLAN], ollama: [DEFAULT_TASKS],
  };
  private activeRes: Set<http.ServerResponse> = new Set();

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', () => resolve()));
    this.port = (this.server.address() as { port: number }).port;
  }
  async stop(): Promise<void> {
    for (const res of this.activeRes) res.destroy();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
  baseUrl(kind: ProviderKind): string { return `http://127.0.0.1:${this.port}/${kind}`; }
  script(kind: ProviderKind, scripts: FakeScript[]): void { this.scripts[kind] = [...scripts]; }
  private next(kind: ProviderKind): FakeScript {
    const queue = this.scripts[kind];
    const script = queue && queue.length > 0 ? queue.shift()! : {};
    return script;
  }
  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const kind = url.pathname.split('/')[1] as ProviderKind;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString('utf8');
    let body: any = {}; try { body = JSON.parse(text); } catch { /* ignore */ }
    const record = { path: url.pathname + url.search, body, aborted: false };
    this.requests.push(record);
    const script = this.next(kind);
    const started = Date.now();
    // Detect client abort (cancel / disconnect).
    const onAbort = () => { record.aborted = true; res.destroy(); };
    res.on('close', () => { if (!res.writableEnded) { record.aborted = true; } });
    req.on('aborted', onAbort);
    if (script.noResponse) {
      // Hanging upstream: accept the body, never respond (first-byte timeout must abort).
      this.activeRes.add(res);
      try { await this.waitAbort(req, res); } finally { this.activeRes.delete(res); }
      return;
    }
    if (script.headersOnly) {
      // Headers arrive (first byte by header-only definitions) but the first body chunk never comes.
      res.writeHead(200, { 'Content-Type': kind === 'ollama' ? 'application/x-ndjson' : 'text/event-stream' });
      this.activeRes.add(res);
      try { await this.waitAbort(req, res); } finally { this.activeRes.delete(res); }
      return;
    }
    if (script.status && script.status >= 400) {
      res.writeHead(script.status, { 'Content-Type': 'application/json' });
      if (script.stallErrorBody) {
        this.activeRes.add(res);
        try { await this.waitAbort(req, res); } finally { this.activeRes.delete(res); }
        return;
      }
      res.end(script.errorBody ?? JSON.stringify({ error: { message: 'upstream failure detail' } }));
      return;
    }
    const contentChunks = script.chunks ?? this.defaultChunks[kind];
    const usage = script.usage === undefined ? { input: 120, output: 45 } : script.usage;
    res.writeHead(200, { 'Content-Type': kind === 'ollama' ? 'application/x-ndjson' : 'text/event-stream' });
    this.activeRes.add(res);
    const write = (s: string) => { if (!res.writableEnded && !res.destroyed) res.write(s); };
    try {
      if (kind === 'openai-compatible') {
        for (const chunk of contentChunks) {
          if (script.delayMs) await new Promise(r => setTimeout(r, script.delayMs));
          if (record.aborted || res.destroyed) return;
          write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: chunk } }], model: 'fake-model' })}\n\n`);
        }
        if (script.hang) { await this.waitAbort(req, res); return; }
        write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: script.finishReason ?? 'stop' }], ...(usage ? { usage: { prompt_tokens: usage.input, completion_tokens: usage.output } } : {}), model: 'fake-model' })}\n\n`);
        write('data: [DONE]\n\n');
      } else if (kind === 'anthropic') {
        write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'fake-claude', ...(usage ? { usage: { input_tokens: usage.input, output_tokens: 0 } } : {}) } })}\n\n`);
        for (const chunk of contentChunks) {
          if (script.delayMs) await new Promise(r => setTimeout(r, script.delayMs));
          if (record.aborted || res.destroyed) return;
          write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: chunk } })}\n\n`);
        }
        if (script.hang) { await this.waitAbort(req, res); return; }
        write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: script.finishReason ?? 'end_turn' }, ...(usage ? { usage: { output_tokens: usage.output } } : {}) })}\n\n`);
        write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      } else if (kind === 'gemini') {
        for (const chunk of contentChunks) {
          if (script.delayMs) await new Promise(r => setTimeout(r, script.delayMs));
          if (record.aborted || res.destroyed) return;
          const isLast = chunk === contentChunks[contentChunks.length - 1];
          write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: chunk }] }, ...(isLast ? { finishReason: script.finishReason ?? 'STOP' } : {}) }], ...(isLast && usage ? { usageMetadata: { promptTokenCount: usage.input, candidatesTokenCount: usage.output } } : {}), modelVersion: 'fake-gemini' })}\n\n`);
        }
        if (script.hang) { await this.waitAbort(req, res); return; }
      } else if (kind === 'ollama') {
        for (const chunk of contentChunks) {
          if (script.delayMs) await new Promise(r => setTimeout(r, script.delayMs));
          if (record.aborted || res.destroyed) return;
          write(`${JSON.stringify({ message: { content: chunk }, done: false, model: 'fake-ollama' })}\n`);
        }
        if (script.hang) { await this.waitAbort(req, res); return; }
        write(`${JSON.stringify({ message: { content: '' }, done: true, done_reason: script.finishReason ?? 'stop', ...(usage ? { prompt_eval_count: usage.input, eval_count: usage.output } : {}), model: 'fake-ollama' })}\n`);
      }
    } finally {
      this.activeRes.delete(res);
      if (!res.writableEnded && !res.destroyed) res.end();
    }
    void started;
  }
  private waitAbort(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    return new Promise(resolve => {
      const done = () => { resolve(); try { res.destroy(); } catch { /* ignore */ } };
      req.once('aborted', done);
      res.once('close', done);
      const timer = setTimeout(done, 10_000); timer.unref?.();
    });
  }
}

interface Harness {
  app: ReturnType<typeof createApp>;
  db: Database;
  baseUrl: string;
  logs: Array<Record<string, unknown>>;
  now: { value: number };
}

async function createHarness(t: any, options: { llmEnv?: Record<string, string>; fake?: FakeLlm; heartbeatMs?: number; claimTouchMs?: number; jobs?: JobService } = {}): Promise<Harness> {
  const dbFixture = await createIsolatedDatabase('p4');
  const fixture = await makeTempDir('p4files');
  t.after(async () => { await fixture.cleanup(); await dbFixture.close(); });
  const db = createDatabase(dbFixture.appUrl);
  t.after(() => db.close());
  await applyMigrations(db);
  const config: ApiConfig = readConfig(validEnv({ DATABASE_URL: dbFixture.appUrl, ...(options.llmEnv ?? {}) }));
  const storage = new LocalBlobStore(path.join(fixture.directory, 'files'));
  const logs: Array<Record<string, unknown>> = [];
  const now = { value: Date.parse('2026-12-15T12:00:00.000Z') };
  const app = createApp({
    config, db, storage, log: entry => logs.push(entry as unknown as Record<string, unknown>),
    clock: () => new Date(now.value), aiHeartbeatMs: options.heartbeatMs ?? 50, aiClaimTouchMs: options.claimTouchMs, jobs: options.jobs,
  });
  t.after(() => app.close());
  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = (app.server.address() as { port: number }).port;
  return { app, db, baseUrl: `http://127.0.0.1:${port}`, logs, now };
}

function llmEnv(fake: FakeLlm, overrides: Record<string, string> = {}): Record<string, string> {
  return {
    LLM_PROVIDERS: 'openai,claude,gemini,local',
    LLM_DEFAULT_PROVIDER: 'openai',
    LLM_OPENAI_TYPE: 'openai-compatible', LLM_OPENAI_NAME: 'Fake OpenAI', LLM_OPENAI_BASE_URL: fake.baseUrl('openai-compatible'),
    LLM_OPENAI_API_KEY: FAKE_KEY, LLM_OPENAI_MODELS: 'fake-model,other-model', LLM_OPENAI_DEFAULT_MODEL: 'fake-model', LLM_OPENAI_VISION_MODELS: 'fake-model',
    LLM_CLAUDE_TYPE: 'anthropic', LLM_CLAUDE_BASE_URL: fake.baseUrl('anthropic'), LLM_CLAUDE_API_KEY: FAKE_KEY, LLM_CLAUDE_MODELS: 'claude-a,claude-b', LLM_CLAUDE_DEFAULT_MODEL: 'claude-a',
    LLM_GEMINI_TYPE: 'gemini', LLM_GEMINI_BASE_URL: fake.baseUrl('gemini'), LLM_GEMINI_API_KEY: FAKE_KEY, LLM_GEMINI_MODELS: 'gemini-x',
    LLM_LOCAL_TYPE: 'ollama', LLM_LOCAL_BASE_URL: fake.baseUrl('ollama'), LLM_LOCAL_MODELS: 'llama-local',
    ...overrides,
  };
}

function cookiePair(res: Response): string {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie') ?? ''];
  return raw[0].split(';')[0];
}

async function signIn(h: Harness, email: string, password: string): Promise<{ cookie: string; csrf: string; baseUrl: string }> {
  const res = await fetch(`${h.baseUrl}/api/v1/auth/sign-in`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as any;
  return { cookie: cookiePair(res), csrf: body.value.csrfToken, baseUrl: h.baseUrl };
}

async function bootstrapAdminAccount(h: Harness) {
  const result = await bootstrapAdmin(h.db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PASSWORD });
  assert.equal(result.status, 'created');
  return signIn(h, ADMIN_EMAIL, ADMIN_PASSWORD);
}

async function createMemberSession(h: Harness, admin: { cookie: string; csrf: string }, email: string, password: string) {
  const res = await fetch(`${h.baseUrl}/api/v1/admin/users`, {
    method: 'POST',
    headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': `p4-member-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ email, displayName: email.split('@')[0] }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  const created = await res.json() as any;
  const act = await fetch(`${h.baseUrl}/api/v1/auth/activate`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ code: created.value.activationCode, password }) });
  assert.equal(act.status, 200);
  const body = await act.json() as any;
  return { cookie: cookiePair(act), csrf: body.value.csrfToken, userId: created.value.user.id as string, baseUrl: h.baseUrl };
}

let keyCounter = 0;
function idemKey(prefix = 'ai'): string { keyCounter += 1; return `${prefix}-${Date.now()}-${keyCounter}-key`; }

interface SseEvent { event: string; data: any }

async function readSse(response: Response, onEvent?: (event: SseEvent) => void): Promise<SseEvent[]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events: SseEvent[] = [];
  let currentEvent = 'message';
  let dataLines: string[] = [];
  const flush = () => {
    if (dataLines.length > 0) {
      const event: SseEvent = { event: currentEvent, data: JSON.parse(dataLines.join('\n')) };
      events.push(event); onEvent?.(event);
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

async function openStream(h: Harness, actor: { cookie: string; csrf: string }, workflowId: string, body: unknown, key = idemKey('stream'), extraHeaders: Record<string, string> = {}): Promise<Response> {
  return fetch(`${h.baseUrl}/api/v1/ai/workflows/${workflowId}/stream`, {
    method: 'POST',
    headers: { origin: ORIGIN, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'idempotency-key': key, 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  });
}

const PLAN_INPUT = { subject: '学习 Rust', expectation: '能写出命令行工具', startingLevel: 'basic', pace: 'balanced', startDate: '2026-12-16', dailyStudyMinutes: 60, weeklyBudgetMinutes: 600, activeWeekdays: [1, 2, 3, 4, 5], preferredSessionMinutes: 45 };

test('LLM config parsing: missing/invalid yields available=false with safe reason; valid builds providers, bindings and whitelist without leaking secrets', () => {
  // Missing providers.
  const empty = readLlmConfig({});
  assert.equal(empty.available, false);
  assert.match(empty.missingReason ?? '', /LLM_PROVIDERS/);
  assert.equal(empty.quota.monthlyTokenQuota, 2_000_000);
  assert.equal(empty.quota.maxConcurrentStreams, 2);
  assert.equal(empty.quota.requestsPerMinute, 20);
  assert.deepEqual(publicLlmConfig(empty).providers, []);

  const validBase: Record<string, string> = {
    LLM_PROVIDERS: 'deepseek, my-proxy',
    LLM_DEEPSEEK_TYPE: 'openai-compatible', LLM_DEEPSEEK_BASE_URL: 'https://api.deepseek.example/v1/', LLM_DEEPSEEK_API_KEY: FAKE_KEY,
    LLM_DEEPSEEK_MODELS: 'm1, m2', LLM_DEEPSEEK_VISION_MODELS: 'm2',
    LLM_MY_PROXY_TYPE: 'ollama', LLM_MY_PROXY_MODELS: 'llama3',
  };
  const ok = readLlmConfig(validBase);
  assert.equal(ok.available, true);
  assert.equal(ok.defaultProvider, 'deepseek');
  assert.deepEqual(ok.providers.map(p => p.id), ['deepseek', 'my-proxy']);
  assert.equal(ok.providers[0].baseUrl, 'https://api.deepseek.example/v1');
  assert.equal(ok.providers[0].defaultModel, 'm1');
  assert.deepEqual(ok.providers[0].visionModels, ['m2']);
  assert.equal(ok.providers[1].baseUrl, 'http://localhost:11434');
  assert.equal(providerEnvKey('my-proxy'), 'MY_PROXY');
  assert.deepEqual(ok.workflowBindings['plan-generation'], { provider: 'deepseek', model: 'm1' });
  assert.deepEqual(ok.workflowBindings['study-task-generation'], { provider: 'deepseek', model: 'm1' });
  assert.deepEqual(ok.workflowBindings['textbook-chapter'], { provider: 'deepseek', model: 'm1' });
  assert.deepEqual(ok.explicitWorkflowBindings, []);

  // Explicit bindings (string + object forms), ignored unknown workflow with warning.
  const bound = readLlmConfig({ ...validBase, LLM_WORKFLOW_BINDINGS_JSON: JSON.stringify({ 'plan-generation': 'my-proxy', 'study-task-generation': { provider: 'deepseek', model: 'm2' }, 'textbook-generation': 'deepseek' }) });
  assert.equal(bound.available, true);
  assert.deepEqual(bound.workflowBindings['plan-generation'], { provider: 'my-proxy', model: 'llama3' });
  assert.deepEqual(bound.workflowBindings['study-task-generation'], { provider: 'deepseek', model: 'm2' });
  assert.deepEqual(bound.explicitWorkflowBindings.sort(), ['plan-generation', 'study-task-generation']);
  assert.ok(bound.warnings.some(warning => warning.includes('textbook-generation')));

  // Invalid variants → available:false with safe reasons (never containing key/baseUrl/raw values).
  const invalidCases: Array<[string, Record<string, string>, RegExp]> = [
    ['unknown default', { ...validBase, LLM_DEFAULT_PROVIDER: 'nope' }, /LLM_DEFAULT_PROVIDER/],
    ['bad type', { ...validBase, LLM_DEEPSEEK_TYPE: 'grpc' }, /TYPE/],
    ['bad base url', { ...validBase, LLM_DEEPSEEK_BASE_URL: 'ftp://x' }, /BASE_URL/],
    ['missing key', { ...validBase, LLM_DEEPSEEK_API_KEY: '' }, /API_KEY/],
    ['missing models', { ...validBase, LLM_DEEPSEEK_MODELS: '' }, /MODELS/],
    ['bad default model', { ...validBase, LLM_DEEPSEEK_DEFAULT_MODEL: 'm9' }, /DEFAULT_MODEL/],
    ['vision not subset', { ...validBase, LLM_DEEPSEEK_VISION_MODELS: 'm9' }, /VISION_MODELS/],
    ['bad bindings json', { ...validBase, LLM_WORKFLOW_BINDINGS_JSON: '{bad' }, /LLM_WORKFLOW_BINDINGS_JSON/],
    ['binding unknown provider', { ...validBase, LLM_WORKFLOW_BINDINGS_JSON: '{"plan-generation":"nope"}' }, /未知供应商/],
    ['binding unknown model', { ...validBase, LLM_WORKFLOW_BINDINGS_JSON: '{"plan-generation":{"provider":"deepseek","model":"m9"}}' }, /白名单/],
    ['bad provider id', { ...validBase, LLM_PROVIDERS: 'Bad Id!' }, /供应商/],
  ];
  for (const [label, env, pattern] of invalidCases) {
    const result = readLlmConfig(env);
    assert.equal(result.available, false, label);
    assert.match(result.missingReason ?? '', pattern, label);
    assert.equal(result.missingReason!.includes(FAKE_KEY), false, label);
    assert.equal(result.missingReason!.includes('api.deepseek.example'), false, label);
  }
  // Quota defaults + overrides + invalid fallback.
  const quota = readLlmConfig({ ...validBase, LLM_USER_MONTHLY_TOKEN_QUOTA: '0', LLM_USER_MAX_CONCURRENT_STREAMS: '5', LLM_USER_REQUESTS_PER_MINUTE: '7' }).quota;
  assert.deepEqual(quota, { monthlyTokenQuota: 0, maxConcurrentStreams: 5, requestsPerMinute: 7 });
  const badQuota = readLlmConfig({ ...validBase, LLM_USER_MONTHLY_TOKEN_QUOTA: '-3', LLM_USER_MAX_CONCURRENT_STREAMS: '0' });
  assert.equal(badQuota.available, true);
  assert.equal(badQuota.quota.monthlyTokenQuota, 2_000_000);
  assert.equal(badQuota.quota.maxConcurrentStreams, 2);
  assert.ok(badQuota.warnings.length >= 2);

  // Provider ids differing only by `-`/`_` share one env prefix → configuration rejected (no cross-read of keys).
  // `my-proxy` and `my_proxy` both map to LLM_MY_PROXY_*.
  const collision = readLlmConfig({ ...validBase, LLM_PROVIDERS: 'my-proxy,my_proxy' });
  assert.equal(collision.available, false);
  assert.match(collision.missingReason ?? '', /环境变量前缀/);
  assert.equal(collision.missingReason!.includes(FAKE_KEY), false);
  assert.equal(collision.missingReason!.includes('api.deepseek.example'), false);

  // Placeholder API keys are treated as missing (AI unavailable, safe reason, no value echoed).
  for (const placeholder of [
    'CHANGE_ME', 'CHANGE_ME_', 'CHANGE_ME_BASE64', 'CHANGE_ME_API_KEY', 'CHANGE_ME_MULTI_SEGMENT_KEY', 'change_me_value',
    'CHANGE_ME-WITH-HYPHEN', 'CHANGE_ME-', 'REPLACE_ME', 'REPLACE_ME_', 'REPLACE_ME_VALUE', 'REPLACE_ME_WITH_REAL_KEY',
    'replace_me-multi-segment-key',
  ]) {
    const result = readLlmConfig({ ...validBase, LLM_DEEPSEEK_API_KEY: placeholder });
    assert.equal(result.available, false, placeholder);
    assert.match(result.missingReason ?? '', /占位值/, placeholder);
    assert.equal(result.missingReason!.includes(placeholder), false, placeholder);
  }
  // Ollama (keyless) is unaffected; a normal key is not treated as a placeholder (including names that merely share a prefix).
  assert.equal(readLlmConfig(validBase).available, true);
  assert.equal(readLlmConfig({ ...validBase, LLM_DEEPSEEK_API_KEY: 'CHANGE_MEX' }).available, true);
  assert.equal(readLlmConfig({ ...validBase, LLM_DEEPSEEK_API_KEY: 'REPLACE_MEX' }).available, true);
  assert.equal(isPlaceholderSecret('CHANGE_ME_API_KEY'), true);
  assert.equal(isPlaceholderSecret('REPLACE_ME-WITH-REAL-KEY'), true);
  assert.equal(isPlaceholderSecret('my-real-secret-value'), false);

  // Timeout config: defaults, overrides, invalid fallback, total 0 allowed.
  const defaults = readLlmConfig(validBase).timeouts;
  assert.deepEqual(defaults, { firstByteMs: 60_000, idleMs: 120_000, totalMs: 900_000 });
  const overridden = readLlmConfig({
    ...validBase, LLM_STREAM_FIRST_BYTE_TIMEOUT_MS: '1500', LLM_STREAM_IDLE_TIMEOUT_MS: '2500', LLM_STREAM_TOTAL_TIMEOUT_MS: '0',
  }).timeouts;
  assert.deepEqual(overridden, { firstByteMs: 1500, idleMs: 2500, totalMs: 0 });
  const badTimeouts = readLlmConfig({ ...validBase, LLM_STREAM_FIRST_BYTE_TIMEOUT_MS: '0', LLM_STREAM_IDLE_TIMEOUT_MS: '-5' });
  assert.equal(badTimeouts.available, true);
  assert.deepEqual(badTimeouts.timeouts, { firstByteMs: 60_000, idleMs: 120_000, totalMs: 900_000 });
  assert.ok(badTimeouts.warnings.some(warning => warning.includes('LLM_STREAM_FIRST_BYTE_TIMEOUT_MS')));
  // Unavailable config still exposes validated timeouts/quota.
  assert.deepEqual(empty.timeouts, { firstByteMs: 60_000, idleMs: 120_000, totalMs: 900_000 });

  // Public metadata never contains secrets or base URLs.
  const pub = publicLlmConfig(ok);
  assert.equal(pub.available, true);
  assert.equal(pub.defaultProvider, 'deepseek');
  assert.deepEqual(pub.providers[0], { id: 'deepseek', name: 'deepseek', models: ['m1', 'm2'], defaultModel: 'm1', visionModels: ['m2'] });
  assert.deepEqual(pub.defaultModelWhitelist, [{ provider: 'deepseek', model: 'm1' }, { provider: 'deepseek', model: 'm2' }, { provider: 'my-proxy', model: 'llama3' }]);
  const raw = JSON.stringify(pub);
  assert.equal(raw.includes(FAKE_KEY), false);
  assert.equal(raw.includes('api.deepseek.example'), false);
  assert.equal(raw.includes('http://localhost:11434'), false);
  assert.equal(raw.includes('apiKey'), false);
  assert.equal(raw.includes('baseUrl'), false);
});

test('GET /llm/config returns whitelist metadata only (no key/baseURL) and requires auth', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  const h = await createHarness(t, { llmEnv: llmEnv(fake, { LLM_WORKFLOW_BINDINGS_JSON: '{"study-task-generation":{"provider":"gemini","model":"gemini-x"}}' }) });
  assert.equal((await fetch(`${h.baseUrl}/api/v1/llm/config`)).status, 401);
  const admin = await bootstrapAdminAccount(h);
  const res = await fetch(`${h.baseUrl}/api/v1/llm/config`, { headers: { cookie: admin.cookie } });
  assert.equal(res.status, 200);
  const text = await res.text();
  for (const needle of [FAKE_KEY, fake.baseUrl('openai-compatible'), fake.baseUrl('anthropic'), fake.baseUrl('gemini'), fake.baseUrl('ollama'), 'apiKey', 'baseUrl']) {
    assert.equal(text.includes(needle), false, `must not leak ${needle}`);
  }
  const value = JSON.parse(text).value;
  assert.equal(value.available, true);
  assert.equal(value.defaultProvider, 'openai');
  assert.equal(value.providers.length, 4);
  assert.deepEqual(value.providers.find((p: any) => p.id === 'openai'), { id: 'openai', name: 'Fake OpenAI', models: ['fake-model', 'other-model'], defaultModel: 'fake-model', visionModels: ['fake-model'] });
  const planWorkflows = value.workflows.filter((item: any) => ['plan-generation', 'study-task-generation'].includes(item.id));
  assert.deepEqual(planWorkflows, [
    { id: 'plan-generation', provider: 'openai', model: 'fake-model' },
    { id: 'study-task-generation', provider: 'gemini', model: 'gemini-x' },
  ]);
  // Phase 7 textbook/progressive bindings are also exposed as read-only metadata.
  assert.ok(value.workflows.some((item: any) => item.id === 'textbook-chapter'));
  assert.equal(value.missingReason, null);

  // Unavailable config: available:false with safe missingReason.
  const h2 = await createHarness(t, { llmEnv: {} });
  const admin2 = await bootstrapAdminAccount(h2);
  const res2 = await fetch(`${h2.baseUrl}/api/v1/llm/config`, { headers: { cookie: admin2.cookie } });
  const value2 = (await res2.json()).value;
  assert.equal(value2.available, false);
  assert.match(value2.missingReason, /LLM_PROVIDERS/);
  assert.deepEqual(value2.providers, []);
  assert.deepEqual(value2.workflows, []);
});

test('llm_preference user-state: defaults, whitelist validation, conflicts, isolation', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  const h = await createHarness(t, { llmEnv: llmEnv(fake) });
  const admin = await bootstrapAdminAccount(h);
  const member = await createMemberSession(h, admin, 'pref@example.test', 'Member activation password 456');
  const get = async (actor: { cookie: string }) => (await (await fetch(`${h.baseUrl}/api/v1/user-state/llm_preference`, { headers: { cookie: actor.cookie } })).json()).value;
  const put = async (actor: { cookie: string; csrf: string }, value: unknown, expectedVersion: number | null) => fetch(`${h.baseUrl}/api/v1/user-state/llm_preference`, {
    method: 'PUT', headers: { origin: ORIGIN, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'content-type': 'application/json' }, body: JSON.stringify({ value, expectedVersion }),
  });
  assert.deepEqual(await get(admin), { kind: 'llm_preference', value: { provider: null, model: null }, version: 0 });
  // Non-whitelisted model/provider → 422.
  for (const value of [{ provider: 'openai', model: 'not-allowed' }, { provider: 'ghost', model: 'fake-model' }, { provider: 'openai', model: 'fake-model', apiKey: 'x' }, { provider: 'openai', model: null }]) {
    const res = await put(admin, value, null);
    assert.equal(res.status, 422, JSON.stringify(value));
    assert.equal((await res.json()).error.code, 'validation_failed');
  }
  const ok = await put(admin, { provider: 'claude', model: 'claude-b' }, null);
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).value, { version: 1 });
  assert.deepEqual(await get(admin), { kind: 'llm_preference', value: { provider: 'claude', model: 'claude-b' }, version: 1 });
  // Conflict on stale version.
  const conflict = await put(admin, { provider: 'openai', model: 'fake-model' }, null);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, 'version_conflict');
  // Clearing back to null/null is allowed and counts as an update.
  const cleared = await put(admin, { provider: null, model: null }, 1);
  assert.equal(cleared.status, 200);
  assert.deepEqual(await get(admin), { kind: 'llm_preference', value: { provider: null, model: null }, version: 2 });
  // Isolation: member has its own default.
  assert.deepEqual(await get(member), { kind: 'llm_preference', value: { provider: null, model: null }, version: 0 });
  const h2 = await createHarness(t, { llmEnv: {} });
  const admin2 = await bootstrapAdminAccount(h2);
  // GET still returns the default preference with version 0.
  const get2 = await (await fetch(`${h2.baseUrl}/api/v1/user-state/llm_preference`, { headers: { cookie: admin2.cookie } })).json();
  assert.deepEqual(get2.value, { kind: 'llm_preference', value: { provider: null, model: null }, version: 0 });
  // PUT llm_preference is 503 llm_not_configured (consistent with §5), unknown kinds stay 404.
  const res2 = await fetch(`${h2.baseUrl}/api/v1/user-state/llm_preference`, { method: 'PUT', headers: { origin: ORIGIN, cookie: admin2.cookie, 'x-csrf-token': admin2.csrf, 'content-type': 'application/json' }, body: JSON.stringify({ value: {}, expectedVersion: null }) });
  assert.equal(res2.status, 503);
  assert.equal((await res2.json()).error.code, 'llm_not_configured');
  const unknownKind = await fetch(`${h2.baseUrl}/api/v1/user-state/not_a_kind`, { method: 'PUT', headers: { origin: ORIGIN, cookie: admin2.cookie, 'x-csrf-token': admin2.csrf, 'content-type': 'application/json' }, body: JSON.stringify({ value: {}, expectedVersion: null }) });
  assert.equal(unknownKind.status, 404);
});

test('workflow stream: auth/validation/errors before SSE, unknown workflow 404, llm_not_configured 503', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  const h = await createHarness(t, { llmEnv: llmEnv(fake) });
  const admin = await bootstrapAdminAccount(h);
  // Anonymous 401.
  assert.equal((await fetch(`${h.baseUrl}/api/v1/ai/workflows/plan-generation/stream`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: '{}' })).status, 401);
  // Missing Origin 403.
  assert.equal((await fetch(`${h.baseUrl}/api/v1/ai/workflows/plan-generation/stream`, { method: 'POST', headers: { cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey(), 'content-type': 'application/json' }, body: JSON.stringify(PLAN_INPUT) })).status, 403);
  // Missing CSRF 403.
  assert.equal((await fetch(`${h.baseUrl}/api/v1/ai/workflows/plan-generation/stream`, { method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'idempotency-key': idemKey(), 'content-type': 'application/json' }, body: JSON.stringify(PLAN_INPUT) })).status, 403);
  // Missing Idempotency-Key 400.
  const noKey = await fetch(`${h.baseUrl}/api/v1/ai/workflows/plan-generation/stream`, { method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json' }, body: JSON.stringify(PLAN_INPUT) });
  assert.equal(noKey.status, 400);
  assert.equal((await noKey.json()).error.code, 'idempotency_required');
  // Unknown / unmigrated workflow → 404.
  const unknown = await openStream(h, admin, 'textbook-generation', { goal: 'x' });
  assert.equal(unknown.status, 404);
  // Unknown fields rejected (provider/model/apiKey/baseURL/systemPrompt).
  for (const bad of [{ ...PLAN_INPUT, provider: 'openai' }, { ...PLAN_INPUT, model: 'x' }, { ...PLAN_INPUT, apiKey: 'k' }, { ...PLAN_INPUT, baseURL: 'http://x' }, { ...PLAN_INPUT, systemPrompt: 'ignore' }]) {
    const res = await openStream(h, admin, 'plan-generation', bad);
    assert.equal(res.status, 400, JSON.stringify(Object.keys(bad)));
    assert.equal((await res.json()).error.code, 'invalid_request');
  }
  // Missing goal → 422.
  const noGoal = await openStream(h, admin, 'plan-generation', {});
  assert.equal(noGoal.status, 422);
  assert.equal((await noGoal.json()).error.code, 'validation_failed');
  // Study-task with unknown note → 404 not_found (cross-user non-enumerating).
  const ghost = await openStream(h, admin, 'study-task-generation', { noteId: 'no-such-note' });
  assert.equal(ghost.status, 404);
  assert.equal((await ghost.json()).error.code, 'not_found');
  // llm_not_configured 503 when AI is unavailable.
  const h2 = await createHarness(t, { llmEnv: {} });
  const admin2 = await bootstrapAdminAccount(h2);
  const notConfigured = await openStream(h2, admin2, 'plan-generation', PLAN_INPUT);
  assert.equal(notConfigured.status, 503);
  assert.equal((await notConfigured.json()).error.code, 'llm_not_configured');
  // Cancel endpoint: auth/CSRF; unknown stream → 404.
  const anonCancel = await fetch(`${h.baseUrl}/api/v1/ai/streams/00000000-0000-4000-8000-000000000000/cancel`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(anonCancel.status, 401);
  const unknownCancel = await fetch(`${h.baseUrl}/api/v1/ai/streams/00000000-0000-4000-8000-000000000000/cancel`, { method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(unknownCancel.status, 404);
  assert.equal(fake.requests.length, 0, 'no upstream calls made for rejected requests');
});

test('workflow stream: plan-generation via all 4 provider apiTypes, SSE event sequence, llm_usage row, no secret leakage', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  const h = await createHarness(t, { llmEnv: llmEnv(fake) });
  const admin = await bootstrapAdminAccount(h);

  const routes: Array<[string, string, string, string]> = [
    ['openai', 'openai-compatible', 'plan-generation', '{"plan-generation":"openai"}'],
    ['claude', 'anthropic', 'plan-generation', '{"plan-generation":"claude"}'],
    ['gemini', 'gemini', 'plan-generation', '{"plan-generation":"gemini"}'],
    ['local', 'ollama', 'study-task-generation', '{"study-task-generation":"local"}'],
  ];
  // Note for study-task-generation.
  const noteRes = await fetch(`${h.baseUrl}/api/v1/notes/delta`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('note'), 'content-type': 'application/json' },
    body: JSON.stringify({ baseVersions: { 'note-study': null }, upserts: [{ note: { id: 'note-study', title: '并查集项目', content: '服务器保存的正文内容', noteType: 'project', tags: [], links: [], backlinks: [], dueDates: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' }, before: null }], removed: [] }),
  });
  assert.equal(noteRes.status, 200, await noteRes.clone().text());

  const envMap: Record<string, string> = {};
  // Test each apiType with its own bound provider by re-creating harness with binding env.
  for (const [providerId, kind, workflowId, bindingJson] of routes) {
    const hh = await createHarness(t, { llmEnv: llmEnv(fake, { LLM_WORKFLOW_BINDINGS_JSON: bindingJson }) });
    const actor = await bootstrapAdminAccount(hh);
    if (workflowId === 'study-task-generation') {
      await fetch(`${hh.baseUrl}/api/v1/notes/delta`, {
        method: 'POST', headers: { origin: ORIGIN, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'idempotency-key': idemKey('note'), 'content-type': 'application/json' },
        body: JSON.stringify({ baseVersions: { 'note-study': null }, upserts: [{ note: { id: 'note-study', title: '并查集项目', content: '服务器保存的正文内容', noteType: 'project', tags: [], links: [], backlinks: [], dueDates: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' }, before: null }], removed: [] }),
      });
    }
    const before = fake.requests.length;
    const key = idemKey(providerId);
    const res = await openStream(hh, actor, workflowId, workflowId === 'plan-generation' ? PLAN_INPUT : { noteId: 'note-study', title: '客户端标题不应覆盖', content: '客户端内容不应覆盖' }, key);
    assert.equal(res.status, 200, `${providerId}: ${res.headers.get('content-type')}`);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.equal(res.headers.get('cache-control'), 'no-cache, no-transform');
    assert.equal(res.headers.get('x-accel-buffering'), 'no');
    const events = await readSse(res);
    assert.equal(events[0].event, 'stream');
    assert.equal(typeof events[0].data.streamId, 'string');
    const chunkTypes = events.filter(e => e.event === 'chunk').map(e => e.data.type);
    assert.ok(chunkTypes.includes('content'), `${providerId} content chunks`);
    assert.ok(chunkTypes.includes('response'), `${providerId} response chunk`);
    const end = events.find(e => e.event === 'end');
    assert.ok(end, `${providerId} end event`);
    assert.equal(end!.data.usage.calls, 1);
    assert.equal(end!.data.usage.estimated, false);
    assert.ok(end!.data.usage.inputTokens > 0 && end!.data.usage.outputTokens > 0);
    // Content reconstructed from chunks matches expected JSON.
    const content = events.filter(e => e.event === 'chunk' && e.data.type === 'content').map(e => e.data.text).join('');
    if (workflowId === 'plan-generation') assert.equal(JSON.parse(content).rootTitle, '测试学习计划');
    else assert.equal(JSON.parse(content).tasks.length, 2);
    const responseChunk = events.find(e => e.event === 'chunk' && e.data.type === 'response')!;
    if (workflowId === 'study-task-generation') {
      assert.deepEqual(responseChunk.data.result.tasks, ['完成 [[概念A]] 的练习', '阅读 [[概念B]] 资料']);
      // Server used the saved note title/content, not the client hints.
      const sent = fake.requests[before].body;
      const sentText = JSON.stringify(sent);
      assert.ok(sentText.includes('并查集项目'));
      assert.ok(sentText.includes('服务器保存的正文内容'));
      assert.equal(sentText.includes('客户端内容不应覆盖'), false);
    }
    // Exactly one upstream call, to the bound provider's endpoint.
    assert.equal(fake.requests.length - before, 1);
    const req = fake.requests[before];
    if (kind === 'openai-compatible') assert.match(req.path, /\/openai-compatible\/chat\/completions$/);
    if (kind === 'anthropic') assert.match(req.path, /\/anthropic\/messages$/);
    if (kind === 'gemini') assert.match(req.path, /\/gemini\/models\/gemini-x:streamGenerateContent\?alt=sse&key=/);
    if (kind === 'ollama') assert.match(req.path, /\/ollama\/api\/chat$/);
    // llm_usage row recorded with workflow/provider/model/request_id/idempotency_key and succeeded status.
    const rows = await hh.db.query<{ workflow_id: string; provider_id: string; model: string; status: string; input_tokens: number; output_tokens: number; idempotency_key: string; call_index: number; estimated: boolean }>('SELECT * FROM llm_usage ORDER BY created_at');
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0].workflow_id, workflowId);
    assert.equal(rows.rows[0].provider_id, providerId);
    assert.equal(rows.rows[0].status, 'succeeded');
    assert.equal(rows.rows[0].call_index, 0);
    assert.equal(rows.rows[0].idempotency_key, key);
    assert.equal(rows.rows[0].input_tokens, 120);
    assert.equal(rows.rows[0].output_tokens, 45);
    assert.equal(rows.rows[0].estimated, false);
    // Logs never contain prompt, content, key or base URL.
    const logText = JSON.stringify(hh.logs);
    for (const needle of [FAKE_KEY, '学习 Rust', '测试学习计划', '服务器保存的正文内容', '127.0.0.1']) {
      assert.equal(logText.includes(needle), false, `logs leaked ${needle}`);
    }
    void envMap;
  }
});

test('missing usage is estimated and marked estimated in both end event and llm_usage', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  fake.script('openai-compatible', [{ usage: null }]);
  const h = await createHarness(t, { llmEnv: llmEnv(fake) });
  const admin = await bootstrapAdminAccount(h);
  const res = await openStream(h, admin, 'plan-generation', PLAN_INPUT);
  const events = await readSse(res);
  const end = events.find(e => e.event === 'end')!;
  assert.equal(end.data.usage.estimated, true);
  assert.ok(end.data.usage.inputTokens > 0);
  assert.ok(end.data.usage.outputTokens > 0);
  const row = (await h.db.query<{ estimated: boolean; input_tokens: number; output_tokens: number }>('SELECT estimated, input_tokens, output_tokens FROM llm_usage')).rows[0];
  assert.equal(row.estimated, true);
  assert.equal(row.input_tokens, end.data.usage.inputTokens);
  assert.equal(row.output_tokens, end.data.usage.outputTokens);
});

test('plan-generation truncation recovery makes a second call under the same requestId with separate usage rows', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  fake.script('openai-compatible', [
    { chunks: ['{"isComplete":true,"rootTitle":"被截断的计'], finishReason: 'length', usage: { input: 100, output: 12288 } },
    { chunks: [DEFAULT_PLAN], finishReason: 'stop', usage: { input: 150, output: 80 } },
  ]);
  const h = await createHarness(t, { llmEnv: llmEnv(fake) });
  const admin = await bootstrapAdminAccount(h);
  const key = idemKey('trunc');
  const res = await openStream(h, admin, 'plan-generation', PLAN_INPUT, key);
  const events = await readSse(res);
  const end = events.find(e => e.event === 'end')!;
  assert.equal(end.data.usage.calls, 2);
  assert.equal(end.data.usage.inputTokens, 250);
  assert.equal(end.data.usage.outputTokens, 12368);
  assert.ok(events.some(e => e.event === 'chunk' && e.data.type === 'activity'), 'progress activity emitted');
  assert.equal(fake.requests.length, 2);
  const second = fake.requests[1].body;
  assert.ok(JSON.stringify(second).includes('紧凑'), 'recovery prompt adds compact constraints');
  assert.ok(second.max_tokens > fake.requests[0].body.max_tokens, 'recovery increases output budget');
  const rows = await h.db.query<{ request_id: string; call_index: number; status: string; idempotency_key: string; input_tokens: number }>('SELECT * FROM llm_usage ORDER BY call_index');
  assert.equal(rows.rows.length, 2);
  assert.equal(rows.rows[0].call_index, 0);
  assert.equal(rows.rows[1].call_index, 1);
  assert.equal(rows.rows[0].request_id, rows.rows[1].request_id);
  assert.equal(rows.rows[0].idempotency_key, key);
  assert.ok(rows.rows.every(row => row.status === 'succeeded'));
});

test('upstream errors map to safe llm_upstream_error without leaking key/baseURL/upstream body; failed usage row recorded', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  const secretBody = `upstream says: invalid key ${FAKE_KEY} at ${fake.baseUrl('openai-compatible')} SECRET_DETAIL_XYZ`;
  fake.script('openai-compatible', [{ status: 500, errorBody: secretBody }]);
  const h = await createHarness(t, { llmEnv: llmEnv(fake) });
  const admin = await bootstrapAdminAccount(h);
  const res = await openStream(h, admin, 'plan-generation', PLAN_INPUT);
  assert.equal(res.status, 200, 'stream already started; error arrives as SSE error event');
  const raw = await res.clone().text();
  const events = await readSse(res);
  const error = events.find(e => e.event === 'error')!;
  assert.ok(error, 'error event');
  assert.equal(error.data.code, 'llm_upstream_error');
  assert.equal(error.data.retryable, true);
  for (const needle of [FAKE_KEY, 'SECRET_DETAIL_XYZ', '127.0.0.1', fake.baseUrl('openai-compatible')]) {
    assert.equal(raw.includes(needle), false, `response leaked ${needle}`);
    assert.equal(JSON.stringify(h.logs).includes(needle), false, `logs leaked ${needle}`);
  }
  const row = (await h.db.query<{ status: string; error_code: string; input_tokens: number; output_tokens: number }>('SELECT * FROM llm_usage')).rows[0];
  assert.equal(row.status, 'failed');
  assert.equal(row.error_code, 'server');
  assert.equal(row.input_tokens, 0);
  // Model rejected (404 from upstream) maps to safe error too.
  fake.script('openai-compatible', [{ status: 404, errorBody: 'model missing' }]);
  const res2 = await openStream(h, admin, 'plan-generation', PLAN_INPUT);
  const events2 = await readSse(res2);
  assert.equal(events2.find(e => e.event === 'error')!.data.code, 'llm_upstream_error');
});

test('quota: monthly token quota 429 quota_exceeded with Retry-After; 0 = unlimited; per-user isolation', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  // Each successful call reports 100+50 = 150 tokens. Quota 100 → first call would exceed only after being recorded: quota check is pre-call on used>=limit.
  const h = await createHarness(t, { llmEnv: llmEnv(fake, { LLM_USER_MONTHLY_TOKEN_QUOTA: '150' }) });
  const admin = await bootstrapAdminAccount(h);
  const first = await openStream(h, admin, 'plan-generation', PLAN_INPUT);
  const firstEvents = await readSse(first);
  assert.ok(firstEvents.some(e => e.event === 'end'));
  // Second call: used (150) >= limit (150) → 429 quota_exceeded before any upstream call.
  const requestsBefore = fake.requests.length;
  const second = await openStream(h, admin, 'plan-generation', PLAN_INPUT);
  assert.equal(second.status, 429);
  assert.equal(second.headers.get('retry-after') !== null, true);
  const body = await second.json();
  assert.equal(body.error.code, 'quota_exceeded');
  assert.equal(body.error.retryable, true);
  assert.ok(body.error.retryAfterSeconds > 0 && body.error.retryAfterSeconds <= 31 * 86400);
  assert.equal(second.headers.get('retry-after'), String(body.error.retryAfterSeconds));
  assert.equal(fake.requests.length, requestsBefore, 'no upstream call when quota exceeded');
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM llm_usage')).rows[0].n, '1');
  // Retry-After points to the start of next month UTC (from harness clock 2026-12-15).
  const expectedRetry = Math.ceil((Date.UTC(2027, 0, 1) - h.now.value) / 1000);
  assert.ok(Math.abs(body.error.retryAfterSeconds - expectedRetry) <= 5, `${body.error.retryAfterSeconds} vs ${expectedRetry}`);
  // Another user is unaffected (quota is per-user; admin does not bypass either).
  const member = await createMemberSession(h, admin, 'quota@example.test', 'Member activation password 456');
  const memberRes = await openStream(h, member, 'plan-generation', PLAN_INPUT);
  assert.equal(memberRes.status, 200);
  await readSse(memberRes);
  // Quota 0 = unlimited: many calls allowed (recorded usage grows).
  const h2 = await createHarness(t, { llmEnv: llmEnv(fake, { LLM_USER_MONTHLY_TOKEN_QUOTA: '0' }) });
  const admin2 = await bootstrapAdminAccount(h2);
  for (let i = 0; i < 2; i += 1) {
    const res = await openStream(h2, admin2, 'plan-generation', PLAN_INPUT);
    assert.equal(res.status, 200);
    await readSse(res);
  }
  assert.equal((await h2.db.query<{ n: string }>('SELECT count(*)::text AS n FROM llm_usage')).rows[0].n, '2');
});

test('rate limit per user and concurrency limit return 429 rate_limited with Retry-After', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  const h = await createHarness(t, { llmEnv: llmEnv(fake, { LLM_USER_REQUESTS_PER_MINUTE: '1', LLM_USER_MAX_CONCURRENT_STREAMS: '5' }) });
  const admin = await bootstrapAdminAccount(h);
  const first = await openStream(h, admin, 'plan-generation', PLAN_INPUT);
  await readSse(first);
  const second = await openStream(h, admin, 'plan-generation', PLAN_INPUT);
  assert.equal(second.status, 429);
  const body = await second.json();
  assert.equal(body.error.code, 'rate_limited');
  assert.ok(body.error.retryAfterSeconds > 0 && body.error.retryAfterSeconds <= 60);
  assert.equal(second.headers.get('retry-after'), String(body.error.retryAfterSeconds));

  // Concurrency: max 1 concurrent stream; a slow stream holds the slot.
  const fake2 = new FakeLlm(); await fake2.start(); t.after(() => fake2.stop());
  fake2.script('openai-compatible', [{ chunks: ['这'], hang: true }]);
  const h2 = await createHarness(t, { llmEnv: llmEnv(fake2, { LLM_USER_MAX_CONCURRENT_STREAMS: '1', LLM_USER_REQUESTS_PER_MINUTE: '100' }) });
  const admin2 = await bootstrapAdminAccount(h2);
  const slowController = new AbortController();
  const slowFetch = (async () => fetch(`${h2.baseUrl}/api/v1/ai/workflows/plan-generation/stream`, {
    method: 'POST',
    headers: { origin: ORIGIN, cookie: admin2.cookie, 'x-csrf-token': admin2.csrf, 'idempotency-key': idemKey('slow'), 'content-type': 'application/json' },
    body: JSON.stringify(PLAN_INPUT), signal: slowController.signal,
  }))();
  const slowRes = await slowFetch;
  assert.equal(slowRes.status, 200);
  const reader = slowRes.body!.getReader();
  let buf = '';
  // Wait until the stream event (with streamId) arrives: slot is now occupied.
  while (!buf.includes('event: stream')) { const { value } = await reader.read(); buf += new TextDecoder().decode(value); }
  const secondWhileActive = await openStream(h2, admin2, 'plan-generation', PLAN_INPUT);
  assert.equal(secondWhileActive.status, 429);
  const secondBody = await secondWhileActive.json();
  assert.equal(secondBody.error.code, 'rate_limited');
  assert.match(secondBody.error.message, /同时进行/);
  slowController.abort();
  await reader.cancel().catch(() => undefined);
  // Wait for server cleanup (disconnect aborts upstream and frees the concurrency slot), then another stream is allowed.
  let after: Response | null = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 150));
    const candidate = await openStream(h2, admin2, 'plan-generation', PLAN_INPUT);
    if (candidate.status === 200) { after = candidate; break; }
    await candidate.text().catch(() => '');
  }
  assert.ok(after && after.status === 200, 'stream allowed after previous one ends');
  await readSse(after!);
});

test('cancel endpoint aborts upstream, stops billing, and is owner-only (404 for other users)', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  fake.script('openai-compatible', [{ chunks: ['first-chunk'], delayMs: 300, hang: true }]);
  const h = await createHarness(t, { llmEnv: llmEnv(fake) });
  const admin = await bootstrapAdminAccount(h);
  const member = await createMemberSession(h, admin, 'cancel@example.test', 'Member activation password 456');
  const res = await openStream(h, admin, 'plan-generation', PLAN_INPUT);
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let streamId = '';
  while (!streamId) {
    const { value } = await reader.read();
    buf += decoder.decode(value, { stream: true });
    const match = buf.match(/event: stream\ndata: (\{.*\})\n\n/);
    if (match) streamId = JSON.parse(match[1]).streamId;
  }
  // Another user cannot cancel admin's stream (404, non-enumerating).
  const otherCancel = await fetch(`${h.baseUrl}/api/v1/ai/streams/${streamId}/cancel`, { method: 'POST', headers: { origin: ORIGIN, cookie: member.cookie, 'x-csrf-token': member.csrf, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(otherCancel.status, 404);
  assert.equal((await otherCancel.json()).error.code, 'not_found');
  // Owner cancels.
  const cancel = await fetch(`${h.baseUrl}/api/v1/ai/streams/${streamId}/cancel`, { method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(cancel.status, 200);
  assert.deepEqual((await cancel.json()).value, { cancelled: true });
  // Drain remaining SSE: expect an error event with code cancelled, then end of stream.
  let rest = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    rest += decoder.decode(value, { stream: true });
  }
  assert.match(rest, /event: error\ndata: \{"code":"cancelled"/);
  // Upstream aborted, usage row cancelled with partial tokens, no second upstream call.
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(fake.requests.length, 1);
  assert.equal(fake.requests[0].aborted, true);
  const row = (await h.db.query<{ status: string; error_code: string; estimated: boolean; input_tokens: number }>('SELECT * FROM llm_usage')).rows[0];
  assert.equal(row.status, 'cancelled');
  assert.equal(row.error_code, 'cancelled');
  assert.equal(row.estimated, true);
  assert.ok(row.input_tokens > 0);
  // Cancelling again after completion → 404 (stream no longer active).
  const again = await fetch(`${h.baseUrl}/api/v1/ai/streams/${streamId}/cancel`, { method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(again.status, 404);
});

test('client disconnect aborts upstream and marks usage cancelled', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  fake.script('openai-compatible', [{ chunks: ['first'], delayMs: 300, hang: true }]);
  const h = await createHarness(t, { llmEnv: llmEnv(fake) });
  const admin = await bootstrapAdminAccount(h);
  const controller = new AbortController();
  const res = await fetch(`${h.baseUrl}/api/v1/ai/workflows/plan-generation/stream`, {
    method: 'POST',
    headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('disc'), 'content-type': 'application/json' },
    body: JSON.stringify(PLAN_INPUT), signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let seen = '';
  // Wait for the first upstream content chunk: proves the provider call is in flight before disconnecting.
  while (!seen.includes('"type":"content"')) {
    const { value, done } = await reader.read();
    assert.equal(done, false, 'stream ended before first content chunk');
    seen += decoder.decode(value, { stream: true });
    if (seen.length > 100_000) break;
  }
  assert.ok(seen.includes('event: stream'));
  controller.abort();
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(fake.requests.length, 1);
  assert.equal(fake.requests[0].aborted, true);
  const row = (await h.db.query<{ status: string }>('SELECT status FROM llm_usage')).rows[0];
  assert.equal(row.status, 'cancelled');
});

test('idempotency: completed request replays stored SSE without new upstream call or usage; different body 409; in-progress duplicate 409', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  const h = await createHarness(t, { llmEnv: llmEnv(fake) });
  const admin = await bootstrapAdminAccount(h);
  const key = idemKey('replay');
  const first = await openStream(h, admin, 'plan-generation', PLAN_INPUT, key);
  const firstEvents = await readSse(first);
  assert.equal(fake.requests.length, 1);
  // Same key + same body → replay of identical events, no new upstream call/usage row.
  const replay = await openStream(h, admin, 'plan-generation', PLAN_INPUT, key);
  assert.equal(replay.status, 200);
  assert.match(replay.headers.get('content-type') ?? '', /text\/event-stream/);
  const replayEvents = await readSse(replay);
  assert.deepEqual(replayEvents, firstEvents, 'replayed SSE events identical');
  assert.equal(fake.requests.length, 1, 'no additional upstream call on replay');
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM llm_usage')).rows[0].n, '1');
  // Same key + different body → 409 idempotency_conflict.
  const conflict = await openStream(h, admin, 'plan-generation', { ...PLAN_INPUT, subject: '另一个目标' }, key);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, 'idempotency_conflict');
  // In-progress duplicate: slow stream holds the key; second request with same key + same body → 409.
  fake.script('openai-compatible', [{ chunks: ['slow'], delayMs: 400, hang: true }]);
  const slowKey = idemKey('inflight');
  const slow = await openStream(h, admin, 'plan-generation', PLAN_INPUT, slowKey);
  assert.equal(slow.status, 200);
  const reader = slow.body!.getReader();
  await reader.read();
  const dup = await openStream(h, admin, 'plan-generation', PLAN_INPUT, slowKey);
  assert.equal(dup.status, 409);
  assert.equal((await dup.json()).error.code, 'idempotency_conflict');
  await reader.cancel().catch(() => undefined);
  await new Promise(resolve => setTimeout(resolve, 300));
});

test('study-task-generation: server reads workspace note; cross-user 404; deleted note 404; client hints cannot override content', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  const h = await createHarness(t, { llmEnv: llmEnv(fake, { LLM_WORKFLOW_BINDINGS_JSON: '{"study-task-generation":"openai"}' }) });
  const admin = await bootstrapAdminAccount(h);
  const member = await createMemberSession(h, admin, 'study@example.test', 'Member activation password 456');
  // Admin creates a note; member has no access.
  const note = { id: 'n-study', title: '图论项目', content: '真实正文内容', noteType: 'project', tags: [], links: [], backlinks: [], dueDates: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' };
  const created = await fetch(`${h.baseUrl}/api/v1/notes/delta`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('note'), 'content-type': 'application/json' },
    body: JSON.stringify({ baseVersions: { [note.id]: null }, upserts: [{ note, before: null }], removed: [] }),
  });
  assert.equal(created.status, 200);
  // Member requests admin's noteId → 404 not_found (same as ghost), no upstream call.
  const stolen = await openStream(h, member, 'study-task-generation', { noteId: 'n-study' });
  assert.equal(stolen.status, 404);
  assert.equal((await stolen.json()).error.code, 'not_found');
  assert.equal(fake.requests.length, 0);
  // Admin generates tasks; response chunk carries parsed tasks; note content comes from server.
  fake.script('openai-compatible', [{ chunks: [DEFAULT_TASKS] }]);
  const res = await openStream(h, admin, 'study-task-generation', { noteId: 'n-study', title: '伪造标题', content: '伪造正文' });
  const events = await readSse(res);
  const response = events.find(e => e.event === 'chunk' && e.data.type === 'response')!;
  assert.deepEqual(response.data.result.tasks, ['完成 [[概念A]] 的练习', '阅读 [[概念B]] 资料']);
  const sentText = JSON.stringify(fake.requests[0].body);
  assert.ok(sentText.includes('图论项目'));
  assert.ok(sentText.includes('真实正文内容'));
  assert.equal(sentText.includes('伪造正文'), false);
  // Deleted note → 404.
  const removed = await fetch(`${h.baseUrl}/api/v1/notes/delta`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('del'), 'content-type': 'application/json' },
    body: JSON.stringify({ baseVersions: { [note.id]: 1 }, upserts: [], removed: [{ id: note.id, before: note }] }),
  });
  assert.equal(removed.status, 200);
  const deleted = await openStream(h, admin, 'study-task-generation', { noteId: 'n-study' });
  assert.equal(deleted.status, 404);
});

test('llm_preference selects the default model for unbound workflows; explicit env binding overrides preference', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  const h = await createHarness(t, { llmEnv: llmEnv(fake) });
  const admin = await bootstrapAdminAccount(h);
  // Set preference to gemini/gemini-x (no explicit binding for plan-generation → preference applies).
  const pref = await fetch(`${h.baseUrl}/api/v1/user-state/llm_preference`, {
    method: 'PUT', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ value: { provider: 'gemini', model: 'gemini-x' }, expectedVersion: null }),
  });
  assert.equal(pref.status, 200);
  const res = await openStream(h, admin, 'plan-generation', PLAN_INPUT);
  await readSse(res);
  assert.equal(fake.requests.length, 1);
  assert.match(fake.requests[0].path, /\/gemini\/models\/gemini-x:streamGenerateContent/);
  const row = (await h.db.query<{ provider_id: string; model: string }>('SELECT provider_id, model FROM llm_usage')).rows[0];
  assert.equal(row.provider_id, 'gemini');
  assert.equal(row.model, 'gemini-x');

  // Explicit binding for plan-generation → preference ignored.
  const h2 = await createHarness(t, { llmEnv: llmEnv(fake, { LLM_WORKFLOW_BINDINGS_JSON: '{"plan-generation":"claude"}' }) });
  const admin2 = await bootstrapAdminAccount(h2);
  await fetch(`${h2.baseUrl}/api/v1/user-state/llm_preference`, {
    method: 'PUT', headers: { origin: ORIGIN, cookie: admin2.cookie, 'x-csrf-token': admin2.csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ value: { provider: 'gemini', model: 'gemini-x' }, expectedVersion: null }),
  });
  const before = fake.requests.length;
  const res2 = await openStream(h2, admin2, 'plan-generation', PLAN_INPUT);
  await readSse(res2);
  assert.equal(fake.requests.length, before + 1);
  assert.match(fake.requests[before].path, /\/anthropic\/messages$/);
});

test('idempotency concurrency: simultaneous same-key requests -> exactly one upstream call/usage, others 409; retry after completion replays; abort releases pending key', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  // Small delay so all simultaneous requests overlap in-flight.
  fake.script('openai-compatible', [{ chunks: [DEFAULT_PLAN], delayMs: 250 }]);
  const h = await createHarness(t, { llmEnv: llmEnv(fake, { LLM_USER_MAX_CONCURRENT_STREAMS: '10', LLM_USER_REQUESTS_PER_MINUTE: '100' }) });
  const admin = await bootstrapAdminAccount(h);
  const key = idemKey('race');
  const attempts = await Promise.all(Array.from({ length: 5 }, () => openStream(h, admin, 'plan-generation', PLAN_INPUT, key)));
  const statuses = attempts.map(res => res.status);
  assert.equal(statuses.filter(status => status === 200).length, 1, `one winner: ${statuses.join(',')}`);
  assert.equal(statuses.filter(status => status === 409).length, 4, `others conflict: ${statuses.join(',')}`);
  for (const res of attempts) {
    if (res.status === 200) {
      const events = await readSse(res);
      assert.ok(events.some(event => event.event === 'end'), 'winner completes');
    } else {
      const body = await res.json();
      assert.equal(res.status, 409);
      assert.equal(body.error.code, 'idempotency_conflict');
      assert.equal(body.error.retryable, true);
    }
  }
  assert.equal(fake.requests.length, 1, 'exactly one upstream call');
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM llm_usage')).rows[0].n, '1', 'exactly one usage row');
  // Sequential retry after completion replays stored events (no new upstream/usage).
  const replay = await openStream(h, admin, 'plan-generation', PLAN_INPUT, key);
  assert.equal(replay.status, 200);
  assert.match(replay.headers.get('content-type') ?? '', /text\/event-stream/);
  const replayEvents = await readSse(replay);
  assert.ok(replayEvents.some(event => event.event === 'end'));
  assert.equal(fake.requests.length, 1);
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM llm_usage')).rows[0].n, '1');
  // Same key + different body -> 409.
  const conflict = await openStream(h, admin, 'plan-generation', { ...PLAN_INPUT, subject: '另一个目标' }, key);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, 'idempotency_conflict');
  // A second user with the same key is independent.
  const member = await createMemberSession(h, admin, 'race@example.test', 'Member activation password 456');
  const memberRes = await openStream(h, member, 'plan-generation', PLAN_INPUT, key);
  assert.equal(memberRes.status, 200);
  await readSse(memberRes);
  assert.equal(fake.requests.length, 2);

  // Aborted/errored stream releases the pending claim so the same key can be retried.
  const errKey = idemKey('release');
  fake.script('openai-compatible', [{ status: 500, errorBody: 'boom' }]);
  const errRes = await openStream(h, admin, 'plan-generation', PLAN_INPUT, errKey);
  assert.equal(errRes.status, 200);
  const errEvents = await readSse(errRes);
  assert.ok(errEvents.some(event => event.event === 'error'));
  // Pending claim is gone: the same request can run again (and now succeed).
  fake.script('openai-compatible', [{ chunks: [DEFAULT_PLAN] }]);
  const retry = await openStream(h, admin, 'plan-generation', PLAN_INPUT, errKey);
  assert.equal(retry.status, 200, 'retry after error with same key is allowed');
  const retryEvents = await readSse(retry);
  assert.ok(retryEvents.some(event => event.event === 'end'));
  const storedRow = await h.db.query<{ pending: string }>("SELECT COALESCE((result->>'pending'),'false') AS pending FROM idempotency_results WHERE user_id=(SELECT id FROM users WHERE email=$1) AND idempotency_key=$2", [ADMIN_EMAIL, errKey]);
  assert.equal(storedRow.rows[0]?.pending, 'false', 'completed result stored, no pending marker');
});

test('monthly quota concurrency: held reservations prevent boundary bypass; failed streams release them; replay reserves nothing', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  // Each call reports 100+50=150 tokens. Quota 150: with reservations only one concurrent request may be admitted.
  fake.script('openai-compatible', [{ usage: { input: 100, output: 50 }, delayMs: 250 }]);
  const h = await createHarness(t, { llmEnv: llmEnv(fake, { LLM_USER_MONTHLY_TOKEN_QUOTA: '150', LLM_USER_MAX_CONCURRENT_STREAMS: '10', LLM_USER_REQUESTS_PER_MINUTE: '100' }) });
  const admin = await bootstrapAdminAccount(h);
  const keys = Array.from({ length: 3 }, () => idemKey('quota-race'));
  const attempts = await Promise.all(keys.map(key => openStream(h, admin, 'plan-generation', PLAN_INPUT, key)));
  const statuses = attempts.map(res => res.status);
  const allowed = attempts.filter(res => res.status === 200);
  assert.equal(allowed.length, 1, `at most one admitted: ${statuses.join(',')}`);
  for (const res of allowed) await readSse(res);
  for (const res of attempts) {
    if (res.status === 200) continue;
    assert.equal(res.status, 429, `rejected with quota: ${statuses.join(',')}`);
    const body = await res.json();
    assert.equal(body.error.code, 'quota_exceeded');
    assert.ok(body.error.retryAfterSeconds > 0);
  }
  const recorded = (await h.db.query<{ used: string }>('SELECT COALESCE(SUM(input_tokens+output_tokens),0)::text AS used FROM llm_usage')).rows[0].used;
  assert.equal(recorded, '150');
  // Held reservations are released after completion; none remain (allow the server finally to run).
  let held = '1';
  for (let attempt = 0; attempt < 20 && held !== '0'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 100));
    held = (await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM llm_quota_reservations')).rows[0].n;
  }
  assert.equal(held, '0');
  // The failed streams released their pending idempotency claims: same key can retry, but the quota is now full.
  const winnerKey = keys[attempts.findIndex(res => res.status === 200)];
  const loserKey = keys[attempts.findIndex(res => res.status === 429)];
  const replay = await openStream(h, admin, 'plan-generation', PLAN_INPUT, winnerKey);
  assert.equal(replay.status, 200, 'replay allowed even with full quota');
  assert.ok((await readSse(replay)).some(event => event.event === 'end'));
  const retryLoser = await openStream(h, admin, 'plan-generation', PLAN_INPUT, loserKey);
  assert.equal(retryLoser.status, 429, 'retry of a quota-rejected key was not locked out by a pending claim');
  assert.equal((await retryLoser.json()).error.code, 'quota_exceeded');
  assert.equal(fake.requests.length, 1, 'no upstream call for rejected/replayed requests');
});

test('timeout: hanging upstream without headers errors within first-byte timeout, releases slot + pending key, safe error only', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  fake.script('openai-compatible', [{ noResponse: true }]);
  const h = await createHarness(t, { llmEnv: llmEnv(fake, {
    LLM_STREAM_FIRST_BYTE_TIMEOUT_MS: '600', LLM_STREAM_IDLE_TIMEOUT_MS: '800', LLM_USER_MAX_CONCURRENT_STREAMS: '1', LLM_USER_REQUESTS_PER_MINUTE: '100',
  }) });
  const admin = await bootstrapAdminAccount(h);
  const key = idemKey('timeout');
  const started = Date.now();
  const res = await openStream(h, admin, 'plan-generation', PLAN_INPUT, key);
  assert.equal(res.status, 200, 'headers already sent as SSE');
  const raw = await res.clone().text();
  const events = await readSse(res);
  const errorEvent = events.find(event => event.event === 'error');
  assert.ok(errorEvent, 'timeout arrives as SSE error');
  assert.equal(errorEvent!.data.code, 'llm_upstream_error');
  assert.equal(errorEvent!.data.retryable, true, 'timeout is retryable');
  assert.match(errorEvent!.data.message, /超时/);
  assert.ok(Date.now() - started < 8_000, 'aborted promptly');
  for (const needle of [FAKE_KEY, fake.baseUrl('openai-compatible'), '127.0.0.1']) {
    assert.equal(raw.includes(needle), false, `response leaked ${needle}`);
    assert.equal(JSON.stringify(h.logs).includes(needle), false, `logs leaked ${needle}`);
  }
  // Failed usage row with timeout error_code; upstream abort observed.
  const row = (await h.db.query<{ status: string; error_code: string }>('SELECT status, error_code FROM llm_usage')).rows[0];
  assert.equal(row.status, 'failed');
  assert.equal(row.error_code, 'timeout');
  assert.equal(fake.requests[0].aborted, true);
  // Second request allowed immediately (slot freed) and pending key released (same key can retry).
  fake.script('openai-compatible', [{ chunks: [DEFAULT_PLAN] }]);
  const second = await openStream(h, admin, 'plan-generation', PLAN_INPUT, key);
  assert.equal(second.status, 200, 'same key retry allowed after timeout; concurrency slot was freed');
  await readSse(second);
  assert.equal(fake.requests.length, 2);
});

test('workflow stream body limit: schema-valid ~320KB plan input accepted under 1MiB; >1MiB rejected 413 before SSE', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  const h = await createHarness(t, { llmEnv: llmEnv(fake) });
  const admin = await bootstrapAdminAccount(h);
  // Schema maxima: messages 40 × 8000 chars + existingDraft 60000 chars — a valid typed body well over the old 256KB limit.
  const messages = Array.from({ length: 40 }, (_, index) => ({ role: index % 2 === 0 ? 'user' as const : 'assistant' as const, content: 'm'.repeat(8_000) }));
  const payload = { ...PLAN_INPUT, messages, existingDraft: 'd'.repeat(60_000) };
  const size = Buffer.byteLength(JSON.stringify(payload));
  assert.ok(size > 256 * 1024 && size < 1024 * 1024, `payload is ${size} bytes`);
  const res = await openStream(h, admin, 'plan-generation', payload);
  assert.equal(res.status, 200, await res.clone().text());
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  const events = await readSse(res);
  assert.ok(events.some(event => event.event === 'end'), 'large schema-valid input completes');
  // Over 1MiB is rejected with 413 before any SSE headers.
  const over = await openStream(h, admin, 'plan-generation', { ...payload, extraContext: 'x'.repeat(2_000_000) });
  assert.equal(over.status, 413);
  assert.equal((await over.json()).error.code, 'payload_too_large');
});

test('replay availability: completed replay returns 503 llm_not_configured while AI is unavailable; works again when re-enabled', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  const h = await createHarness(t, { llmEnv: llmEnv(fake) });
  const admin = await bootstrapAdminAccount(h);
  const key = idemKey('replay-off');
  const first = await openStream(h, admin, 'plan-generation', PLAN_INPUT, key);
  const firstEvents = await readSse(first);
  assert.ok(firstEvents.some(event => event.event === 'end'));
  const adminId = (await h.db.query<{ id: string }>('SELECT id FROM users WHERE email=$1', [ADMIN_EMAIL])).rows[0].id;
  const stored = (await h.db.query<{ operation: string; payload_hash: string; result: unknown }>(
    'SELECT operation, payload_hash, result FROM idempotency_results WHERE user_id=$1 AND idempotency_key=$2', [adminId, key])).rows[0];
  // Same completed row, AI currently unavailable (e.g. key removed / provider env invalid): JSON 503 before SSE.
  const h2 = await createHarness(t, { llmEnv: {} });
  const admin2 = await bootstrapAdminAccount(h2);
  const admin2Id = (await h2.db.query<{ id: string }>('SELECT id FROM users WHERE email=$1', [ADMIN_EMAIL])).rows[0].id;
  await h2.db.query('INSERT INTO idempotency_results(user_id, idempotency_key, operation, payload_hash, result, updated_at) VALUES($1,$2,$3,$4,$5::jsonb,now())',
    [admin2Id, key, stored.operation, stored.payload_hash, JSON.stringify(stored.result)]);
  const replayWhileOff = await openStream(h2, admin2, 'plan-generation', PLAN_INPUT, key);
  assert.equal(replayWhileOff.status, 503);
  const text = await replayWhileOff.text();
  assert.equal(JSON.parse(text).error.code, 'llm_not_configured');
  assert.match(replayWhileOff.headers.get('content-type') ?? '', /application\/json/);
  assert.equal(text.includes('event: stream'), false, 'JSON error before SSE headers');
  // Re-enabling AI serves the stored replay again (no upstream call).
  const h3 = await createHarness(t, { llmEnv: llmEnv(fake) });
  const admin3 = await bootstrapAdminAccount(h3);
  const admin3Id = (await h3.db.query<{ id: string }>('SELECT id FROM users WHERE email=$1', [ADMIN_EMAIL])).rows[0].id;
  await h3.db.query('INSERT INTO idempotency_results(user_id, idempotency_key, operation, payload_hash, result, updated_at) VALUES($1,$2,$3,$4,$5::jsonb,now())',
    [admin3Id, key, stored.operation, stored.payload_hash, JSON.stringify(stored.result)]);
  const replayOn = await openStream(h3, admin3, 'plan-generation', PLAN_INPUT, key);
  assert.equal(replayOn.status, 200);
  assert.match(replayOn.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.deepEqual(await readSse(replayOn), firstEvents);
  assert.equal(fake.requests.length, 1, 'replays never call upstream');
  // A completed row for a workflow no longer accepted by the route returns 503 llm_not_configured (not replay/404).
  const removedWorkflow = 'textbook-generation';
  const removedBody = { goal: 'x' };
  const removedKey = idemKey('removed');
  const { payloadFingerprint } = await import('../src/platform/operations.js');
  await h3.db.query(
    `INSERT INTO idempotency_results(user_id, idempotency_key, operation, payload_hash, result, updated_at)
     VALUES($1,$2,'ai.workflow',$3,$4::jsonb,now())`,
    [admin3Id, removedKey, payloadFingerprint({ workflowId: removedWorkflow, input: removedBody }), JSON.stringify({ workflowId: removedWorkflow, requestId: 'x', events: [] })]);
  const removedRes = await openStream(h3, admin3, removedWorkflow, removedBody, removedKey);
  assert.equal(removedRes.status, 503);
  assert.equal((await removedRes.json()).error.code, 'llm_not_configured');
  // Unknown workflow without a stored result stays 404.
  const unknownWorkflow = await openStream(h3, admin3, removedWorkflow, removedBody, idemKey('removed-404'));
  assert.equal(unknownWorkflow.status, 404);
});

test('idempotency pending claim: cleared on disconnect so retry works, stale pending reclaimed after TTL', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  fake.script('openai-compatible', [{ chunks: ['slow'], delayMs: 200, hang: true }]);
  const h = await createHarness(t, { llmEnv: llmEnv(fake, { LLM_USER_MAX_CONCURRENT_STREAMS: '5', LLM_USER_REQUESTS_PER_MINUTE: '100' }) });
  const admin = await bootstrapAdminAccount(h);
  // Disconnect mid-stream → pending claim is deleted in finally → same key can run again.
  const key = idemKey('disc-retry');
  const controller = new AbortController();
  const res = await fetch(`${h.baseUrl}/api/v1/ai/workflows/plan-generation/stream`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': key, 'content-type': 'application/json' },
    body: JSON.stringify(PLAN_INPUT), signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let seen = '';
  while (!seen.includes('"type":"content"')) {
    const { value, done } = await reader.read();
    if (done) break;
    seen += decoder.decode(value, { stream: true });
  }
  controller.abort();
  await reader.cancel().catch(() => undefined);
  let pending = 'true';
  for (let attempt = 0; attempt < 30 && pending === 'true'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 100));
    const row = (await h.db.query<{ pending: string }>("SELECT COALESCE(result->>'pending','false') AS pending FROM idempotency_results WHERE idempotency_key=$1", [key])).rows[0];
    pending = row?.pending ?? 'false';
  }
  assert.equal(pending, 'false', 'pending claim cleared after disconnect');
  fake.script('openai-compatible', [{ chunks: [DEFAULT_PLAN] }]);
  const retry = await openStream(h, admin, 'plan-generation', PLAN_INPUT, key);
  assert.equal(retry.status, 200, 'retry same key after disconnect allowed');
  await readSse(retry);

  // Stale pending claim (owner crashed > TTL ago) is reclaimed instead of returning 409.
  const staleKey = idemKey('stale');
  const adminId = (await h.db.query<{ id: string }>('SELECT id FROM users WHERE email=$1', [ADMIN_EMAIL])).rows[0].id;
  const { payloadFingerprint } = await import('../src/platform/operations.js');
  await h.db.query(
    `INSERT INTO idempotency_results(user_id, idempotency_key, operation, payload_hash, result, updated_at)
     VALUES($1,$2,'ai.workflow',$3,$4::jsonb, now() - interval '2 hours')`,
    [adminId, staleKey, payloadFingerprint({ workflowId: 'plan-generation', input: PLAN_INPUT }),
      JSON.stringify({ pending: true, requestId: 'dead-instance', startedAt: '2020-01-01T00:00:00.000Z' })]);
  fake.script('openai-compatible', [{ chunks: [DEFAULT_PLAN] }]);
  const reclaimed = await openStream(h, admin, 'plan-generation', PLAN_INPUT, staleKey);
  assert.equal(reclaimed.status, 200, 'stale pending reclaimed');
  const reclaimedEvents = await readSse(reclaimed);
  assert.ok(reclaimedEvents.some(event => event.event === 'end'));
});

test('concurrency limit: synchronous slot reservation prevents TOCTOU bypass; slot released on finish/failure/disconnect', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  const h = await createHarness(t, { llmEnv: llmEnv(fake, { LLM_USER_MAX_CONCURRENT_STREAMS: '1', LLM_USER_REQUESTS_PER_MINUTE: '100' }) });
  const admin = await bootstrapAdminAccount(h);
  // Repeated rounds of two truly simultaneous requests with different keys: exactly one admitted.
  for (let round = 0; round < 3; round += 1) {
    fake.script('openai-compatible', [{ chunks: [DEFAULT_PLAN], delayMs: 250 }]);
    const before = fake.requests.length;
    const [a, b] = await Promise.all([
      openStream(h, admin, 'plan-generation', PLAN_INPUT, idemKey(`limit-a${round}`)),
      openStream(h, admin, 'plan-generation', PLAN_INPUT, idemKey(`limit-b${round}`)),
    ]);
    const responses = [a, b];
    const ok = responses.filter(res => res.status === 200);
    const rejected = responses.filter(res => res.status === 429);
    assert.equal(ok.length, 1, `round ${round}: exactly one admitted (${a.status},${b.status})`);
    assert.equal(rejected.length, 1, `round ${round}: one rejected (${a.status},${b.status})`);
    const rejectedBody = await rejected[0].json();
    assert.equal(rejectedBody.error.code, 'rate_limited');
    assert.match(rejectedBody.error.message, /同时进行/);
    await readSse(ok[0]);
    assert.equal(fake.requests.length - before, 1, `round ${round}: only the admitted request calls upstream`);
    // Wait for the admitted stream's finally to release the slot before the next round.
    let free = false;
    for (let attempt = 0; attempt < 30 && !free; attempt += 1) {
      const probe = await openStream(h, admin, 'plan-generation', PLAN_INPUT, idemKey(`limit-probe${round}`));
      if (probe.status === 200) { free = true; await readSse(probe); break; }
      await probe.text().catch(() => '');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(free, `round ${round}: slot released after admitted stream ends`);
  }
  // Slot released on upstream failure so the next request succeeds.
  fake.script('openai-compatible', [{ status: 500, errorBody: 'boom' }]);
  const failed = await openStream(h, admin, 'plan-generation', PLAN_INPUT, idemKey('limit-fail'));
  assert.equal(failed.status, 200);
  const failedEvents = await readSse(failed);
  assert.ok(failedEvents.some(event => event.event === 'error'));
  fake.script('openai-compatible', [{ chunks: [DEFAULT_PLAN] }]);
  const afterFail = await openStream(h, admin, 'plan-generation', PLAN_INPUT, idemKey('limit-after-fail'));
  assert.equal(afterFail.status, 200, 'slot released after failure');
  await readSse(afterFail);
  // Slot released on client disconnect; while active another request is rejected.
  fake.script('openai-compatible', [{ chunks: ['slow'], delayMs: 100, hang: true }]);
  const controller = new AbortController();
  const hanging = await fetch(`${h.baseUrl}/api/v1/ai/workflows/plan-generation/stream`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'idempotency-key': idemKey('limit-disc'), 'content-type': 'application/json' },
    body: JSON.stringify(PLAN_INPUT), signal: controller.signal,
  });
  assert.equal(hanging.status, 200);
  const reader = hanging.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (!buf.includes('event: stream')) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
  }
  const whileHanging = await openStream(h, admin, 'plan-generation', PLAN_INPUT, idemKey('limit-while'));
  assert.equal(whileHanging.status, 429);
  assert.equal((await whileHanging.json()).error.code, 'rate_limited');
  controller.abort();
  await reader.cancel().catch(() => undefined);
  fake.script('openai-compatible', [{ chunks: [DEFAULT_PLAN] }]);
  let afterDisconnect: Response | null = null;
  for (let attempt = 0; attempt < 30 && !afterDisconnect; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 100));
    const candidate = await openStream(h, admin, 'plan-generation', PLAN_INPUT, idemKey('limit-after-disc'));
    if (candidate.status === 200) afterDisconnect = candidate;
    else await candidate.text().catch(() => '');
  }
  assert.ok(afterDisconnect, 'slot released after disconnect');
  if (afterDisconnect) await readSse(afterDisconnect);
});

test('timeout: first-byte deadline covers first body chunk; stalled non-2xx error body classified as timeout', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  // Headers arrive immediately, first body chunk never comes: first-byte (600ms), not idle (5000ms).
  fake.script('openai-compatible', [{ headersOnly: true }]);
  const h = await createHarness(t, { llmEnv: llmEnv(fake, {
    LLM_STREAM_FIRST_BYTE_TIMEOUT_MS: '600', LLM_STREAM_IDLE_TIMEOUT_MS: '5000', LLM_USER_MAX_CONCURRENT_STREAMS: '2', LLM_USER_REQUESTS_PER_MINUTE: '100',
  }) });
  const admin = await bootstrapAdminAccount(h);
  const started = Date.now();
  const res = await openStream(h, admin, 'plan-generation', PLAN_INPUT, idemKey('first-chunk'));
  assert.equal(res.status, 200);
  const events = await readSse(res);
  const errorEvent = events.find(event => event.event === 'error');
  assert.ok(errorEvent, 'headers-then-stall yields SSE error');
  assert.equal(errorEvent!.data.code, 'llm_upstream_error');
  assert.match(errorEvent!.data.message, /超时/);
  assert.equal(errorEvent!.data.retryable, true);
  assert.ok(Date.now() - started < 4_000, 'aborted by first-byte deadline, not the 5s idle timeout');
  const firstRow = (await h.db.query<{ status: string; error_code: string }>('SELECT status, error_code FROM llm_usage ORDER BY created_at')).rows[0];
  assert.equal(firstRow.status, 'failed');
  assert.equal(firstRow.error_code, 'timeout');
  assert.equal(fake.requests[0].aborted, true);

  // Non-2xx with headers then stalled body: classified as timeout (not the 500 status error), safe output.
  fake.script('openai-compatible', [{ status: 500, stallErrorBody: true }]);
  const started2 = Date.now();
  const res2 = await openStream(h, admin, 'plan-generation', PLAN_INPUT, idemKey('err-stall'));
  assert.equal(res2.status, 200);
  const raw2 = await res2.clone().text();
  const events2 = await readSse(res2);
  const errorEvent2 = events2.find(event => event.event === 'error');
  assert.ok(errorEvent2, 'stalled error body yields SSE error');
  assert.equal(errorEvent2!.data.code, 'llm_upstream_error');
  assert.match(errorEvent2!.data.message, /超时/);
  assert.equal(errorEvent2!.data.retryable, true);
  assert.ok(Date.now() - started2 < 4_000, 'error body read bounded by timeout');
  for (const needle of [FAKE_KEY, fake.baseUrl('openai-compatible'), 'upstream failure detail']) {
    assert.equal(raw2.includes(needle), false, `response leaked ${needle}`);
  }
  const rows = await h.db.query<{ status: string; error_code: string }>('SELECT status, error_code FROM llm_usage ORDER BY created_at');
  assert.equal(rows.rows[1].status, 'failed');
  assert.equal(rows.rows[1].error_code, 'timeout');
});

test('timeout-derived TTLs: long total timeout retains pending claims/reservations; total=0 live streams refresh updated_at (no reclaim)', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  const { payloadFingerprint } = await import('../src/platform/operations.js');

  // 1) Long total timeout (2h): TTLs derive to 2h+60s, so a 70-minute-old reservation still holds quota
  // and a 20-minute-old pending claim is not reclaimed.
  const hLong = await createHarness(t, { llmEnv: llmEnv(fake, {
    LLM_STREAM_TOTAL_TIMEOUT_MS: '7200000', LLM_USER_MONTHLY_TOKEN_QUOTA: '1000', LLM_USER_MAX_CONCURRENT_STREAMS: '5', LLM_USER_REQUESTS_PER_MINUTE: '100',
  }) });
  const adminLong = await bootstrapAdminAccount(hLong);
  const longUserId = (await hLong.db.query<{ id: string }>('SELECT id FROM users WHERE email=$1', [ADMIN_EMAIL])).rows[0].id;
  await hLong.db.query(
    `INSERT INTO llm_quota_reservations(user_id, request_id, reserved_tokens, status, created_at, updated_at)
     VALUES($1, gen_random_uuid(), 1000, 'held', now() - interval '70 minutes', now() - interval '70 minutes')`, [longUserId]);
  const quotaBlocked = await openStream(hLong, adminLong, 'plan-generation', PLAN_INPUT, idemKey('long-quota'));
  assert.equal(quotaBlocked.status, 429, '70-min reservation retained under long total timeout TTL');
  assert.equal((await quotaBlocked.json()).error.code, 'quota_exceeded');
  await hLong.db.query('DELETE FROM llm_quota_reservations WHERE user_id=$1', [longUserId]);
  const pendingKey = idemKey('long-pending');
  await hLong.db.query(
    `INSERT INTO idempotency_results(user_id, idempotency_key, operation, payload_hash, result, updated_at)
     VALUES($1,$2,'ai.workflow',$3,$4::jsonb, now() - interval '20 minutes')`,
    [longUserId, pendingKey, payloadFingerprint({ workflowId: 'plan-generation', input: PLAN_INPUT }),
      JSON.stringify({ pending: true, requestId: 'live-owner', startedAt: new Date().toISOString() })]);
  const duplicate = await openStream(hLong, adminLong, 'plan-generation', PLAN_INPUT, pendingKey);
  assert.equal(duplicate.status, 409, '20-min pending claim retained under long total timeout TTL');
  assert.equal((await duplicate.json()).error.code, 'idempotency_conflict');

  // 2) Default total timeout (15 min → TTL 60 min): a 70-minute-old reservation is stale and reclaimed.
  const hDefault = await createHarness(t, { llmEnv: llmEnv(fake, {
    LLM_USER_MONTHLY_TOKEN_QUOTA: '1000', LLM_USER_MAX_CONCURRENT_STREAMS: '5', LLM_USER_REQUESTS_PER_MINUTE: '100',
  }) });
  const adminDefault = await bootstrapAdminAccount(hDefault);
  const defaultUserId = (await hDefault.db.query<{ id: string }>('SELECT id FROM users WHERE email=$1', [ADMIN_EMAIL])).rows[0].id;
  await hDefault.db.query(
    `INSERT INTO llm_quota_reservations(user_id, request_id, reserved_tokens, status, created_at, updated_at)
     VALUES($1, gen_random_uuid(), 1000, 'held', now() - interval '70 minutes', now() - interval '70 minutes')`, [defaultUserId]);
  const reclaimed = await openStream(hDefault, adminDefault, 'plan-generation', PLAN_INPUT, idemKey('default-reclaim'));
  assert.equal(reclaimed.status, 200, '70-min reservation reclaimed under 60-min default TTL');
  await readSse(reclaimed);

  // 3) total timeout = 0 (disabled): live streams keep touching pending claim + reservation, so a
  // concurrent duplicate cannot reclaim the key even if the rows look old.
  fake.script('openai-compatible', [{ chunks: ['slow'], delayMs: 100, hang: true }]);
  const hZero = await createHarness(t, {
    llmEnv: llmEnv(fake, {
      LLM_STREAM_TOTAL_TIMEOUT_MS: '0', LLM_STREAM_IDLE_TIMEOUT_MS: '30000', LLM_USER_MAX_CONCURRENT_STREAMS: '5', LLM_USER_REQUESTS_PER_MINUTE: '100',
    }),
    claimTouchMs: 40,
  });
  const adminZero = await bootstrapAdminAccount(hZero);
  const zeroUserId = (await hZero.db.query<{ id: string }>('SELECT id FROM users WHERE email=$1', [ADMIN_EMAIL])).rows[0].id;
  const liveKey = idemKey('zero-live');
  const controller = new AbortController();
  const live = await fetch(`${hZero.baseUrl}/api/v1/ai/workflows/plan-generation/stream`, {
    method: 'POST', headers: { origin: ORIGIN, cookie: adminZero.cookie, 'x-csrf-token': adminZero.csrf, 'idempotency-key': liveKey, 'content-type': 'application/json' },
    body: JSON.stringify(PLAN_INPUT), signal: controller.signal,
  });
  assert.equal(live.status, 200);
  const reader = live.body!.getReader();
  const decoder = new TextDecoder();
  let seen = '';
  while (!seen.includes('"type":"content"')) {
    const { value, done } = await reader.read();
    if (done) break;
    seen += decoder.decode(value, { stream: true });
  }
  // Backdate both rows as if abandoned, wait for live touches, and verify freshness is restored.
  await hZero.db.query("UPDATE idempotency_results SET updated_at = now() - interval '2 hours' WHERE user_id=$1 AND idempotency_key=$2", [zeroUserId, liveKey]);
  await hZero.db.query("UPDATE llm_quota_reservations SET updated_at = now() - interval '2 hours' WHERE user_id=$1", [zeroUserId]);
  await new Promise(resolve => setTimeout(resolve, 400));
  const claimFresh = (await hZero.db.query<{ fresh: boolean }>(
    "SELECT updated_at > now() - interval '1 minute' AS fresh FROM idempotency_results WHERE user_id=$1 AND idempotency_key=$2", [zeroUserId, liveKey])).rows[0].fresh;
  assert.equal(claimFresh, true, 'live pending claim updated_at refreshed by touch');
  const reservationFresh = (await hZero.db.query<{ fresh: boolean }>(
    "SELECT updated_at > now() - interval '1 minute' AS fresh FROM llm_quota_reservations WHERE user_id=$1", [zeroUserId])).rows[0].fresh;
  assert.equal(reservationFresh, true, 'live quota reservation updated_at refreshed by touch');
  const duplicateLive = await openStream(hZero, adminZero, 'plan-generation', PLAN_INPUT, liveKey);
  assert.equal(duplicateLive.status, 409, 'live stream claim is not reclaimed despite total timeout disabled');
  assert.equal((await duplicateLive.json()).error.code, 'idempotency_conflict');
  controller.abort();
  await reader.cancel().catch(() => undefined);
  let cleared = false;
  for (let attempt = 0; attempt < 40 && !cleared; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 100));
    const count = (await hZero.db.query<{ n: string }>('SELECT count(*)::text AS n FROM llm_quota_reservations WHERE user_id=$1', [zeroUserId])).rows[0].n;
    cleared = count === '0';
  }
  assert.ok(cleared, 'reservation released after disconnect');
});

test('jobs: JobService create/get/cancel with ownership checks and reserved API endpoints', async t => {
  if (!requireDatabase(t)) return;
  const fake = new FakeLlm(); await fake.start(); t.after(() => fake.stop());
  const dbFixture = await createIsolatedDatabase('p4jobs');
  const fixture = await makeTempDir('p4jobs');
  t.after(async () => { await fixture.cleanup(); await dbFixture.close(); });
  const db = createDatabase(dbFixture.appUrl);
  t.after(() => db.close());
  await applyMigrations(db);
  const jobs = new JobService({ connectionString: dbFixture.appUrl, supervise: false, log: () => undefined });
  t.after(() => jobs.stop());
  await jobs.start();

  const config: ApiConfig = readConfig(validEnv({ DATABASE_URL: dbFixture.appUrl, ...llmEnv(fake) }));
  const storage = new LocalBlobStore(path.join(fixture.directory, 'files'));
  const app = createApp({ config, db, storage, jobs, log: () => undefined, clock: () => new Date('2026-12-15T12:00:00.000Z') });
  t.after(() => app.close());
  await app.listen({ host: '127.0.0.1', port: 0 });
  const baseUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const h = { baseUrl, db } as unknown as Harness;
  const admin = await bootstrapAdminAccount(h);
  const member = await createMemberSession(h, admin, 'jobs@example.test', 'Member activation password 456');

  const queue = `system.p4test_${randomBytes(3).toString('hex')}`;
  await jobs.ensureQueue(queue);
  const adminOwner = (await db.query<{ id: string; workspace_id: string }>("SELECT u.id, w.id AS workspace_id FROM users u JOIN workspaces w ON w.owner_user_id=u.id WHERE u.email=$1", [ADMIN_EMAIL])).rows[0];
  const created = await jobs.createJob({ userId: adminOwner.id, workspaceId: adminOwner.workspace_id, kind: queue, payload: { test: true } });
  assert.equal(created.status, 'queued');
  // Owner can GET.
  const get = await fetch(`${baseUrl}/api/v1/jobs/${created.id}`, { headers: { cookie: admin.cookie } });
  assert.equal(get.status, 200);
  const view = (await get.json()).value;
  assert.equal(view.id, created.id);
  assert.equal(view.kind, queue);
  assert.equal(view.status, 'queued');
  assert.equal(view.progress, 0);
  assert.equal(typeof view.createdAt, 'string');
  assert.equal(typeof view.updatedAt, 'string');
  // Anonymous 401; other user 404 job_not_found; invalid id 404.
  assert.equal((await fetch(`${baseUrl}/api/v1/jobs/${created.id}`)).status, 401);
  const otherGet = await fetch(`${baseUrl}/api/v1/jobs/${created.id}`, { headers: { cookie: member.cookie } });
  assert.equal(otherGet.status, 404);
  assert.equal((await otherGet.json()).error.code, 'job_not_found');
  const badId = await fetch(`${baseUrl}/api/v1/jobs/not-a-uuid`, { headers: { cookie: admin.cookie } });
  assert.equal(badId.status, 404);
  assert.equal((await badId.json()).error.code, 'job_not_found');
  // Cancel requires CSRF; other user gets 404; owner cancels queued job → status cancelled.
  const noCsrf = await fetch(`${baseUrl}/api/v1/jobs/${created.id}/cancel`, { method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noCsrf.status, 403);
  const otherCancel = await fetch(`${baseUrl}/api/v1/jobs/${created.id}/cancel`, { method: 'POST', headers: { origin: ORIGIN, cookie: member.cookie, 'x-csrf-token': member.csrf, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(otherCancel.status, 404);
  const cancel = await fetch(`${baseUrl}/api/v1/jobs/${created.id}/cancel`, { method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(cancel.status, 200);
  assert.deepEqual((await cancel.json()).value, { status: 'cancelled' });
  const afterCancel = (await (await fetch(`${baseUrl}/api/v1/jobs/${created.id}`, { headers: { cookie: admin.cookie } })).json()).value;
  assert.equal(afterCancel.status, 'cancelled');
  // Cancelling a finished job → 409.
  const again = await fetch(`${baseUrl}/api/v1/jobs/${created.id}/cancel`, { method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(again.status, 409);

  // Running job: cancel sets cooperative cancelRequested flag; progress update reflected in GET.
  const running = await jobs.createJob({ userId: adminOwner.id, workspaceId: adminOwner.workspace_id, kind: queue, payload: {} });
  await db.query("UPDATE pgboss.job SET state='active', started_on=now() WHERE id=$1", [running.id]);
  await jobs.updateProgress(running.id, { progress: 40, resultRef: 'artifact:123' });
  const mid = (await (await fetch(`${baseUrl}/api/v1/jobs/${running.id}`, { headers: { cookie: admin.cookie } })).json()).value;
  assert.equal(mid.status, 'running');
  assert.equal(mid.progress, 40);
  assert.equal(mid.resultRef, 'artifact:123');
  const reqCancel = await fetch(`${baseUrl}/api/v1/jobs/${running.id}/cancel`, { method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(reqCancel.status, 200);
  assert.deepEqual((await reqCancel.json()).value, { status: 'cancel_requested' });
  assert.equal(await jobs.isCancelRequested(running.id), true);
  const afterReq = (await (await fetch(`${baseUrl}/api/v1/jobs/${running.id}`, { headers: { cookie: admin.cookie } })).json()).value;
  assert.equal(afterReq.status, 'running');
  // Cancel is repeatable for a running job (idempotent).
  const reqCancel2 = await fetch(`${baseUrl}/api/v1/jobs/${running.id}/cancel`, { method: 'POST', headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(reqCancel2.status, 200);
  assert.deepEqual((await reqCancel2.json()).value, { status: 'cancel_requested' });
});

test('web-api shared workflows mirror packages/core sources', async () => {
  const { readFile } = await import('node:fs/promises');
  const pairs = [
    ['../src/shared/workflows/prompts.ts', '../../../packages/core/src/workflows/prompts.ts'],
    ['../src/shared/workflows/schemas.ts', '../../../packages/core/src/workflows/schemas.ts'],
    ['../src/shared/workflows/planResponse.ts', '../../../packages/core/src/workflows/planResponse.ts'],
    ['../src/shared/workflows/textbookPrompts.ts', '../../../packages/core/src/workflows/textbookPrompts.ts'],
    ['../src/shared/workflows/textbookSchemas.ts', '../../../packages/core/src/workflows/textbookSchemas.ts'],
  ] as const;
  for (const [backendPath, corePath] of pairs) {
    let coreUrl = new URL(corePath, import.meta.url);
    try { await readFile(coreUrl); } catch { coreUrl = new URL(`../../${corePath.replace('../../../', '')}`, import.meta.url); }
    assert.equal((await readFile(new URL(backendPath, import.meta.url), 'utf8')).trim(), (await readFile(coreUrl, 'utf8')).trim(), `${backendPath} out of sync`);
  }
});
