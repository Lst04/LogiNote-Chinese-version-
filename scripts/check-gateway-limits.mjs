#!/usr/bin/env node
/**
 * Reproducible gateway upload-limit check (Phase 5/6).
 *
 * Builds and starts a disposable compose stack with a small upload limit, then
 * asserts through the real Caddy gateway:
 *   - a file exactly at LOGINOTE_MAX_UPLOAD_BYTES is accepted (201),
 *   - a file one byte over is rejected by the API (413 payload_too_large JSON),
 *   - a multipart body over LOGINOTE_GATEWAY_MAX_BODY_BYTES is rejected by Caddy (413).
 * After that it tears the stack down (down -v) and removes the temp env.
 *
 * Requires Docker (Docker Desktop / Engine) and build access. CI runners with
 * docker-in-docker can run it in an optional, non-blocking job (documented in
 * docs/web-platform/deployment.md); it is intentionally not part of the default
 * unit-test suite because image builds take minutes.
 *
 * Usage: node scripts/check-gateway-limits.mjs [--keep]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const composeFile = path.join(repoRoot, 'deploy', 'compose.yaml');
const envFile = path.join(repoRoot, 'deploy', '.env');
const keep = process.argv.includes('--keep');
const uploadLimit = 10_240;
const gatewayLimit = uploadLimit + 1_024 * 1_024; // 1 MiB multipart overhead
const port = Number(process.env.LOGINOTE_GATEWAY_TEST_PORT || 18189);
const base = `http://127.0.0.1:${port}`;
const origin = 'http://localhost:8080';
const adminEmail = 'gateway@example.test';
const adminPassword = 'Gateway boundary password 123';
let started = false;

function compose(args) {
  return execFileSync('docker', ['compose', '-f', composeFile, ...args], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function fail(message) {
  console.error(`[check-gateway-limits] FAIL: ${message}`);
  process.exitCode = 1;
}

async function waitReady(timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/readyz`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await delay(1000);
  }
  throw new Error('stack did not become ready');
}

async function upload(name, bytes, headers) {
  const form = new FormData();
  form.set('metadata', JSON.stringify({ title: name }));
  form.set('file', new Blob([bytes]), name);
  const res = await fetch(`${base}/api/v1/documents`, {
    method: 'POST',
    headers: { Origin: origin, ...headers },
    body: form,
  });
  let body = '';
  try { body = await res.text(); } catch { /* Caddy may close the connection */ }
  return { status: res.status, body };
}

async function main() {
  if (!existsSync(composeFile)) { fail(`compose file missing: ${composeFile}`); return; }
  if (existsSync(envFile)) { fail('deploy/.env already exists; refusing to overwrite'); return; }
  const secret = randomBytes(32).toString('base64');
  const envTemplate = readFileSync(path.join(repoRoot, 'deploy', '.env.example'), 'utf8')
    .replace(/^LOGINOTE_SESSION_SECRET=.*$/m, `LOGINOTE_SESSION_SECRET=${secret}`)
    .replace(/^POSTGRES_PASSWORD=.*$/m, 'POSTGRES_PASSWORD=gateway_test_pw')
    .replace(/^# LOGINOTE_HTTP_PORT=.*$/m, `LOGINOTE_HTTP_PORT=${port}`)
    .replace(/^LOGINOTE_BOOTSTRAP_ADMIN_EMAIL=.*$/m, 'LOGINOTE_BOOTSTRAP_ADMIN_EMAIL=')
    .replace(/^LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD=.*$/m, 'LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD=')
    .replace(/^# LOGINOTE_MAX_UPLOAD_BYTES=.*$/m, `LOGINOTE_MAX_UPLOAD_BYTES=${uploadLimit}`)
    .replace(/^# LOGINOTE_GATEWAY_MAX_BODY_BYTES=.*$/m, `LOGINOTE_GATEWAY_MAX_BODY_BYTES=${gatewayLimit}`)
    .replace(/^# LOGINOTE_EMBEDDER=.*$/m, 'LOGINOTE_EMBEDDER=fake')
    .replace(/^LOGINOTE_BOOTSTRAP_ADMIN_EMAIL=$/m, `LOGINOTE_BOOTSTRAP_ADMIN_EMAIL=${adminEmail}`)
    .replace(/^LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD=$/m, `LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD=${adminPassword}`);
  writeFileSync(envFile, envTemplate, { mode: 0o600 });
  try {
    console.log('[check-gateway-limits] building + starting disposable stack…');
    compose(['up', '-d', '--build']);
    started = true;
    await waitReady();
    const signIn = await fetch(`${base}/api/v1/auth/sign-in`, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    });
    if (!signIn.ok) throw new Error(`sign-in failed: ${signIn.status} ${await signIn.text()}`);
    const cookie = signIn.headers.getSetCookie()[0].split(';')[0];
    const csrf = (await signIn.json()).value.csrfToken;
    const auth = { Cookie: cookie, 'X-CSRF-Token': csrf, 'Idempotency-Key': `gateway-limit-${Date.now()}` };
    const ok = await upload('ok.txt', new TextEncoder().encode('x'.repeat(3_600)), auth);
    if (ok.status !== 201) throw new Error(`normal upload expected 201, got ${ok.status} ${ok.body}`);
    const exact = await upload('exact.txt', new TextEncoder().encode('e'.repeat(uploadLimit)), auth);
    if (exact.status !== 201) throw new Error(`exact-limit upload expected 201, got ${exact.status} ${exact.body}`);
    const over = await upload('over.txt', new TextEncoder().encode('o'.repeat(uploadLimit + 1)), auth);
    if (over.status !== 413 || !over.body.includes('payload_too_large')) throw new Error(`API 413 expected, got ${over.status} ${over.body.slice(0, 200)}`);
    const gatewayOver = await upload('gateway-over.txt', new TextEncoder().encode('g'.repeat(gatewayLimit)), auth);
    if (gatewayOver.status !== 413) throw new Error(`Caddy 413 expected, got ${gatewayOver.status}`);
    console.log('[check-gateway-limits] OK: exact=201, over=413(api), gateway=413(caddy)');
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  } finally {
    if (started && !keep) {
      console.log('[check-gateway-limits] tearing down disposable stack…');
      try { compose(['down', '-v', '--remove-orphans']); } catch (error) { fail(`down failed: ${error.message}`); }
    }
    if (!keep) rmSync(envFile, { force: true });
  }
}

main().catch(error => { fail(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
