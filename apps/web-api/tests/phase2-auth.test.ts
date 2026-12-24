import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createDatabase, type Database } from '../src/db.js';
import { applyMigrations } from '../src/migrations.js';
import { createApp } from '../src/http.js';
import { readConfig, type ApiConfig } from '../src/config.js';
import { LocalBlobStore } from '../src/storage/blobStore.js';
import { bootstrapAdmin } from '../src/auth/bootstrap.js';
import { hashPassword, verifyPassword, tokenHash, sessionTokenHash, opaqueToken } from '../src/auth/security.js';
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
  const dbFixture = await createIsolatedDatabase('p2');
  const fixture = await makeTempDir('p2files');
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

async function bootstrap(h: Harness, email = ADMIN_EMAIL, password = ADMIN_PASSWORD) {
  const result = await bootstrapAdmin(h.db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: email, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: password });
  assert.equal(result.status, 'created');
}

function setCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  assert.equal(typeof value, 'string', 'expected Set-Cookie header');
  return String(value);
}
function cookiePair(res: { headers: Record<string, unknown> }): string {
  return setCookie(res).split(';')[0];
}

async function signIn(app: Harness['app'], email: string, password: string, origin: string | null = ORIGIN) {
  return app.inject({
    method: 'POST', url: '/api/v1/auth/sign-in',
    headers: { ...(origin ? { origin } : {}), 'content-type': 'application/json' },
    payload: { email, password },
  });
}

async function loginAndSession(h: Harness, email = ADMIN_EMAIL, password = ADMIN_PASSWORD) {
  const res = await signIn(h.app, email, password);
  assert.equal(res.statusCode, 200, res.body);
  const cookie = cookiePair(res);
  const dto = res.json().value;
  return { cookie, csrf: dto.csrfToken as string, dto };
}

function mutationHeaders(cookie: string, csrf?: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    origin: ORIGIN, cookie, 'content-type': 'application/json',
    ...(csrf ? { 'x-csrf-token': csrf } : {}), ...extra,
  };
}

let idempotencyCounter = 0;
function idemKey(prefix = 'idem'): string {
  idempotencyCounter += 1;
  return `${prefix}-${Date.now()}-${idempotencyCounter}-key`;
}

test('bootstrap admin: both vars create active admin + workspace; partial/invalid fails safely; existing users ignored', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  // Only one variable → safe ConfigError, nothing created.
  await assert.rejects(bootstrapAdmin(h.db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL }), /成对配置/);
  await assert.rejects(bootstrapAdmin(h.db, { LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PASSWORD }), /成对配置/);
  await assert.rejects(bootstrapAdmin(h.db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: 'not-an-email', LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PASSWORD }), /邮箱/);
  await assert.rejects(bootstrapAdmin(h.db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'short' }), /密码/);
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM users')).rows[0].n, '0');

  const created = await bootstrapAdmin(h.db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: '  Admin@Example.Test ', LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PASSWORD });
  assert.equal(created.status, 'created');
  const users = await h.db.query<{ email: string; email_normalized: string; role: string; status: string; password_hash: string; activated_at: Date | null }>('SELECT * FROM users');
  assert.equal(users.rows.length, 1);
  assert.equal(users.rows[0].email, 'Admin@Example.Test');
  assert.equal(users.rows[0].email_normalized, 'admin@example.test');
  assert.equal(users.rows[0].role, 'admin');
  assert.equal(users.rows[0].status, 'active');
  assert.ok(users.rows[0].activated_at);
  assert.match(users.rows[0].password_hash, /^scrypt\$32768\$8\$3\$/);
  assert.equal(await verifyPassword(ADMIN_PASSWORD, users.rows[0].password_hash), true);
  const workspaces = await h.db.query<{ name: string; owner_user_id: string }>('SELECT name, owner_user_id FROM workspaces');
  assert.equal(workspaces.rows.length, 1);
  assert.equal(workspaces.rows[0].name, '知识库');
  // Second run ignores variables once users exist; no duplicate admin.
  const again = await bootstrapAdmin(h.db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: 'other@example.test', LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Another password 12345' });
  assert.deepEqual(again, { status: 'skipped', reason: 'users_exist' });
  // With existing users, even partial or invalid bootstrap variables are ignored (warn only, no failure).
  assert.deepEqual(await bootstrapAdmin(h.db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: 'other@example.test' }), { status: 'skipped', reason: 'users_exist' });
  assert.deepEqual(await bootstrapAdmin(h.db, { LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'short' }), { status: 'skipped', reason: 'users_exist' });
  assert.deepEqual(await bootstrapAdmin(h.db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: 'not-an-email', LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'short' }), { status: 'skipped', reason: 'users_exist' });
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM users')).rows[0].n, '1');
});

test('migrate CLI bootstraps admin once and reports errors without leaking secrets', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('migcli');
  t.after(() => dbFixture.close());
  const appDir = fileURLToPath(new URL('..', import.meta.url));
  const entry = fileURLToPath(new URL('../src/migrate.ts', import.meta.url));
  const runMigrate = async (extra: Record<string, string>) => {
    const child = spawn(process.execPath, ['--import', 'tsx', entry], {
      cwd: appDir, stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env, LOGINOTE_PUBLIC_URL: ORIGIN, LOGINOTE_SESSION_SECRET: Buffer.alloc(32, 1).toString('base64'), DATABASE_URL: dbFixture.appUrl, ...extra,
      },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    const status = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    return { status, stdout, stderr };
  };
  const password = 'Bootstrap secret password 999';
  const partial = await runMigrate({ LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: 'admin@example.test' });
  assert.notEqual(partial.status, 0);
  assert.equal(partial.stdout.includes(password), false);
  assert.match(partial.stderr, /bootstrap_admin|成对配置|LOGINOTE_BOOTSTRAP_ADMIN/);

  const first = await runMigrate({ LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: 'admin@example.test', LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: password });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /bootstrap_admin_created/);
  assert.equal(first.stdout.includes(password), false, 'password must never be logged');
  assert.equal(first.stderr.includes(password), false);

  const second = await runMigrate({ LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: 'admin@example.test', LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: password });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, /bootstrap_admin_ignored/);
  assert.equal(second.stderr.includes(password), false);
  // Existing users: partial or invalid bootstrap vars are ignored (exit 0, safe warning, no values leaked).
  const partialExisting = await runMigrate({ LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: 'other@example.test' });
  assert.equal(partialExisting.status, 0, partialExisting.stderr);
  assert.match(partialExisting.stderr, /bootstrap_admin_ignored/);
  assert.equal(partialExisting.stderr.includes('other@example.test'), false);
  const invalidExisting = await runMigrate({ LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: 'not-an-email', LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'short' });
  assert.equal(invalidExisting.status, 0, invalidExisting.stderr);
  assert.match(invalidExisting.stderr, /bootstrap_admin_ignored/);
  const db = createDatabase(dbFixture.appUrl);
  try {
    assert.equal((await db.query<{ n: string }>('SELECT count(*)::text AS n FROM users')).rows[0].n, '1');
  } finally { await db.close(); }
});

test('auth session flow: guest, origin enforcement, uniform failure, cookie attributes, csrf, sign-out', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  // Guest session.
  const guest = await h.app.inject({ method: 'GET', url: '/api/v1/auth/session' });
  assert.equal(guest.statusCode, 200);
  assert.deepEqual(guest.json().value, { kind: 'guest' });

  // Missing / wrong Origin on anonymous POST → 403 origin_forbidden.
  const noOrigin = await signIn(h.app, ADMIN_EMAIL, ADMIN_PASSWORD, null);
  assert.equal(noOrigin.statusCode, 403);
  assert.equal(noOrigin.json().error.code, 'origin_forbidden');
  const wrongOrigin = await signIn(h.app, ADMIN_EMAIL, ADMIN_PASSWORD, 'https://evil.example');
  assert.equal(wrongOrigin.statusCode, 403);
  assert.equal(wrongOrigin.json().error.code, 'origin_forbidden');
  // Health endpoints never require Origin.
  assert.equal((await h.app.inject({ method: 'GET', url: '/healthz' })).statusCode, 200);

  // Unknown email and wrong password produce identical 401 authentication_failed.
  const unknown = await signIn(h.app, 'nobody@example.test', ADMIN_PASSWORD);
  const wrong = await signIn(h.app, ADMIN_EMAIL, 'Wrong password value 123');
  assert.equal(unknown.statusCode, 401);
  assert.equal(wrong.statusCode, 401);
  assert.equal(unknown.json().error.code, 'authentication_failed');
  assert.equal(wrong.json().error.code, 'authentication_failed');
  assert.equal(unknown.json().error.message, wrong.json().error.message);

  // Successful sign-in: cookie attributes for http LOGINOTE_PUBLIC_URL.
  const ok = await signIn(h.app, ADMIN_EMAIL, ADMIN_PASSWORD);
  assert.equal(ok.statusCode, 200);
  const setCookieHeader = setCookie(ok);
  assert.match(setCookieHeader, /^loginote_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
  assert.equal(setCookieHeader.includes('Secure'), false);
  const dto = ok.json().value;
  assert.equal(dto.kind, 'authenticated');
  assert.equal(dto.user.email, ADMIN_EMAIL);
  assert.equal(dto.user.role, 'admin');
  assert.equal(dto.workspace.name, '知识库');
  assert.match(dto.csrfToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(new Date(dto.expiresAt).getTime() - h.now.value, 30 * 86_400_000);
  const cookie = cookiePair(ok);
  const token = cookie.slice('loginote_session='.length);
  // Only the hash is stored, never the raw token or CSRF secret leak to DB sessions (token hashed).
  const stored = await h.db.query<{ token_hash: string; csrf_token: string; expires_at: Date }>('SELECT token_hash, csrf_token, expires_at FROM sessions');
  assert.equal(stored.rows.length, 1);
  assert.equal(stored.rows[0].token_hash, sessionTokenHash(h.config.sessionSecret, token));
  assert.notEqual(stored.rows[0].token_hash, createHash('sha256').update(token).digest('hex'), 'session token hash is keyed by LOGINOTE_SESSION_SECRET');
  assert.notEqual(stored.rows[0].token_hash, token);
  assert.equal(stored.rows[0].csrf_token, dto.csrfToken);

  // Session lookup with cookie.
  const session = await h.app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie } });
  assert.equal(session.json().value.kind, 'authenticated');
  assert.equal(session.json().value.user.id, dto.user.id);

  // Sign-out requires auth + CSRF.
  const anonOut = await h.app.inject({ method: 'POST', url: '/api/v1/auth/sign-out', headers: { origin: ORIGIN } });
  assert.equal(anonOut.statusCode, 401);
  assert.equal(anonOut.json().error.code, 'authentication_required');
  const noCsrf = await h.app.inject({ method: 'POST', url: '/api/v1/auth/sign-out', headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' }, payload: {} });
  assert.equal(noCsrf.statusCode, 403);
  assert.equal(noCsrf.json().error.code, 'csrf_invalid');
  const badCsrf = await h.app.inject({ method: 'POST', url: '/api/v1/auth/sign-out', headers: mutationHeaders(cookie, 'wrong-csrf'), payload: {} });
  assert.equal(badCsrf.statusCode, 403);
  assert.equal(badCsrf.json().error.code, 'csrf_invalid');
  const out = await h.app.inject({ method: 'POST', url: '/api/v1/auth/sign-out', headers: mutationHeaders(cookie, dto.csrfToken), payload: {} });
  assert.equal(out.statusCode, 200);
  assert.deepEqual(out.json().value, { signedOut: true });
  assert.match(setCookie(out), /^loginote_session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0$/);
  const afterOut = await h.app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie } });
  assert.deepEqual(afterOut.json().value, { kind: 'guest' });

  // Secrets never appear in logs.
  const serialized = JSON.stringify(h.logs);
  for (const secret of [ADMIN_PASSWORD, 'Wrong password value 123', token, dto.csrfToken]) assert.equal(serialized.includes(secret), false);
  for (const entry of h.logs) {
    const keys = Object.keys(entry).sort().filter(key => key !== 'errorCode');
    assert.deepEqual(keys, ['durationMs', 'method', 'requestId', 'route', 'status']);
  }
});

test('https public URL uses __Host- Secure cookie; session absolute expiry returns guest', async t => {
  if (!requireDatabase(t)) return;
  const httpsConfig: Partial<ApiConfig> = { publicUrl: 'https://notes.example.test', publicOrigin: 'https://notes.example.test', secureCookies: true, sessionTtlDays: 2 };
  const h = await createHarness(t, { config: httpsConfig, env: { LOGINOTE_PUBLIC_URL: 'https://notes.example.test' } });
  await bootstrap(h);
  const res = await h.app.inject({
    method: 'POST', url: '/api/v1/auth/sign-in',
    headers: { origin: 'https://notes.example.test', 'content-type': 'application/json' },
    payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  assert.equal(res.statusCode, 200);
  const cookieHeader = setCookie(res);
  assert.match(cookieHeader, /^__Host-loginote_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=172800; Secure$/);
  const cookie = cookiePair(res);
  const csrf = res.json().value.csrfToken;
  // Cookie name carries host prefix; a plain loginote_session cookie is ignored.
  const plain = await h.app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie: cookie.replace('__Host-loginote_session=', 'loginote_session=') } });
  assert.deepEqual(plain.json().value, { kind: 'guest' });
  // Works before expiry.
  const before = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/settings', headers: { origin: 'https://notes.example.test', cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' }, payload: { value: {}, expectedVersion: null } });
  assert.equal(before.statusCode, 200);
  // Advance past absolute expiry: session becomes guest and protected endpoints return 401.
  h.now.value += 3 * 86_400_000;
  const expired = await h.app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie } });
  assert.deepEqual(expired.json().value, { kind: 'guest' });
  const protectedRes = await h.app.inject({ method: 'GET', url: '/api/v1/user-state/settings', headers: { cookie } });
  assert.equal(protectedRes.statusCode, 401);
  assert.equal(protectedRes.json().error.code, 'authentication_required');
});

test('login and activation rate limiting return 429 with Retry-After', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  // 10 attempts allowed per account per window; the 11th hits the limiter.
  for (let i = 0; i < 10; i += 1) {
    const res = await signIn(h.app, ADMIN_EMAIL, `Wrong password attempt ${i}`);
    assert.equal(res.statusCode, 401, `attempt ${i}`);
  }
  const limited = await signIn(h.app, ADMIN_EMAIL, ADMIN_PASSWORD);
  assert.equal(limited.statusCode, 429);
  const body = limited.json().error;
  assert.equal(body.code, 'rate_limited');
  assert.equal(body.retryable, true);
  assert.ok(body.retryAfterSeconds >= 1 && body.retryAfterSeconds <= 900);
  assert.equal(limited.headers['retry-after'], String(body.retryAfterSeconds));
  // Per-account limit does not block a different account bucket (still 401, not 429).
  const otherAccount = await signIn(h.app, 'someone-else@example.test', 'Wrong password value 123');
  assert.equal(otherAccount.statusCode, 401);
  // Long valid email (320 chars) must reach authentication (401), not fail on the 240-char rate-limit bucket.
  const longEmail = `${'a'.repeat(307)}@example.test`;
  assert.equal(longEmail.length, 320);
  const longEmailRes = await signIn(h.app, longEmail, 'Wrong password value 123');
  assert.equal(longEmailRes.statusCode, 401, longEmailRes.body);
  assert.equal(longEmailRes.json().error.code, 'authentication_failed');
  // The raw email is never stored in rate_limits.
  const buckets = await h.db.query<{ bucket: string }>('SELECT bucket FROM rate_limits');
  assert.equal(buckets.rows.some(row => row.bucket.includes('@')), false);
  const longEmailHash = createHash('sha256').update(longEmail.toLowerCase()).digest('hex');
  assert.ok(buckets.rows.some(row => row.bucket === `sign-in:account:${longEmailHash}`));

  // Activation attempts are limited per IP (15 per window) — isolated by forwarded client IP via the trusted proxy.
  for (let i = 0; i < 15; i += 1) {
    const res = await h.app.inject({
      method: 'POST', url: '/api/v1/auth/activate', headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.10' },
      payload: { code: `invalid-code-${i}`, password: MEMBER_PASSWORD },
    });
    assert.equal(res.statusCode, 400, `activate attempt ${i}`);
    assert.equal(res.json().error.code, 'activation_invalid');
  }
  const activateLimited = await h.app.inject({
    method: 'POST', url: '/api/v1/auth/activate', headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.10' },
    payload: { code: 'invalid-code-final', password: MEMBER_PASSWORD },
  });
  assert.equal(activateLimited.statusCode, 429);
  assert.equal(activateLimited.json().error.code, 'rate_limited');
  assert.equal(activateLimited.headers['retry-after'], String(activateLimited.json().error.retryAfterSeconds));
  // A different forwarded client IP behind the same trusted proxy is NOT blocked.
  const otherClient = await h.app.inject({
    method: 'POST', url: '/api/v1/auth/activate', headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.11' },
    payload: { code: 'invalid-code-other', password: MEMBER_PASSWORD },
  });
  assert.equal(otherClient.statusCode, 400);
  assert.equal(otherClient.json().error.code, 'activation_invalid');
});

test('trusted proxy handling: forwarded client IPs get separate buckets through trusted proxy; spoofed XFF from untrusted peers is ignored', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  let seq = 0;
  // Distinct email per attempt so only the per-IP bucket (30/15min) is exercised.
  const attempt = (remoteAddress: string, forwardedFor?: string, email = `user-${seq++}@example.test`) => h.app.inject({
    method: 'POST', url: '/api/v1/auth/sign-in',
    remoteAddress,
    headers: { origin: ORIGIN, 'content-type': 'application/json', ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}) },
    payload: { email, password: 'Wrong password value 123' },
  });
  // Trusted proxy (Caddy on loopback/private network) forwards client A's IP: exhaust A's per-IP bucket (30/15min).
  for (let i = 0; i < 30; i += 1) {
    const res = await attempt('127.0.0.1', '203.0.113.50');
    assert.equal(res.statusCode, 401, `client A attempt ${i}`);
  }
  const blockedA = await attempt('127.0.0.1', '203.0.113.50');
  assert.equal(blockedA.statusCode, 429);
  assert.equal(blockedA.json().error.code, 'rate_limited');
  // Client B behind the same proxy still fails normally (separate bucket).
  const clientB = await attempt('127.0.0.1', '203.0.113.51');
  assert.equal(clientB.statusCode, 401);
  // X-Forwarded-For list from Caddy: rightmost untrusted entry is the client; earlier spoofed entries are ignored.
  const proxyDocker = await attempt('172.18.0.5', '203.0.113.50, 198.51.100.77');
  assert.equal(proxyDocker.statusCode, 401);
  const buckets = await h.db.query<{ bucket: string }>("SELECT bucket FROM rate_limits WHERE bucket LIKE 'sign-in:ip:%'");
  assert.ok(buckets.rows.some(row => row.bucket === 'sign-in:ip:203.0.113.50'));
  assert.ok(buckets.rows.some(row => row.bucket === 'sign-in:ip:198.51.100.77'), 'rightmost untrusted entry is used as client IP');
  // Direct untrusted peer: its X-Forwarded-For header is ignored, the real socket IP is bucket-keyed.
  for (let i = 0; i < 30; i += 1) {
    const res = await attempt('192.0.2.99', `203.0.113.${100 + (i % 2)}`);
    assert.equal(res.statusCode, 401, `untrusted peer attempt ${i}`);
  }
  const untrustedBlocked = await attempt('192.0.2.99', '203.0.113.200');
  assert.equal(untrustedBlocked.statusCode, 429);
  const ipBuckets = await h.db.query<{ bucket: string }>("SELECT bucket FROM rate_limits WHERE bucket LIKE 'sign-in:ip:%'");
  const names = ipBuckets.rows.map(row => row.bucket);
  assert.ok(names.includes('sign-in:ip:192.0.2.99'));
  assert.equal(names.some(name => name.includes('203.0.113.100') || name.includes('203.0.113.101') || name.includes('203.0.113.200')), false, 'spoofed XFF from untrusted peers must not create buckets');
});

test('admin creates user, activation is one-time/expired/revoked/disabled-aware and race-safe', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await loginAndSession(h);
  const createUser = async (email: string, extra: Record<string, string> = {}) => h.app.inject({
    method: 'POST', url: '/api/v1/admin/users',
    headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': extra.key ?? idemKey('create') }),
    payload: { email, displayName: extra.displayName ?? '成员甲', ...(extra.role ? { role: extra.role } : {}) },
  });
  const created = await createUser('Member@Example.test');
  assert.equal(created.statusCode, 201, created.body);
  const { user, activationCode, expiresAt } = created.json().value;
  assert.equal(user.email, 'Member@Example.test');
  assert.equal(user.status, 'pending');
  assert.equal(user.role, 'member');
  assert.match(activationCode, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(new Date(expiresAt).getTime() - h.now.value, 168 * 3_600_000);
  // Only the hash of the activation code is stored; workspace exists; user has no password yet.
  const storedCode = await h.db.query<{ code_hash: string; used_at: Date | null; revoked_at: Date | null }>('SELECT code_hash, used_at, revoked_at FROM activation_codes WHERE user_id=$1', [user.id]);
  assert.equal(storedCode.rows.length, 1);
  assert.equal(storedCode.rows[0].code_hash, createHash('sha256').update(activationCode).digest('hex'));
  assert.equal(storedCode.rows[0].code_hash.includes(activationCode), false);
  const workspace = await h.db.query<{ name: string }>('SELECT name FROM workspaces WHERE owner_user_id=$1', [user.id]);
  assert.equal(workspace.rows[0].name, '知识库');
  const pendingUser = await h.db.query<{ password_hash: string | null }>('SELECT password_hash FROM users WHERE id=$1', [user.id]);
  assert.equal(pendingUser.rows[0].password_hash, null);

  const activate = (code: string, password: string) => h.app.inject({
    method: 'POST', url: '/api/v1/auth/activate', headers: { origin: ORIGIN, 'content-type': 'application/json' },
    payload: { code, password },
  });
  // Password bounds → 422 validation_failed (before code lookup, no account enumeration).
  const shortPassword = await activate(activationCode, 'short');
  assert.equal(shortPassword.statusCode, 422);
  assert.equal(shortPassword.json().error.code, 'validation_failed');
  assert.equal(shortPassword.json().error.details.issues[0].path, 'password');
  assert.equal((await activate(activationCode, 'x'.repeat(129))).statusCode, 422);
  // Wrong code → uniform 400 activation_invalid.
  const wrongCode = await activate('not-a-real-code', MEMBER_PASSWORD);
  assert.equal(wrongCode.statusCode, 400);
  assert.equal(wrongCode.json().error.code, 'activation_invalid');
  // Unknown fields rejected.
  const extraField = await h.app.inject({ method: 'POST', url: '/api/v1/auth/activate', headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: { code: activationCode, password: MEMBER_PASSWORD, role: 'admin' } });
  assert.equal(extraField.statusCode, 400);
  assert.equal(extraField.json().error.code, 'invalid_request');

  // Race: two concurrent activations of the same code → exactly one succeeds.
  const [first, second] = await Promise.all([activate(activationCode, MEMBER_PASSWORD), activate(activationCode, 'Other activation password 789')]);
  const statuses = [first.statusCode, second.statusCode].sort();
  assert.deepEqual(statuses, [200, 400], `${first.statusCode}/${second.statusCode}`);
  const winner = first.statusCode === 200 ? first : second;
  const loser = first.statusCode === 200 ? second : first;
  assert.equal(loser.json().error.code, 'activation_invalid');
  const memberDto = winner.json().value;
  assert.equal(memberDto.kind, 'authenticated');
  assert.equal(memberDto.user.email, 'Member@Example.test');
  assert.equal(memberDto.user.role, 'member');
  const memberCookie = cookiePair(winner);
  const memberSession = await h.app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie: memberCookie } });
  assert.equal(memberSession.json().value.kind, 'authenticated');
  assert.equal(memberSession.json().value.workspace.name, '知识库');
  // Activated user can sign in with the password they set.
  const memberPassword = first.statusCode === 200 ? MEMBER_PASSWORD : 'Other activation password 789';
  assert.equal((await signIn(h.app, 'member@example.test', memberPassword)).statusCode, 200);
  assert.equal((await signIn(h.app, 'member@example.test', 'Wrong member password 000')).statusCode, 401);

  // Expired code → activation_invalid.
  const expiredUser = await createUser('expired@example.test', { displayName: '过期用户' });
  const expiredCode = expiredUser.json().value.activationCode;
  // Expire relative to the harness clock (not the host DB clock).
  await h.db.query('UPDATE activation_codes SET expires_at = $2 WHERE code_hash=$1', [createHash('sha256').update(expiredCode).digest('hex'), new Date(h.now.value - 3_600_000)]);
  assert.equal((await activate(expiredCode, MEMBER_PASSWORD)).json().error.code, 'activation_invalid');

  // Regenerated code revokes old code and all sessions; account returns to pending.
  const targetId = user.id;
  const regen = await h.app.inject({
    method: 'POST', url: `/api/v1/admin/users/${targetId}/activation-code`,
    headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey('regen') }), payload: {},
  });
  assert.equal(regen.statusCode, 200, regen.body);
  const newCode = regen.json().value.activationCode;
  assert.notEqual(newCode, activationCode);
  const afterRegenSession = await h.app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie: memberCookie } });
  assert.deepEqual(afterRegenSession.json().value, { kind: 'guest' }, 'regenerate revokes existing sessions');
  const regenUser = await h.db.query<{ status: string }>('SELECT status FROM users WHERE id=$1', [targetId]);
  assert.equal(regenUser.rows[0].status, 'pending');
  assert.equal((await activate(activationCode, MEMBER_PASSWORD)).json().error.code, 'activation_invalid');
  // Disabling revokes the unused regenerated code too; a disabled/pending account cannot activate it.
  const disabled = await h.app.inject({
    method: 'POST', url: `/api/v1/admin/users/${targetId}/disable`,
    headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey('disable') }), payload: {},
  });
  assert.equal(disabled.statusCode, 200);
  assert.equal((await activate(newCode, 'New password after disable 111')).json().error.code, 'activation_invalid');
  // Regenerating an activation code for a disabled account is rejected (must enable first; never silently un-disables).
  const regenDisabled = await h.app.inject({
    method: 'POST', url: `/api/v1/admin/users/${targetId}/activation-code`,
    headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey('regen-disabled') }), payload: {},
  });
  assert.equal(regenDisabled.statusCode, 409);
  assert.equal(regenDisabled.json().error.code, 'invalid_account_state');
  const stillDisabled = await h.db.query<{ status: string; disabled_at: Date | null }>('SELECT status, disabled_at FROM users WHERE id=$1', [targetId]);
  assert.equal(stillDisabled.rows[0].status, 'disabled');
  assert.ok(stillDisabled.rows[0].disabled_at);
  // Enabling an account that still has a password hash returns it to active (spec: enable → active if password_hash exists).
  const enabled = await h.app.inject({
    method: 'POST', url: `/api/v1/admin/users/${targetId}/enable`,
    headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey('enable') }), payload: {},
  });
  assert.equal(enabled.statusCode, 200);
  assert.equal(enabled.json().value.user.status, 'active');
  assert.equal((await signIn(h.app, 'member@example.test', memberPassword)).statusCode, 200);
  // Regenerate again (revokes sessions, returns to pending) and activate with a new password.
  const regen2 = await h.app.inject({
    method: 'POST', url: `/api/v1/admin/users/${targetId}/activation-code`,
    headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey('regen2') }), payload: {},
  });
  assert.equal(regen2.statusCode, 200, regen2.body);
  const fresh = await activate(regen2.json().value.activationCode, 'New password after enable 222');
  assert.equal(fresh.statusCode, 200, fresh.body);
  assert.equal((await signIn(h.app, 'member@example.test', 'New password after enable 222')).statusCode, 200);
  assert.equal((await signIn(h.app, 'member@example.test', memberPassword)).statusCode, 401, 'old password no longer works after reset');
  // Activation codes are never present in audit metadata.
  const audits = await h.db.query<{ metadata: unknown; action: string }>('SELECT action, metadata FROM audit_logs');
  for (const audit of audits.rows) {
    const raw = JSON.stringify(audit.metadata);
    assert.equal(raw.includes(activationCode), false);
    assert.equal(raw.includes(newCode), false);
    assert.equal(raw.includes(MEMBER_PASSWORD), false);
  }
  const auditActions = audits.rows.map(row => row.action);
  assert.ok(auditActions.includes('user.activation_code_regenerate'));
  assert.ok(auditActions.includes('user.disable'));
  assert.ok(auditActions.includes('user.enable'));
});

test('admin endpoints: authorization, idempotency, conflicts, validation, last-admin protection, 404 and audit', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await loginAndSession(h);
  const listAnon = await h.app.inject({ method: 'GET', url: '/api/v1/admin/users' });
  assert.equal(listAnon.statusCode, 401);
  const list = await h.app.inject({ method: 'GET', url: '/api/v1/admin/users', headers: { cookie: admin.cookie } });
  assert.equal(list.statusCode, 200);
  const users = list.json().value.users;
  assert.equal(users.length, 1);
  assert.deepEqual(Object.keys(users[0]).sort(), ['createdAt', 'displayName', 'email', 'id', 'role', 'status']);
  assert.equal(JSON.stringify(list.body).includes('password'), false);

  // Create with idempotency: replay same key+body returns identical response (including same activation code) without a new user.
  const createBody = { email: 'alice@example.test', displayName: 'Alice', role: 'member' };
  const key = idemKey('create-alice');
  const first = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': key }), payload: createBody });
  assert.equal(first.statusCode, 201);
  const replay = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': key }), payload: createBody });
  assert.equal(replay.statusCode, 201);
  assert.deepEqual(replay.json().value, first.json().value);
  const conflict = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': key }), payload: { email: 'bob@example.test', displayName: 'Bob' } });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().error.code, 'idempotency_conflict');
  const aliceId = first.json().value.user.id;
  assert.equal((await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM users WHERE email_normalized='alice@example.test'")).rows[0].n, '1');

  // Missing/invalid idempotency key, missing CSRF, duplicate email (case-insensitive), invalid body.
  const noKey = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: mutationHeaders(admin.cookie, admin.csrf), payload: createBody });
  assert.equal(noKey.statusCode, 400);
  assert.equal(noKey.json().error.code, 'idempotency_required');
  const badKey = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': 'short' }), payload: createBody });
  assert.equal(badKey.statusCode, 400);
  assert.equal(badKey.json().error.code, 'idempotency_required');
  const noCsrf = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: { origin: ORIGIN, cookie: admin.cookie, 'content-type': 'application/json', 'idempotency-key': idemKey() }, payload: createBody });
  assert.equal(noCsrf.statusCode, 403);
  assert.equal(noCsrf.json().error.code, 'csrf_invalid');
  const duplicate = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload: { email: 'ALICE@example.test', displayName: 'Alice 2' } });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.json().error.code, 'email_exists');
  const badBody = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload: { email: 'x@example.test', displayName: 'X', extra: true } });
  assert.equal(badBody.statusCode, 400);
  assert.equal(badBody.json().error.code, 'invalid_request');

  // Member cannot access admin endpoints.
  const aliceCode = first.json().value.activationCode;
  const activated = await h.app.inject({ method: 'POST', url: '/api/v1/auth/activate', headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: { code: aliceCode, password: 'Alice activation password 1' } });
  assert.equal(activated.statusCode, 200);
  const member = { cookie: cookiePair(activated), csrf: activated.json().value.csrfToken };
  const forbiddenList = await h.app.inject({ method: 'GET', url: '/api/v1/admin/users', headers: { cookie: member.cookie } });
  assert.equal(forbiddenList.statusCode, 403);
  assert.equal(forbiddenList.json().error.code, 'forbidden');
  const forbiddenCreate = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: mutationHeaders(member.cookie, member.csrf, { 'idempotency-key': idemKey() }), payload: { email: 'mallory@example.test', displayName: 'M' } });
  assert.equal(forbiddenCreate.statusCode, 403);
  assert.equal(forbiddenCreate.json().error.code, 'forbidden');
  const forbiddenDisable = await h.app.inject({ method: 'POST', url: `/api/v1/admin/users/${admin.dto.user.id}/disable`, headers: mutationHeaders(member.cookie, member.csrf, { 'idempotency-key': idemKey() }), payload: {} });
  assert.equal(forbiddenDisable.statusCode, 403);

  // Patch displayName/role; invalid role rejected; unknown id 404.
  const adminId = admin.dto.user.id;
  const renamed = await h.app.inject({ method: 'PATCH', url: `/api/v1/admin/users/${aliceId}`, headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload: { displayName: 'Alice Zhang' } });
  assert.equal(renamed.statusCode, 200);
  assert.equal(renamed.json().value.user.displayName, 'Alice Zhang');
  const promoted = await h.app.inject({ method: 'PATCH', url: `/api/v1/admin/users/${aliceId}`, headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload: { role: 'admin' } });
  assert.equal(promoted.statusCode, 200);
  assert.equal(promoted.json().value.user.role, 'admin');
  const badRole = await h.app.inject({ method: 'PATCH', url: `/api/v1/admin/users/${aliceId}`, headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload: { role: 'owner' } });
  assert.equal(badRole.statusCode, 400);
  const emptyPatch = await h.app.inject({ method: 'PATCH', url: `/api/v1/admin/users/${aliceId}`, headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload: {} });
  assert.equal(emptyPatch.statusCode, 400);
  const missing = '00000000-0000-4000-8000-000000000000';
  for (const [method, url, payload] of [
    ['POST', `/api/v1/admin/users/${missing}/disable`, {}],
    ['POST', `/api/v1/admin/users/${missing}/enable`, {}],
    ['POST', `/api/v1/admin/users/${missing}/activation-code`, {}],
    ['PATCH', `/api/v1/admin/users/${missing}`, { displayName: 'X' }],
  ] as const) {
    const res = await h.app.inject({ method, url, headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload });
    assert.equal(res.statusCode, 404, `${method} ${url}`);
    assert.equal(res.json().error.code, 'not_found');
  }
  const nonUuid = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users/not-a-uuid/disable', headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload: {} });
  assert.equal(nonUuid.statusCode, 404);

  // Last active admin protection: now both admin and alice are active admins; demote alice first (allowed),
  // then the original admin is the last active admin and must be protected from demote/disable/regenerate.
  const demoteAlice = await h.app.inject({ method: 'PATCH', url: `/api/v1/admin/users/${aliceId}`, headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload: { role: 'member' } });
  assert.equal(demoteAlice.statusCode, 200);
  for (const [method, url, payload] of [
    ['PATCH', `/api/v1/admin/users/${adminId}`, { role: 'member' }],
    ['POST', `/api/v1/admin/users/${adminId}/disable`, {}],
    ['POST', `/api/v1/admin/users/${adminId}/activation-code`, {}],
  ] as const) {
    const res = await h.app.inject({ method, url, headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload });
    assert.equal(res.statusCode, 400, `${method} ${url}`);
    assert.equal(res.json().error.code, 'last_admin_protected');
  }
  // Disable alice: her sessions are revoked immediately and sign-in is 403 account_disabled.
  const disableAlice = await h.app.inject({ method: 'POST', url: `/api/v1/admin/users/${aliceId}/disable`, headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload: {} });
  assert.equal(disableAlice.statusCode, 200);
  assert.equal(disableAlice.json().value.user.status, 'disabled');
  const aliceSession = await h.app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie: member.cookie } });
  assert.deepEqual(aliceSession.json().value, { kind: 'guest' });
  const aliceSignIn = await signIn(h.app, 'alice@example.test', 'Alice activation password 1');
  assert.equal(aliceSignIn.statusCode, 403);
  assert.equal(aliceSignIn.json().error.code, 'account_disabled');
  // Disable is idempotent.
  const disableAgain = await h.app.inject({ method: 'POST', url: `/api/v1/admin/users/${aliceId}/disable`, headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload: {} });
  assert.equal(disableAgain.statusCode, 200);
  assert.equal(disableAgain.json().value.user.status, 'disabled');

  // Audit log: all admin writes recorded, no secrets.
  const audits = await h.db.query<{ action: string; actor_user_id: string; target_user_id: string; metadata: unknown }>('SELECT action, actor_user_id, target_user_id, metadata FROM audit_logs ORDER BY created_at');
  const actions = audits.rows.map(row => row.action);
  for (const expected of ['user.create', 'user.update', 'user.disable']) assert.ok(actions.includes(expected), expected);
  assert.ok(audits.rows.every(row => row.actor_user_id === adminId));
  const auditRaw = JSON.stringify(audits.rows);
  assert.equal(auditRaw.includes(aliceCode), false);
  assert.equal(auditRaw.includes('Alice activation password 1'), false);
});

test('user-state: defaults, versioned writes, 409 conflicts, settings stripping, validation, isolation', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await loginAndSession(h);

  // Anonymous → 401.
  for (const kind of ['settings', 'profile', 'knowledge_lifecycle']) {
    assert.equal((await h.app.inject({ method: 'GET', url: `/api/v1/user-state/${kind}` })).statusCode, 401);
  }
  // Defaults with version 0.
  const defaultSettings = await h.app.inject({ method: 'GET', url: '/api/v1/user-state/settings', headers: { cookie: admin.cookie } });
  assert.equal(defaultSettings.statusCode, 200);
  assert.equal(defaultSettings.json().value.kind, 'settings');
  assert.equal(defaultSettings.json().value.version, 0);
  assert.equal(defaultSettings.json().value.value.theme, 'system');
  const defaultProfile = await h.app.inject({ method: 'GET', url: '/api/v1/user-state/profile', headers: { cookie: admin.cookie } });
  assert.deepEqual(defaultProfile.json().value, { kind: 'profile', value: { profile: null, conceptAliasMap: {} }, version: 0 });
  const defaultLifecycle = await h.app.inject({ method: 'GET', url: '/api/v1/user-state/knowledge_lifecycle', headers: { cookie: admin.cookie } });
  assert.deepEqual(defaultLifecycle.json().value, { kind: 'knowledge_lifecycle', value: { version: 1, entries: [] }, version: 0 });

  // Unknown kind → 404 for GET/PUT (uniform, no leak). Phase 4 opens llm_preference only when AI is configured:
  // GET returns the default {provider:null,model:null} version 0, PUT is 503 llm_not_configured.
  assert.equal((await h.app.inject({ method: 'GET', url: '/api/v1/user-state/notes', headers: { cookie: admin.cookie } })).statusCode, 404);
  const defaultPref = await h.app.inject({ method: 'GET', url: '/api/v1/user-state/llm_preference', headers: { cookie: admin.cookie } });
  assert.equal(defaultPref.statusCode, 200);
  assert.deepEqual(defaultPref.json().value, { kind: 'llm_preference', value: { provider: null, model: null }, version: 0 });
  const notConfiguredPref = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/llm_preference', headers: mutationHeaders(admin.cookie, admin.csrf), payload: { value: {}, expectedVersion: null } });
  assert.equal(notConfiguredPref.statusCode, 503);
  assert.equal(notConfiguredPref.json().error.code, 'llm_not_configured');

  // PUT requires auth + CSRF + strict body.
  const anonPut = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/settings', headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: { value: {}, expectedVersion: null } });
  assert.equal(anonPut.statusCode, 401);
  const csrfMissing = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/settings', headers: { origin: ORIGIN, cookie: admin.cookie, 'content-type': 'application/json' }, payload: { value: {}, expectedVersion: null } });
  assert.equal(csrfMissing.statusCode, 403);
  assert.equal(csrfMissing.json().error.code, 'csrf_invalid');
  const extraField = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/settings', headers: mutationHeaders(admin.cookie, admin.csrf), payload: { value: {}, expectedVersion: null, workspaceId: 'other' } });
  assert.equal(extraField.statusCode, 400);
  assert.equal(extraField.json().error.code, 'invalid_request');
  const arrayValue = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/settings', headers: mutationHeaders(admin.cookie, admin.csrf), payload: { value: [1, 2], expectedVersion: null } });
  assert.equal(arrayValue.statusCode, 400);

  // Create with expectedVersion null; forbidden settings fields stripped on write and read.
  const created = await h.app.inject({
    method: 'PUT', url: '/api/v1/user-state/settings', headers: mutationHeaders(admin.cookie, admin.csrf),
    payload: { value: { theme: 'dark', fontSize: 18, localOnly: true, enableEncryption: true, encryptionPassword: 'secret', cloudSyncEnabled: true, agentPersona: { displayName: '小助' } }, expectedVersion: null },
  });
  assert.equal(created.statusCode, 200, created.body);
  assert.deepEqual(created.json().value, { version: 1 });
  const storedRow = await h.db.query<{ value: Record<string, unknown> }>("SELECT value FROM user_settings WHERE kind='settings'");
  assert.equal(storedRow.rows.length, 1);
  for (const forbidden of ['localOnly', 'enableEncryption', 'encryptionPassword', 'cloudSyncEnabled']) assert.equal(forbidden in storedRow.rows[0].value, false, forbidden);
  const readBack = await h.app.inject({ method: 'GET', url: '/api/v1/user-state/settings', headers: { cookie: admin.cookie } });
  assert.equal(readBack.json().value.version, 1);
  assert.equal(readBack.json().value.value.theme, 'dark');
  assert.equal(readBack.json().value.value.fontSize, 18);
  assert.deepEqual(readBack.json().value.value.agentPersona, { displayName: '小助' });
  for (const forbidden of ['localOnly', 'enableEncryption', 'encryptionPassword', 'cloudSyncEnabled']) assert.equal(forbidden in readBack.json().value.value, false, forbidden);

  // Conflicts: create-only when exists; stale expectedVersion; integer expectedVersion when absent.
  const conflictNull = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/settings', headers: mutationHeaders(admin.cookie, admin.csrf), payload: { value: { theme: 'light' }, expectedVersion: null } });
  assert.equal(conflictNull.statusCode, 409);
  assert.equal(conflictNull.json().error.code, 'version_conflict');
  assert.equal(conflictNull.json().error.details.currentVersion, 1);
  assert.deepEqual(conflictNull.json().error.details.conflicts, [{ id: 'settings', expectedVersion: null, currentVersion: 1 }]);
  const conflictStale = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/settings', headers: mutationHeaders(admin.cookie, admin.csrf), payload: { value: { theme: 'light' }, expectedVersion: 0 } });
  assert.equal(conflictStale.statusCode, 409);
  assert.deepEqual(conflictStale.json().error.details.conflicts, [{ id: 'settings', expectedVersion: 0, currentVersion: 1 }]);
  const conflictMissing = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/profile', headers: mutationHeaders(admin.cookie, admin.csrf), payload: { value: { profile: null }, expectedVersion: 1 } });
  assert.equal(conflictMissing.statusCode, 409);
  assert.equal(conflictMissing.json().error.details.currentVersion, null);
  // Update with matching expectedVersion → version 2; concurrent second write with old version → 409.
  const update = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/settings', headers: mutationHeaders(admin.cookie, admin.csrf), payload: { value: { theme: 'light', fontSize: 20 }, expectedVersion: 1 } });
  assert.equal(update.statusCode, 200);
  assert.deepEqual(update.json().value, { version: 2 });
  const staleAfter = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/settings', headers: mutationHeaders(admin.cookie, admin.csrf), payload: { value: { theme: 'dark' }, expectedVersion: 1 } });
  assert.equal(staleAfter.statusCode, 409);
  assert.equal(staleAfter.json().error.details.currentVersion, 2);

  // Profile and knowledge_lifecycle validation.
  const profilePut = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/profile', headers: mutationHeaders(admin.cookie, admin.csrf), payload: { value: { profile: { version: 2, updatedAt: '2026-12-21T00:00:00.000Z' }, conceptAliasMap: { a: 'b' } }, expectedVersion: null } });
  assert.equal(profilePut.statusCode, 200);
  const profileBad = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/profile', headers: mutationHeaders(admin.cookie, admin.csrf), payload: { value: { profile: 'bad' }, expectedVersion: 1 } });
  assert.equal(profileBad.statusCode, 422);
  assert.equal(profileBad.json().error.code, 'validation_failed');
  assert.equal(profileBad.json().error.details.issues[0].path, 'value.profile');
  const lifecyclePut = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/knowledge_lifecycle', headers: mutationHeaders(admin.cookie, admin.csrf), payload: { value: { version: 1, entries: [{ id: 'a', title: 'A', aliases: ['aa'], at: '2026-12-21T00:00:00.000Z' }] }, expectedVersion: null } });
  assert.equal(lifecyclePut.statusCode, 200);
  const lifecycleBad = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/knowledge_lifecycle', headers: mutationHeaders(admin.cookie, admin.csrf), payload: { value: { version: 2, entries: [] }, expectedVersion: 1 } });
  assert.equal(lifecycleBad.statusCode, 422);
  assert.equal(lifecycleBad.json().error.code, 'validation_failed');

  // Cross-user isolation: member has its own workspace and cannot see or overwrite admin data.
  const createMember = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload: { email: 'bob@example.test', displayName: 'Bob' } });
  const bobActivated = await h.app.inject({ method: 'POST', url: '/api/v1/auth/activate', headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: { code: createMember.json().value.activationCode, password: 'Bob activation password 123' } });
  assert.equal(bobActivated.statusCode, 200);
  const bob = { cookie: cookiePair(bobActivated), csrf: bobActivated.json().value.csrfToken };
  const bobSettings = await h.app.inject({ method: 'GET', url: '/api/v1/user-state/settings', headers: { cookie: bob.cookie } });
  assert.equal(bobSettings.json().value.version, 0, 'member starts with own empty settings');
  const bobWriteAdminVersion = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/settings', headers: mutationHeaders(bob.cookie, bob.csrf), payload: { value: { theme: 'dark' }, expectedVersion: 2 } });
  assert.equal(bobWriteAdminVersion.statusCode, 409, 'cannot write against another user version');
  const bobCreate = await h.app.inject({ method: 'PUT', url: '/api/v1/user-state/settings', headers: mutationHeaders(bob.cookie, bob.csrf), payload: { value: { theme: 'light' }, expectedVersion: null } });
  assert.equal(bobCreate.statusCode, 200);
  assert.deepEqual(bobCreate.json().value, { version: 1 });
  // Admin still sees own version 2 / dark theme; admin cannot read Bob's data through API.
  const adminAgain = await h.app.inject({ method: 'GET', url: '/api/v1/user-state/settings', headers: { cookie: admin.cookie } });
  assert.equal(adminAgain.json().value.version, 2);
  assert.equal(adminAgain.json().value.value.theme, 'light');
  const rows = await h.db.query<{ user_id: string; workspace_id: string; kind: string; version: number }>("SELECT user_id, workspace_id, kind, version FROM user_settings WHERE kind='settings' ORDER BY version");
  assert.equal(rows.rows.length, 2);
  assert.notEqual(rows.rows[0].workspace_id, rows.rows[1].workspace_id);
  // Session cookies belong to their user only; a forged/random cookie is guest.
  const forged = await h.app.inject({ method: 'GET', url: '/api/v1/user-state/settings', headers: { cookie: 'loginote_session=' + opaqueToken() } });
  assert.equal(forged.statusCode, 401);
});

test('password hashing helper uses scrypt profile and constant-time verification', async () => {
  const hash = await hashPassword('A long enough password 123');
  assert.match(hash, /^scrypt\$32768\$8\$3\$/);
  assert.equal(await verifyPassword('A long enough password 123', hash), true);
  assert.equal(await verifyPassword('A long enough password 124', hash), false);
  assert.equal(await verifyPassword('A long enough password 123', null), false);
  assert.equal(await verifyPassword('A long enough password 123', 'scrypt$1$2$3$bad$bad'), false);
  assert.equal(tokenHash('abc').length, 64);
  const secret = Buffer.alloc(32, 1), other = Buffer.alloc(32, 2);
  assert.equal(sessionTokenHash(secret, 'tok').length, 64);
  assert.notEqual(sessionTokenHash(secret, 'tok'), sessionTokenHash(other, 'tok'), 'rotating the secret changes the session token hash');
});

test('web-api user-state kinds copy matches packages/core contract', async () => {
  const { readFile } = await import('node:fs/promises');
  const backend = await readFile(new URL('../src/userState/kinds.ts', import.meta.url), 'utf8');
  let sharedPath = new URL('../../../packages/core/src/userStateKinds.ts', import.meta.url);
  try { await readFile(sharedPath); } catch { sharedPath = new URL('../../../../packages/core/src/userStateKinds.ts', import.meta.url); }
  const shared = await readFile(sharedPath, 'utf8');
  const strip = (text: string) => text.slice(text.indexOf('export const USER_STATE_KINDS')).trim();
  assert.equal(strip(backend), strip(shared), 'apps/web-api/src/userState/kinds.ts must mirror packages/core/src/userStateKinds.ts');
});

test('user-state: settings timezone + style/wordcloud kinds validate and persist; invalid values rejected; per-user isolation', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await loginAndSession(h);
  const put = (actor: { cookie: string; csrf: string }, kind: string, value: unknown, expectedVersion: number | null) => h.app.inject({
    method: 'PUT', url: `/api/v1/user-state/${kind}`, headers: mutationHeaders(actor.cookie, actor.csrf), payload: { value, expectedVersion } as any,
  });
  // settings: valid IANA timezone accepted; invalid zone rejected 422.
  const settings = await h.app.inject({ method: 'GET', url: '/api/v1/user-state/settings', headers: { cookie: admin.cookie } });
  const settingsValue = settings.json().value;
  // First write creates the aggregate (expectedVersion null → version 1).
  assert.equal((await put(admin, 'settings', { ...settingsValue.value, timezone: 'Asia/Shanghai' }, null)).statusCode, 200);
  assert.equal((await h.app.inject({ method: 'GET', url: '/api/v1/user-state/settings', headers: { cookie: admin.cookie } })).json().value.value.timezone, 'Asia/Shanghai');
  const invalidZone = await put(admin, 'settings', { timezone: 'Mars/Olympus' }, 1);
  assert.equal(invalidZone.statusCode, 422);
  assert.equal(invalidZone.json().error.code, 'validation_failed');
  // style/wordcloud aggregates accept desktop-shaped documents.
  for (const [kind, value] of [
    ['style_raw', { version: 2, analysisCount: 3, sampleSize: 5 }],
    ['style_snapshot', { version: 2, updatedAt: '2026-01-01T00:00:00.000Z' }],
    ['style_trend', { version: 2, analysisCount: 2 }],
    ['wordcloud', { version: 2, items: [{ text: '学习', weight: 3 }] }],
  ] as const) {
    const res = await put(admin, kind, value, null);
    assert.equal(res.statusCode, 200, `${kind}: ${res.body}`);
    const loaded = await h.app.inject({ method: 'GET', url: `/api/v1/user-state/${kind}`, headers: { cookie: admin.cookie } });
    assert.deepEqual(loaded.json().value.value, value);
  }
  // Malformed style/wordcloud values rejected.
  assert.equal((await put(admin, 'wordcloud', { items: 'bad' }, null)).statusCode, 422);
  assert.equal((await put(admin, 'style_raw', { version: 99 }, null)).statusCode, 422);
  // Create-only semantics: stale null expectedVersion when the row already exists → 409.
  assert.equal((await put(admin, 'style_raw', { version: 2, analysisCount: 9 }, null)).statusCode, 409);
  // Update with the current version succeeds; stale version conflicts.
  const currentStyle = (await h.app.inject({ method: 'GET', url: '/api/v1/user-state/style_raw', headers: { cookie: admin.cookie } })).json().value;
  assert.equal((await put(admin, 'style_raw', { version: 2, analysisCount: 4 }, currentStyle.version)).statusCode, 200);
  assert.equal((await h.app.inject({ method: 'GET', url: '/api/v1/user-state/style_raw', headers: { cookie: admin.cookie } })).json().value.value.analysisCount, 4);
  // Cross-user isolation: a second member has an independent empty style aggregate.
  const createMember = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload: { email: 'style-member@example.test', displayName: 'Style' } });
  const activated = await h.app.inject({ method: 'POST', url: '/api/v1/auth/activate', headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: { code: createMember.json().value.activationCode, password: 'Style member password 123' } });
  assert.equal(activated.statusCode, 200);
  const member = { cookie: cookiePair(activated), csrf: activated.json().value.csrfToken };
  const memberStyle = await h.app.inject({ method: 'GET', url: '/api/v1/user-state/style_raw', headers: { cookie: member.cookie } });
  assert.deepEqual(memberStyle.json().value, { kind: 'style_raw', value: {}, version: 0 });
  assert.equal((await put(member, 'style_raw', { version: 2, analysisCount: 9 }, null)).statusCode, 200);
  const adminStyle = (await h.app.inject({ method: 'GET', url: '/api/v1/user-state/style_raw', headers: { cookie: admin.cookie } })).json();
  assert.equal(adminStyle.value.value.analysisCount, 4, 'member writes do not change admin aggregate (admin updated to 4 earlier)');
});

test('audit_logs written inside admin idempotency transaction roll back together on failure', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await loginAndSession(h);
  const before = (await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM audit_logs')).rows[0].n;
  // Duplicate email fails inside the transaction after the user lookup; no audit row should remain.
  const first = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload: { email: 'dup@example.test', displayName: 'Dup' } });
  assert.equal(first.statusCode, 201);
  const afterFirst = (await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM audit_logs')).rows[0].n;
  assert.equal(Number(afterFirst), Number(before) + 1);
  const dup = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey() }), payload: { email: 'DUP@example.test', displayName: 'Dup 2' } });
  assert.equal(dup.statusCode, 409);
  const afterDup = (await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM audit_logs')).rows[0].n;
  assert.equal(afterDup, afterFirst);
  const storedIdem = await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM idempotency_results");
  assert.equal(storedIdem.rows[0].n, '1', 'failed request must not persist idempotency record');
});

test('concurrent admin create for the same email yields one 201 and 409 email_exists for the rest (no 500)', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await loginAndSession(h);
  const requests = Array.from({ length: 6 }, () => h.app.inject({
    method: 'POST', url: '/api/v1/admin/users',
    headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey('race-create') }),
    payload: { email: 'Race@Example.test', displayName: 'Race' },
  }));
  const responses = await Promise.all(requests);
  const statuses = responses.map(res => res.statusCode).sort();
  assert.deepEqual(statuses, [201, 409, 409, 409, 409, 409], statuses.join(','));
  for (const res of responses.filter(item => item.statusCode === 409)) {
    assert.equal(res.json().error.code, 'email_exists');
  }
  assert.equal((await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM users WHERE email_normalized='race@example.test'")).rows[0].n, '1');
  assert.equal((await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email_normalized='race@example.test'")).rows[0].n, '1');
});

test('concurrent user-state create-only PUT yields one success and version_conflict for the rest', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await loginAndSession(h);
  const put = (theme: string) => h.app.inject({
    method: 'PUT', url: '/api/v1/user-state/settings',
    headers: mutationHeaders(admin.cookie, admin.csrf),
    payload: { value: { theme }, expectedVersion: null },
  });
  const responses = await Promise.all([put('dark'), put('light'), put('dark'), put('light'), put('dark')]);
  const statuses = responses.map(res => res.statusCode).sort();
  assert.deepEqual(statuses, [200, 409, 409, 409, 409], statuses.join(','));
  for (const res of responses.filter(item => item.statusCode === 409)) {
    const body = res.json().error;
    assert.equal(body.code, 'version_conflict');
    assert.equal(body.details.currentVersion, 1);
    assert.deepEqual(body.details.conflicts, [{ id: 'settings', expectedVersion: null, currentVersion: 1 }]);
  }
  const row = await h.db.query<{ version: number }>("SELECT version FROM user_settings WHERE kind='settings'");
  assert.equal(row.rows.length, 1);
  assert.equal(row.rows[0].version, 1);
  // Sequential follow-up update with expectedVersion 1 still works.
  const next = await h.app.inject({
    method: 'PUT', url: '/api/v1/user-state/settings',
    headers: mutationHeaders(admin.cookie, admin.csrf),
    payload: { value: { theme: 'dark' }, expectedVersion: 1 },
  });
  assert.equal(next.statusCode, 200);
  assert.deepEqual(next.json().value, { version: 2 });
});

test('admin write endpoints are rate limited per actor (429 + Retry-After)', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await loginAndSession(h);
  const { ADMIN_WRITES_PER_MINUTE } = await import('../src/routes/admin.js');
  const targetId = admin.dto.user.id;
  const patch = () => h.app.inject({
    method: 'PATCH', url: `/api/v1/admin/users/${targetId}`,
    headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey('admin-rl') }),
    payload: { displayName: '管理员' },
  });
  for (let i = 0; i < ADMIN_WRITES_PER_MINUTE; i += 1) {
    const res = await patch();
    assert.equal(res.statusCode, 200, `admin write ${i}`);
  }
  const limited = await patch();
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().error.code, 'rate_limited');
  assert.equal(limited.json().error.retryable, true);
  assert.ok(limited.json().error.retryAfterSeconds >= 1 && limited.json().error.retryAfterSeconds <= 60);
  assert.equal(limited.headers['retry-after'], String(limited.json().error.retryAfterSeconds));
  // Reads are not counted against the write bucket.
  const list = await h.app.inject({ method: 'GET', url: '/api/v1/admin/users', headers: { cookie: admin.cookie } });
  assert.equal(list.statusCode, 200);
});

test('idempotency replay of activation code works while valid and is redacted once consumed, revoked or expired', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await loginAndSession(h);
  const createBody = { email: 'replay@example.test', displayName: 'Replay' };
  const createKey = idemKey('replay-create');
  const createOnce = () => h.app.inject({
    method: 'POST', url: '/api/v1/admin/users',
    headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': createKey }), payload: createBody,
  });
  const first = await createOnce();
  assert.equal(first.statusCode, 201, first.body);
  const code = first.json().value.activationCode;
  assert.equal(typeof code, 'string');
  // While still valid, same key + same body replays the identical response (including the code).
  const replayValid = await createOnce();
  assert.equal(replayValid.statusCode, 201);
  assert.deepEqual(replayValid.json().value, first.json().value);
  assert.equal(replayValid.json().value.activationCode, code);

  // Consume the code via activation; replaying create must NOT return the plaintext code again.
  const activated = await h.app.inject({ method: 'POST', url: '/api/v1/auth/activate', headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: { code, password: 'Replay member password 123' } });
  assert.equal(activated.statusCode, 200, activated.body);
  const replayAfterUse = await createOnce();
  assert.equal(replayAfterUse.statusCode, 201);
  assert.equal(replayAfterUse.json().value.activationCode, null);
  assert.equal(replayAfterUse.json().value.activationCodeUnavailable, true);
  assert.equal(replayAfterUse.json().value.user.id, first.json().value.user.id, 'replay does not create a new user');
  assert.equal(replayAfterUse.body.includes(code), false, 'consumed code must not be replayed');
  const storedAfterUse = await h.db.query<{ result: Record<string, unknown> }>('SELECT result FROM idempotency_results WHERE idempotency_key=$1', [createKey]);
  assert.equal(JSON.stringify(storedAfterUse.rows[0].result).includes(code), false, 'stored idempotency result is redacted');
  // A third replay stays redacted and still does not create another user.
  const replayAgain = await createOnce();
  assert.equal(replayAgain.json().value.activationCode, null);
  assert.equal((await h.db.query<{ n: string }>("SELECT count(*)::text AS n FROM users WHERE email_normalized='replay@example.test'")).rows[0].n, '1');

  // Revoked (regenerated) code is also redacted from the old replay.
  const createKey2 = idemKey('replay-create-2');
  const secondBody = { email: 'replay2@example.test', displayName: 'Replay2' };
  const create2 = () => h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': createKey2 }), payload: secondBody });
  const created2 = await create2();
  assert.equal(created2.statusCode, 201);
  const targetId = created2.json().value.user.id;
  assert.equal(typeof (await create2()).json().value.activationCode, 'string', 'replay while valid');
  const regen = await h.app.inject({
    method: 'POST', url: `/api/v1/admin/users/${targetId}/activation-code`,
    headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey('replay-regen') }), payload: {},
  });
  assert.equal(regen.statusCode, 200);
  const replayAfterRevoke = await create2();
  assert.equal(replayAfterRevoke.json().value.activationCode, null);
  assert.equal(replayAfterRevoke.json().value.activationCodeUnavailable, true);

  // Expired code is redacted on replay too.
  const createKey3 = idemKey('replay-create-3');
  const created3 = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': createKey3 }), payload: { email: 'replay3@example.test', displayName: 'Replay3' } });
  assert.equal(created3.statusCode, 201);
  const code3 = created3.json().value.activationCode;
  await h.db.query('UPDATE activation_codes SET expires_at = $2 WHERE code_hash=$1', [createHash('sha256').update(code3).digest('hex'), new Date(h.now.value - 3_600_000)]);
  const replayAfterExpiry = await h.app.inject({ method: 'POST', url: '/api/v1/admin/users', headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': createKey3 }), payload: { email: 'replay3@example.test', displayName: 'Replay3' } });
  assert.equal(replayAfterExpiry.json().value.activationCode, null);
  assert.equal(replayAfterExpiry.json().value.activationCodeUnavailable, true);

  // Old idempotency rows are pruned opportunistically (24h retention).
  await h.db.query("UPDATE idempotency_results SET created_at = now() - interval '48 hours' WHERE idempotency_key=$1", [createKey]);
  const before = (await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM idempotency_results WHERE idempotency_key=$1', [createKey])).rows[0].n;
  assert.equal(before, '1');
  const afterPrune = await h.app.inject({ method: 'PATCH', url: `/api/v1/admin/users/${admin.dto.user.id}`, headers: mutationHeaders(admin.cookie, admin.csrf, { 'idempotency-key': idemKey('prune-trigger') }), payload: { displayName: '管理员' } });
  assert.equal(afterPrune.statusCode, 200);
  assert.equal((await h.db.query<{ n: string }>('SELECT count(*)::text AS n FROM idempotency_results WHERE idempotency_key=$1', [createKey])).rows[0].n, '0');
});

test('rotating LOGINOTE_SESSION_SECRET invalidates existing sessions', async t => {
  if (!requireDatabase(t)) return;
  const h = await createHarness(t);
  await bootstrap(h);
  const admin = await loginAndSession(h);
  const before = await h.app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie: admin.cookie } });
  assert.equal(before.json().value.kind, 'authenticated');
  // Same database, different session secret → old cookie no longer maps to a session row.
  const rotated = createApp({
    config: { ...h.config, sessionSecret: Buffer.alloc(32, 99) },
    db: h.db,
    storage: new LocalBlobStore(path.join(await makeTempDir('p2rot').then(f => { t.after(() => f.cleanup()); return f.directory; }), 'files')),
    log: () => undefined,
    clock: () => new Date(h.now.value),
  });
  t.after(() => rotated.close());
  const after = await rotated.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie: admin.cookie } });
  assert.deepEqual(after.json().value, { kind: 'guest' });
  const protectedAfter = await rotated.inject({ method: 'GET', url: '/api/v1/user-state/settings', headers: { cookie: admin.cookie } });
  assert.equal(protectedAfter.statusCode, 401);
  // Fresh sign-in under the new secret works and uses the new keyed hash.
  const fresh = await signIn(rotated, ADMIN_EMAIL, ADMIN_PASSWORD);
  assert.equal(fresh.statusCode, 200);
  const freshCookie = cookiePair(fresh);
  assert.equal((await rotated.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie: freshCookie } })).json().value.kind, 'authenticated');
});
