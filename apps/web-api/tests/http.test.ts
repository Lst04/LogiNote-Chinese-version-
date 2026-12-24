import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { LocalBlobStore } from '../src/storage/blobStore.js';
import { createApp, mapError, resolveRequestId } from '../src/http.js';
import { ApiError } from '../src/errors.js';
import type { ApiConfig } from '../src/config.js';
import { makeTempDir, validEnv } from './helpers.js';
import { readConfig } from '../src/config.js';
import type { Database } from '../src/db.js';
import type { SafeRequestLog } from '../src/log.js';

function fakeDb(): Database {
  return {
    async query() { return { rows: [{ ok: 1 }], rowCount: 1 }; },
    async transaction(work) { return work(this); },
    async close() {},
  } as Database;
}

async function setup(t: any, overrides: Partial<ApiConfig> = {}) {
  const fixture = await makeTempDir('http'); t.after(() => fixture.cleanup());
  const config: ApiConfig = { ...readConfig(validEnv()), filesDir: path.join(fixture.directory, 'files'), ...overrides };
  const storage = new LocalBlobStore(config.filesDir);
  const logs: SafeRequestLog[] = [];
  const app = createApp({
    config, db: fakeDb(), storage, log: entry => logs.push(entry),
    registerExtraRoutes(instance) {
      instance.post('/echo', async (request, reply) => reply.send({ ok: true, value: request.body, requestId: request.id }));
      instance.get('/boom', async () => { throw new Error('secret internal stack /srv/app/db.ts SELECT * FROM secrets'); });
      instance.get('/domain-error', async () => { throw new ApiError(409, 'version_conflict', '版本冲突。', false, undefined, { conflicts: [] }); });
    },
  });
  t.after(() => app.close());
  return { app, logs, fixture };
}

test('success and error envelopes include requestId and security headers', async t => {
  const { app } = await setup(t);
  const res = await app.inject({ method: 'GET', url: '/healthz' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['x-request-id'], res.json().requestId);
  assert.ok(res.headers['x-request-id']);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.equal(res.headers['vary'], 'Origin');
  assert.deepEqual(res.json(), { ok: true, value: { status: 'alive' }, requestId: res.json().requestId });

  const incoming = 'client-request-id-12345';
  const echoed = await app.inject({ method: 'GET', url: '/healthz', headers: { 'x-request-id': incoming } });
  assert.equal(echoed.headers['x-request-id'], incoming);
  assert.equal(echoed.json().requestId, incoming);
  const badIncoming = await app.inject({ method: 'GET', url: '/healthz', headers: { 'x-request-id': '../../../evil' } });
  assert.notEqual(badIncoming.headers['x-request-id'], '../../../evil');
  assert.match(String(badIncoming.headers['x-request-id']), /^[0-9a-f-]{36}$/);
  assert.equal(resolveRequestId(['abc', 'def']).length, 36);
  assert.equal(resolveRequestId('valid-id-1234'), 'valid-id-1234');
});

test('unknown routes and /api/v1/unknown return 404 envelope', async t => {
  const { app } = await setup(t);
  for (const url of ['/api/v1/unknown', '/api/v1/does-not-exist', '/nope']) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 404);
    const body = res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'not_found');
    assert.equal(typeof body.error.message, 'string');
    assert.equal(body.error.retryable, false);
    assert.equal(body.requestId, res.headers['x-request-id']);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  }
});

test('JSON body limit returns 413 envelope and malformed JSON returns invalid_json', async t => {
  const { app } = await setup(t);
  const big = JSON.stringify({ data: 'x'.repeat(300 * 1024) });
  const tooBig = await app.inject({ method: 'POST', url: '/echo', headers: { 'content-type': 'application/json' }, payload: big });
  assert.equal(tooBig.statusCode, 413);
  assert.equal(tooBig.json().ok, false);
  assert.equal(tooBig.json().error.code, 'payload_too_large');
  assert.equal(JSON.stringify(tooBig.json()).includes('/tmp'), false);

  const malformed = await app.inject({ method: 'POST', url: '/echo', headers: { 'content-type': 'application/json' }, payload: '{"broken":' });
  assert.equal(malformed.statusCode, 400);
  assert.equal(malformed.json().error.code, 'invalid_json');

  const wrongType = await app.inject({ method: 'POST', url: '/echo', headers: { 'content-type': 'text/plain' }, payload: 'hi' });
  assert.equal(wrongType.statusCode, 415);
  assert.equal(wrongType.json().error.code, 'unsupported_media_type');

  const ok = await app.inject({ method: 'POST', url: '/echo', headers: { 'content-type': 'application/json' }, payload: '{"a":1}' });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json().value, { a: 1 });
});

test('unexpected errors never leak stack, SQL or paths; domain errors keep details', async t => {
  const { app, logs } = await setup(t);
  const boom = await app.inject({ method: 'GET', url: '/boom' });
  assert.equal(boom.statusCode, 500);
  const body = boom.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'internal_error');
  assert.equal(body.error.message, '服务暂时无法完成请求，请稍后重试。');
  assert.equal(body.error.retryable, true);
  const raw = boom.body;
  for (const forbidden of ['secret internal', 'SELECT', '/srv/app', 'Error:', 'at ']) assert.equal(raw.includes(forbidden), false, forbidden);

  const conflict = await app.inject({ method: 'GET', url: '/domain-error' });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().error.code, 'version_conflict');
  assert.deepEqual(conflict.json().error.details, { conflicts: [] });

  assert.equal(mapError({ code: 'FST_ERR_CTP_BODY_TOO_LARGE' }).code, 'payload_too_large');
  assert.equal(mapError(new Error('random')).code, 'internal_error');
});

test('structured logs only include safe request metadata', async t => {
  const { app, logs } = await setup(t);
  await app.inject({ method: 'POST', url: '/echo', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ password: 'top-secret', apiKey: 'sk-123' }) });
  await app.inject({ method: 'GET', url: '/boom' });
  await app.inject({ method: 'GET', url: '/api/v1/unknown' });
  assert.equal(logs.length, 3);
  for (const entry of logs) {
    assert.deepEqual(Object.keys(entry).sort().filter(key => !['errorCode'].includes(key)), ['durationMs', 'method', 'requestId', 'route', 'status']);
    assert.equal(JSON.stringify(entry).includes('top-secret'), false);
    assert.equal(JSON.stringify(entry).includes('sk-123'), false);
    assert.equal(typeof entry.durationMs, 'number');
  }
  assert.equal(logs[1].errorCode, 'internal_error');
  assert.equal(logs[2].errorCode, 'not_found');
  assert.equal(logs[2].route, 'unmatched');
});
