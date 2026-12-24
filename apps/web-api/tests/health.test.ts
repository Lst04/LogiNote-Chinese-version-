import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { createDatabase, type Database } from '../src/db.js';
import { createApp } from '../src/http.js';
import { applyMigrations } from '../src/migrations.js';
import { LocalBlobStore } from '../src/storage/blobStore.js';
import { readConfig } from '../src/config.js';
import { createIsolatedDatabase, makeTempDir, requireDatabase, validEnv } from './helpers.js';

async function appFor(databaseUrl: string, filesDir: string, migrationsDirectory?: string, dbOverride?: Database) {
  const config = readConfig(validEnv({ DATABASE_URL: databaseUrl, LOGINOTE_PUBLIC_URL: 'https://notes.example.test' }));
  const db = dbOverride ?? createDatabase(databaseUrl);
  const storage = new LocalBlobStore(path.join(filesDir, 'files'));
  const app = createApp({ config, db, storage, migrationsDirectory, readyCacheMs: 0, log: () => undefined });
  return { app, db, storage };
}

test('healthz returns alive without database', async t => {
  const fixture = await makeTempDir('healthz'); t.after(() => fixture.cleanup());
  const brokenDb: Database = {
    async query() { throw new Error('db down'); },
    async transaction<T>(work: (sql: any) => Promise<T>): Promise<T> { return work(this); },
    async close() {},
  } as Database;
  const { app } = await appFor('postgres://u:p@127.0.0.1:1/db', fixture.directory, undefined, brokenDb);
  t.after(() => app.close());
  const res = await app.inject({ method: 'GET', url: '/healthz' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().value, { status: 'alive' });
  assert.equal(res.headers['cache-control'], 'no-store');
});

test('readyz is 200 after migrations and reflects migration version', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('ready'); t.after(() => dbFixture.close());
  const fixture = await makeTempDir('readyfiles'); t.after(() => fixture.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  await applyMigrations(db);
  const { app } = await appFor(dbFixture.appUrl, fixture.directory, undefined, db);
  t.after(() => app.close());
  const res = await app.inject({ method: 'GET', url: '/readyz' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.value.status, 'ready');
  assert.equal(body.value.storage, 'writable');
  assert.equal(body.value.migrationVersion, '010_import.sql');
  assert.equal(res.headers['cache-control'], 'no-store');
});

test('readyz returns 503 with safe body when database is unreachable', async t => {
  const fixture = await makeTempDir('readydown'); t.after(() => fixture.cleanup());
  const brokenDb: Database = {
    async query() { throw new Error('connect ECONNREFUSED 10.1.2.3:5432 /var/run/postgres'); },
    async transaction<T>(work: (sql: any) => Promise<T>): Promise<T> { return work(this); },
    async close() {},
  } as Database;
  const { app } = await appFor('postgres://u:p@127.0.0.1:1/db', fixture.directory, undefined, brokenDb);
  t.after(() => app.close());
  const res = await app.inject({ method: 'GET', url: '/readyz' });
  assert.equal(res.statusCode, 503);
  const body = res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'service_unavailable');
  assert.deepEqual(body.error.details, { failed: ['database', 'migrations'] });
  for (const leak of ['ECONNREFUSED', '10.1.2.3', '/var/run', 'at ']) assert.equal(res.body.includes(leak), false, leak);
  assert.equal(res.headers['retry-after'], '5');
});

test('readyz returns 503 when migrations are missing or different', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('migr'); t.after(() => dbFixture.close());
  const fixture = await makeTempDir('migrfiles'); t.after(() => fixture.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  t.after(() => db.close());
  const migrations = path.join(fixture.directory, 'migrations');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(migrations, { recursive: true });
  await writeFile(path.join(migrations, '001_baseline.sql'), 'SELECT 1;');
  const { app } = await appFor(dbFixture.appUrl, fixture.directory, migrations, db);
  t.after(() => app.close());
  const before = await app.inject({ method: 'GET', url: '/readyz' });
  assert.equal(before.statusCode, 503);
  assert.deepEqual(before.json().error.details, { failed: ['migrations'] });
  await applyMigrations(db, migrations);
  const after = await app.inject({ method: 'GET', url: '/readyz' });
  assert.equal(after.statusCode, 200);
  assert.equal(after.json().value.migrationVersion, '001_baseline.sql');
  // A newer available migration makes the service not-ready until migrate runs.
  await writeFile(path.join(migrations, '002_next.sql'), 'SELECT 1;');
  const stale = await app.inject({ method: 'GET', url: '/readyz' });
  assert.equal(stale.statusCode, 503);
  assert.deepEqual(stale.json().error.details, { failed: ['migrations'] });
});

test('readyz returns 503 when storage is not writable', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('readyro'); t.after(() => dbFixture.close());
  const fixture = await makeTempDir('readyrofiles'); t.after(() => fixture.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  await applyMigrations(db);
  const blocked = new LocalBlobStore(path.join(fixture.directory, 'files'));
  const failing = Object.create(blocked) as LocalBlobStore;
  failing.writable = async () => false;
  const config = readConfig(validEnv({ DATABASE_URL: dbFixture.appUrl }));
  const app = createApp({
    config, db, storage: failing, readyCacheMs: 0, log: () => undefined,
  });
  t.after(async () => { await app.close(); await db.close(); });
  const res = await app.inject({ method: 'GET', url: '/readyz' });
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.json().error.details, { failed: ['storage'] });
  assert.equal(res.body.includes(fixture.directory), false);
});

test('readyz result is briefly cached', async t => {
  const fixture = await makeTempDir('readycache'); t.after(() => fixture.cleanup());
  let queries = 0;
  const fakeDb: Database = {
    async query(text: string) {
      queries += 1;
      if (text.includes('to_regclass')) return { rows: [{ exists: true }], rowCount: 1 };
      if (text.includes('schema_migrations')) return { rows: [{ name: '001_baseline.sql', checksum: 'x', applied_at: new Date() }], rowCount: 1 };
      return { rows: [{ ok: 1 }], rowCount: 1 };
    },
    async transaction<T>(work: (sql: any) => Promise<T>): Promise<T> { return work(this); },
    async close() {},
  } as unknown as Database;
  const dir = path.join(fixture.directory, 'migrations');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, '001_baseline.sql'), 'SELECT 1;');
  let now = 1000;
  const config = readConfig(validEnv());
  const storage = new LocalBlobStore(path.join(fixture.directory, 'files'));
  const app = createApp({ config, db: fakeDb, storage, migrationsDirectory: dir, readyCacheMs: 1000, now: () => now, log: () => undefined });
  t.after(() => app.close());
  const first = await app.inject({ method: 'GET', url: '/readyz' });
  assert.equal(first.statusCode, 200);
  const countAfterFirst = queries;
  now += 500;
  const second = await app.inject({ method: 'GET', url: '/readyz' });
  assert.equal(second.statusCode, 200);
  assert.equal(queries, countAfterFirst, 'cached within readyCacheMs');
  now += 600;
  await app.inject({ method: 'GET', url: '/readyz' });
  assert.ok(queries > countAfterFirst, 'cache expires');
});
