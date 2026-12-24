import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { createDatabase, type Database } from '../src/db.js';
import { applyMigrations, appliedMigrationVersion, latestMigrationVersion, readMigrationFiles } from '../src/migrations.js';
import { createIsolatedDatabase, makeTempDir, requireDatabase } from './helpers.js';

test('applies Phase 1/2 migrations idempotently with expected tables and constraints', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('mig'); t.after(() => dbFixture.close());
  const db = createDatabase(dbFixture.appUrl);
  t.after(() => db.close());
  assert.equal(await appliedMigrationVersion(db), null);
  const files = await readMigrationFiles();
  const applied = await applyMigrations(db);
  assert.deepEqual(applied, ['001_baseline.sql', '002_accounts.sql', '003_notes.sql', '004_ai_usage.sql', '005_ai_idempotency.sql', '006_documents.sql', '007_retrieval.sql', '008_textbook.sql', '009_learning.sql', '010_import.sql']);
  assert.deepEqual(await applyMigrations(db), [], 'idempotent re-run applies nothing');
  assert.equal(await appliedMigrationVersion(db), '010_import.sql');
  assert.equal(await latestMigrationVersion(), '010_import.sql');
  const tables = await db.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
  assert.deepEqual(tables.rows.map(row => row.name), [
    'activation_codes', 'audit_logs', 'cognition_items', 'cognition_relations', 'document_chunks', 'document_note_bindings', 'documents', 'files', 'generated_artifacts', 'idempotency_results', 'import_runs', 'learning_episodes', 'learning_events',
    'llm_quota_reservations', 'llm_usage', 'note_chunks', 'note_user_states', 'notes', 'rate_limits', 'review_records', 'schema_migrations', 'sessions', 'user_settings', 'users', 'worker_status', 'workspaces',
  ]);
  const migrations = await db.query<{ name: string; checksum: string; applied_at: Date }>('SELECT name, checksum, applied_at FROM schema_migrations ORDER BY name');
  assert.deepEqual(migrations.rows.map(row => row.name), ['001_baseline.sql', '002_accounts.sql', '003_notes.sql', '004_ai_usage.sql', '005_ai_idempotency.sql', '006_documents.sql', '007_retrieval.sql', '008_textbook.sql', '009_learning.sql', '010_import.sql']);
  for (const row of migrations.rows) {
    assert.match(row.checksum, /^[0-9a-f]{64}$/);
    assert.ok(row.applied_at instanceof Date);
  }
  // Key constraints from the Phase 2 design.
  const constraints = await db.query<{ conname: string; def: string }>(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE conrelid IN ('users'::regclass, 'workspaces'::regclass, 'user_settings'::regclass, 'idempotency_results'::regclass)`);
  const defs = constraints.rows.map(row => row.def).join('\n');
  assert.match(defs, /PRIMARY KEY \(user_id, workspace_id, kind\)/);
  assert.match(defs, /PRIMARY KEY \(user_id, idempotency_key\)/);
  assert.match(defs, /UNIQUE \(owner_user_id\)/);
  assert.match(defs, /role IN \('admin','member'\)|role = ANY/);
  const indexes = await db.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE schemaname='public'");
  const names = indexes.rows.map(row => row.indexname);
  for (const expected of ['users_email_lower_idx', 'activation_codes_user_idx', 'sessions_user_idx']) assert.ok(names.includes(expected), expected);
  assert.equal(files.length, 10);
});

test('checksum mismatch is rejected without applying later migrations', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('sum'); t.after(() => dbFixture.close());
  const dir = (await makeTempDir('migsum')); t.after(() => dir.cleanup());
  const migrations = path.join(dir.directory, 'migrations');
  await mkdir(migrations, { recursive: true });
  await writeFile(path.join(migrations, '001_first.sql'), 'CREATE TABLE first_table(id int);');
  const db = createDatabase(dbFixture.appUrl);
  t.after(() => db.close());
  assert.deepEqual(await applyMigrations(db, migrations), ['001_first.sql']);
  await writeFile(path.join(migrations, '001_first.sql'), 'CREATE TABLE first_table(id int, changed boolean);');
  await writeFile(path.join(migrations, '002_second.sql'), 'CREATE TABLE second_table(id int);');
  await assert.rejects(applyMigrations(db, migrations), (error: any) => error?.code === 'migration_checksum_mismatch');
  const tables = await db.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
  assert.deepEqual(tables.rows.map(row => row.tablename), ['first_table', 'schema_migrations']);
  const stored = await db.query<{ checksum: string }>("SELECT checksum FROM schema_migrations WHERE name='001_first.sql'");
  assert.notEqual(stored.rows[0].checksum, (await readMigrationFiles(migrations))[0].checksum);
});

test('concurrent migration runners are serialized by advisory lock', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('lock'); t.after(() => dbFixture.close());
  const dir = (await makeTempDir('miglock')); t.after(() => dir.cleanup());
  const migrations = path.join(dir.directory, 'migrations');
  await mkdir(migrations, { recursive: true });
  await writeFile(path.join(migrations, '001_slow.sql'), `CREATE TABLE slow_table(id int);
    DO $$ BEGIN PERFORM pg_sleep(0.5); END $$;`);
  await writeFile(path.join(migrations, '002_after.sql'), `CREATE TABLE after_table(id int);`);
  const connections = Array.from({ length: 4 }, () => createDatabase(dbFixture.appUrl));
  t.after(async () => { await Promise.all(connections.map(connection => connection.close())); });
  const results = await Promise.all(connections.map(connection => applyMigrations(connection, migrations)));
  const nonEmpty = results.filter(list => list.length > 0);
  assert.equal(nonEmpty.length, 1, 'exactly one runner applies all pending migrations');
  assert.deepEqual(nonEmpty[0], ['001_slow.sql', '002_after.sql']);
  assert.equal(results.filter(list => list.length === 0).length, 3);
  const count = await connections[0].query<{ n: string }>("SELECT count(*)::text AS n FROM schema_migrations");
  assert.equal(count.rows[0].n, '2');
  const tables = await connections[0].query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
  assert.deepEqual(tables.rows.map(row => row.tablename), ['after_table', 'schema_migrations', 'slow_table']);
});

test('failed migration rolls back atomically and records nothing', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('fail'); t.after(() => dbFixture.close());
  const dir = (await makeTempDir('migfail')); t.after(() => dir.cleanup());
  const migrations = path.join(dir.directory, 'migrations');
  await mkdir(migrations, { recursive: true });
  await writeFile(path.join(migrations, '001_ok.sql'), 'CREATE TABLE ok_table(id int);');
  await writeFile(path.join(migrations, '002_bad.sql'), 'CREATE TABLE bad_table(id int); SELECT 1/0;');
  const db = createDatabase(dbFixture.appUrl);
  t.after(() => db.close());
  await assert.rejects(applyMigrations(db, migrations));
  const tables = await db.query<{ n: string }>("SELECT count(*)::text AS n FROM pg_tables WHERE schemaname='public'");
  assert.equal(tables.rows[0].n, '0');
  const files = await readdir(migrations);
  assert.equal(files.length, 2);
  const content = await readFile(path.join(migrations, '001_ok.sql'), 'utf8');
  assert.match(content, /ok_table/);
});

test('application role is non-superuser, can migrate and cannot create extensions', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('role'); t.after(() => dbFixture.close());
  const db = createDatabase(dbFixture.appUrl);
  t.after(() => db.close());
  const role = await db.query<{ rolsuper: boolean; rolcreatedb: boolean; rolcreaterole: boolean }>(
    "SELECT rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = current_user");
  assert.equal(role.rows[0].rolsuper, false);
  assert.equal(role.rows[0].rolcreatedb, false);
  assert.equal(role.rows[0].rolcreaterole, false);
  const extensions = await db.query<{ extname: string; extversion: string }>("SELECT extname, extversion FROM pg_extension WHERE extname IN ('vector','pg_trgm') ORDER BY extname");
  assert.deepEqual(extensions.rows.map(row => row.extname), ['pg_trgm', 'vector']);
  // A fresh database without pre-installed extensions: the app role may run DDL but not install extensions.
  const admin = new pg.Client({ connectionString: dbFixture.clusterAdminUrl });
  await admin.connect();
  const bareName = `${dbFixture.name}_bare`;
  try {
    const appUser = decodeURIComponent(new URL(dbFixture.appUrl).username);
    await admin.query(`CREATE DATABASE "${bareName}" OWNER "${appUser}"`);
    const bareUrl = new URL(dbFixture.appUrl); bareUrl.pathname = `/${bareName}`;
    const bare = createDatabase(bareUrl.href);
    try {
      await assert.rejects(bare.query('CREATE EXTENSION vector'), /permission denied|must be superuser/i);
      await bare.query('CREATE TABLE bare_probe(id int)');
      await bare.query('DROP TABLE bare_probe');
    } finally { await bare.close(); }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${bareName}" WITH (FORCE)`);
    await admin.end();
  }
  assert.deepEqual(await applyMigrations(db), ['001_baseline.sql', '002_accounts.sql', '003_notes.sql', '004_ai_usage.sql', '005_ai_idempotency.sql', '006_documents.sql', '007_retrieval.sql', '008_textbook.sql', '009_learning.sql', '010_import.sql']);
  await db.query('CREATE TABLE role_ddl_probe(id int)');
  await db.query('DROP TABLE role_ddl_probe');
});
