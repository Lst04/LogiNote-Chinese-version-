import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { readConfig, describeConfigFailure, decodeSessionSecret, validateDatabaseUrl, validatePublicUrl, parseTrustedProxies } from '../src/config.js';
import { validEnv } from './helpers.js';

test('valid environment produces defaults and parsed values', () => {
  const secret = randomBytes(32).toString('base64');
  const config = readConfig(validEnv({ LOGINOTE_SESSION_SECRET: secret }));
  assert.equal(config.publicUrl, 'http://localhost:8080');
  assert.equal(config.secureCookies, false);
  assert.equal(config.maxUploadBytes, 209_715_200);
  assert.equal(config.workspaceQuotaBytes, 5_368_709_120);
  assert.equal(config.sessionTtlDays, 30);
  assert.equal(config.activationTtlHours, 168);
  assert.equal(config.port, 0);
  assert.equal(config.sessionSecret.length, 32);
  assert.equal(config.publicOrigin, 'http://localhost:8080');
});

test('public URL defaults and https decides secure cookies', () => {
  assert.equal(validatePublicUrl(undefined).origin, 'http://localhost:8080');
  assert.equal(validatePublicUrl('').origin, 'http://localhost:8080');
  const https = readConfig(validEnv({ LOGINOTE_PUBLIC_URL: 'https://notes.example.test:8443/' }));
  assert.equal(https.secureCookies, true);
  assert.equal(https.publicUrl, 'https://notes.example.test:8443');
  for (const invalid of ['ftp://example.test', 'not a url', 'https://user:pass@example.test', 'https://example.test/path', 'https://example.test/?x=1', 'https://example.test/#x']) {
    assert.throws(() => validatePublicUrl(invalid), /LOGINOTE_PUBLIC_URL/);
  }
});

test('session secret accepts base64, base64url and hex but rejects weak values', () => {
  const bytes = randomBytes(32);
  assert.equal(decodeSessionSecret(bytes.toString('base64')).length, 32);
  assert.equal(decodeSessionSecret(bytes.toString('base64url')).length, 32);
  assert.equal(decodeSessionSecret(bytes.toString('hex')).length, 32);
  assert.equal(decodeSessionSecret(randomBytes(48).toString('base64')).length, 48);
  for (const invalid of [undefined, '', 'CHANGE_ME', 'CHANGE_ME_BASE64', randomBytes(16).toString('base64'), 'short', randomBytes(31).toString('hex')]) {
    assert.throws(() => decodeSessionSecret(invalid as any), /LOGINOTE_SESSION_SECRET/);
  }
});

test('database URL validation requires postgres and rejects overrides', () => {
  assert.equal(validateDatabaseUrl('postgres://u:p@db:5432/loginote').protocol, 'postgres:');
  assert.equal(validateDatabaseUrl('postgresql://u:p@db:5432/loginote?sslmode=require').searchParams.get('sslmode'), 'require');
  for (const invalid of [undefined, '', 'mysql://u:p@db/loginote', 'postgres://', 'postgres://u:p@db/loginote?host=evil']) {
    assert.throws(() => validateDatabaseUrl(invalid as any), /DATABASE_URL/);
  }
});

test('numeric settings reject negatives and zero where disallowed', () => {
  const zeroQuota = readConfig(validEnv({ LOGINOTE_WORKSPACE_QUOTA_BYTES: '0' }));
  assert.equal(zeroQuota.workspaceQuotaBytes, 0);
  assert.throws(() => readConfig(validEnv({ LOGINOTE_MAX_UPLOAD_BYTES: '0' })), /LOGINOTE_MAX_UPLOAD_BYTES/);
  assert.throws(() => readConfig(validEnv({ LOGINOTE_MAX_UPLOAD_BYTES: '-1' })), /LOGINOTE_MAX_UPLOAD_BYTES/);
  assert.throws(() => readConfig(validEnv({ LOGINOTE_MAX_UPLOAD_BYTES: 'abc' })), /LOGINOTE_MAX_UPLOAD_BYTES/);
  assert.throws(() => readConfig(validEnv({ LOGINOTE_WORKSPACE_QUOTA_BYTES: '-5' })), /LOGINOTE_WORKSPACE_QUOTA_BYTES/);
  assert.throws(() => readConfig(validEnv({ LOGINOTE_SESSION_TTL_DAYS: '0' })), /LOGINOTE_SESSION_TTL_DAYS/);
  assert.throws(() => readConfig(validEnv({ LOGINOTE_ACTIVATION_TTL_HOURS: '0' })), /LOGINOTE_ACTIVATION_TTL_HOURS/);
  assert.throws(() => readConfig(validEnv({ LOGINOTE_API_PORT: '70000' })), /LOGINOTE_API_PORT/);
  assert.equal(readConfig(validEnv({ LOGINOTE_MAX_UPLOAD_BYTES: '1048576', LOGINOTE_WORKSPACE_QUOTA_BYTES: '4096' })).maxUploadBytes, 1_048_576);
});

test('invalid startup configuration process exits non-zero without leaking secrets', async () => {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const entry = fileURLToPath(new URL('../src/migrate.ts', import.meta.url));
  const secret = 'super-secret-value-should-not-appear-' + randomBytes(8).toString('hex');
  const env = {
    ...process.env,
    LOGINOTE_SESSION_SECRET: secret,
    LOGINOTE_PUBLIC_URL: 'not-a-url',
    DATABASE_URL: 'postgres://user:' + secret + '@127.0.0.1:1/db',
  };
  const child = spawn(process.execPath, ['--import', 'tsx', entry], { cwd: fileURLToPath(new URL('..', import.meta.url)), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += String(chunk); });
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const status = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  assert.notEqual(status, 0);
  const lines = (stdout + stderr).trim().split('\n');
  assert.equal(lines.length, 1, 'migrate prints exactly one safe JSON line');
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.event, 'migrate_failed');
  assert.ok(parsed.message.includes('LOGINOTE_PUBLIC_URL'));
  assert.equal((stdout + stderr).includes(secret), false, 'secret must not be printed');
  assert.equal(describeConfigFailure(new Error(secret)).includes(secret), false);
  // Now verify the safe message for an invalid config does not contain the secret.
  try { readConfig(validEnv({ LOGINOTE_PUBLIC_URL: 'bad', LOGINOTE_SESSION_SECRET: secret })); } catch (error) {
    const text = describeConfigFailure(error);
    assert.ok(text.includes('LOGINOTE_PUBLIC_URL'));
    assert.equal(text.includes(secret), false);
  }
});

test('main entry refuses to start with invalid config and emits safe JSON error', async () => {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const secret = randomBytes(32).toString('base64');
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, LOGINOTE_SESSION_SECRET: 'too-short', LOGINOTE_PUBLIC_URL: 'http://localhost:8080', DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += String(chunk); });
  child.stderr.on('data', chunk => { output += String(chunk); });
  const status = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  assert.notEqual(status, 0);
  const parsed = JSON.parse(output.trim());
  assert.equal(parsed.event, 'api_start_failed');
  assert.ok(parsed.message.includes('LOGINOTE_SESSION_SECRET'));
  assert.equal(output.includes(secret), false);
});

test('main entry refuses to start when files volume is not writable and emits safe JSON', async () => {
  const { spawn } = await import('node:child_process');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const os = await import('node:os');
  const path = await import('node:path');
  const temp = await mkdtemp(path.join(os.tmpdir(), 'loginote-files-'));
  try {
    const notADir = path.join(temp, 'file-as-files-dir');
    await writeFile(notADir, 'x');
    const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
    const child = spawn(process.execPath, ['--import', 'tsx', entry], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: {
        ...process.env,
        LOGINOTE_SESSION_SECRET: randomBytes(32).toString('base64'),
        LOGINOTE_PUBLIC_URL: 'http://localhost:8080',
        DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db',
        LOGINOTE_API_HOST: '127.0.0.1',
        LOGINOTE_API_PORT: '0',
        LOGINOTE_FILES_DIR: notADir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { output += String(chunk); });
    const status = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    assert.notEqual(status, 0);
    const lines = output.trim().split('\n');
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.event, 'api_start_failed');
    assert.ok(parsed.message.includes('文件存储卷不可写'));
    assert.equal(output.includes(notADir), false, 'must not leak filesystem path');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});


test('trusted proxy CIDRs default to private+loopback and reject malformed entries', () => {
  assert.deepEqual(readConfig(validEnv()).trustedProxies, ['loopback', 'linklocal', 'uniquelocal']);
  assert.equal(parseTrustedProxies('').length, 0);
  assert.equal(parseTrustedProxies('none').length, 0);
  assert.deepEqual(parseTrustedProxies('127.0.0.1, 172.18.0.0/16, ::1'), ['127.0.0.1', '172.18.0.0/16', '::1']);
  assert.deepEqual(parseTrustedProxies('127.0.0.1/32, 10.0.0.0/8, ::1/128, fd00::/8'), ['127.0.0.1/32', '10.0.0.0/8', '::1/128', 'fd00::/8']);
  for (const invalid of ['not-an-ip', '1.2.3.4/999', 'foo,bar', ',', '999.999.999.999', '1.2.3.4/33', '::1/999', '2001:db8::/129', '1.2.3.4/-1', '1.2.3.4/abc', '::gg']) {
    assert.throws(() => parseTrustedProxies(invalid), (error: unknown) => error instanceof Error && error.name === 'ConfigError' && error.message.includes('LOGINOTE_TRUSTED_PROXY_CIDRS'), invalid);
  }
  assert.deepEqual(readConfig(validEnv({ LOGINOTE_TRUSTED_PROXY_CIDRS: 'none' })).trustedProxies, []);
  assert.deepEqual(readConfig(validEnv({ LOGINOTE_TRUSTED_PROXY_CIDRS: '172.18.0.0/16' })).trustedProxies, ['172.18.0.0/16']);
});

test('import body limit defaults to 50 MiB and may only be lowered', () => {
  assert.equal(readConfig(validEnv()).importMaxBytes, 50 * 1024 * 1024);
  assert.equal(readConfig(validEnv({ LOGINOTE_IMPORT_MAX_BYTES: '65536' })).importMaxBytes, 65536);
  assert.throws(() => readConfig(validEnv({ LOGINOTE_IMPORT_MAX_BYTES: String(50 * 1024 * 1024 + 1) })), /LOGINOTE_IMPORT_MAX_BYTES/);
  assert.throws(() => readConfig(validEnv({ LOGINOTE_IMPORT_MAX_BYTES: '0' })), /LOGINOTE_IMPORT_MAX_BYTES/);
});
