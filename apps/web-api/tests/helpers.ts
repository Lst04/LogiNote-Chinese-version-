import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import pg from 'pg';

export interface TestDatabase {
  name: string;
  appUrl: string;
  /** Admin URL scoped to this isolated database. */
  adminUrl: string;
  /** Admin URL to the cluster maintenance database (safe to keep after close). */
  clusterAdminUrl: string;
  close(): Promise<void>;
}

const DB_ENV_MESSAGE = '需要 PostgreSQL 18 测试实例：请在 apps/web-api 下运行 npm run test:pg，或设置 TEST_DATABASE_URL 与 TEST_ADMIN_DATABASE_URL。';

export function hasDatabaseEnv(): boolean {
  return Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_ADMIN_DATABASE_URL);
}

/** Returns true when DB tests can run; skips cleanly unless the wrapper requires a DB. */
export function requireDatabase(t: TestContext): boolean {
  if (hasDatabaseEnv()) return true;
  if (process.env.LOGINOTE_TEST_REQUIRE_DB === '1') throw new Error(DB_ENV_MESSAGE);
  t.skip(DB_ENV_MESSAGE);
  return false;
}

function replaceDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.href;
}

/**
 * Creates an isolated database owned by the application role, installs the
 * required extensions as the admin role, and returns both connection URLs.
 */
export async function createIsolatedDatabase(prefix = 'test'): Promise<TestDatabase> {
  if (!hasDatabaseEnv()) throw new Error(DB_ENV_MESSAGE);
  if (!/^[a-z][a-z0-9_]{0,20}$/.test(prefix)) throw new Error('Invalid database prefix');
  const appBase = process.env.TEST_DATABASE_URL!;
  const adminBase = process.env.TEST_ADMIN_DATABASE_URL!;
  const appUser = decodeURIComponent(new URL(appBase).username);
  const name = `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const admin = new pg.Client({ connectionString: adminBase });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}" OWNER "${appUser}"`);
    const ext = new pg.Client({ connectionString: replaceDatabase(adminBase, name) });
    await ext.connect();
    try {
      await ext.query('CREATE EXTENSION IF NOT EXISTS vector');
      await ext.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    } finally { await ext.end(); }
  } catch (error) {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
    await admin.end();
    throw error;
  }
  const adminUrl = replaceDatabase(adminBase, name);
  const appUrl = replaceDatabase(appBase, name);
  let closed = false;
  return {
    name, appUrl, adminUrl, clusterAdminUrl: adminBase,
    async close() {
      if (closed) return;
      closed = true;
      try {
        await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally { await admin.end(); }
    },
  };
}

export async function makeTempDir(prefix: string): Promise<{ directory: string; cleanup(): Promise<void> }> {
  const directory = await mkdtemp(path.join(os.tmpdir(), `loginote-${prefix}-`));
  return {
    directory,
    async cleanup() { await rm(directory, { recursive: true, force: true }); },
  };
}

export function repositoryRoot(): string {
  const candidates = [
    new URL('../../../', import.meta.url),
    new URL('../', import.meta.url),
  ];
  for (const candidate of candidates) {
    const value = candidate.pathname;
    if (existsSync(new URL('apps/web-api/package.json', candidate))) return value;
  }
  return new URL('../../../', import.meta.url).pathname;
}

/** Minimal valid config environment for tests. */
export function validEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    LOGINOTE_PUBLIC_URL: 'http://localhost:8080',
    LOGINOTE_SESSION_SECRET: Buffer.alloc(32, 7).toString('base64'),
    DATABASE_URL: process.env.TEST_DATABASE_URL || 'postgres://loginote:test@127.0.0.1:5432/loginote',
    LOGINOTE_API_HOST: '127.0.0.1',
    LOGINOTE_API_PORT: '0',
    ...overrides,
  };
  for (const key of Object.keys(base)) if (base[key] === undefined) delete base[key];
  return base;
}
