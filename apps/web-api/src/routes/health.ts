import type { FastifyInstance } from 'fastify';
import type { Database } from '../db.js';
import type { LocalBlobStore } from '../storage/blobStore.js';
import { ApiError } from '../errors.js';
import { appliedMigrationVersion, latestMigrationVersion } from '../migrations.js';

export interface HealthDeps {
  db: Database;
  storage: LocalBlobStore;
  /** Directory containing migration files; defaults to the packaged migrations dir. */
  migrationsDirectory?: string;
  /** Short cache window for /readyz so probes do not hammer the DB. */
  readyCacheMs?: number;
  now?: () => number;
}

export type ReadyCheckResult =
  | { ok: true; status: 'ready'; migrationVersion: string; storage: 'writable' }
  | { ok: false; failed: Array<'database' | 'migrations' | 'storage'> };

export function createReadyChecker(deps: HealthDeps) {
  const cacheMs = deps.readyCacheMs ?? 1000;
  const now = deps.now ?? (() => Date.now());
  let cached: { at: number; value: ReadyCheckResult } | undefined;
  let inflight: Promise<ReadyCheckResult> | undefined;

  async function probe(): Promise<ReadyCheckResult> {
    const failed: Array<'database' | 'migrations' | 'storage'> = [];
    let databaseOk = true;
    try {
      const result = await deps.db.query<{ ok: number }>('SELECT 1 AS ok');
      if (result.rows[0]?.ok !== 1) databaseOk = false;
    } catch {
      databaseOk = false;
    }
    if (!databaseOk) failed.push('database');
    let migrationVersion: string | null = null;
    try {
      if (databaseOk) migrationVersion = await appliedMigrationVersion(deps.db);
      const expected = await latestMigrationVersion(deps.migrationsDirectory);
      if (migrationVersion === null || migrationVersion !== expected) failed.push('migrations');
    } catch {
      failed.push('migrations');
    }
    try {
      if (!(await deps.storage.writable())) failed.push('storage');
    } catch {
      failed.push('storage');
    }
    if (failed.length || migrationVersion === null) {
      return { ok: false, failed: failed.length ? [...new Set(failed)] : ['migrations'] };
    }
    return { ok: true, status: 'ready', migrationVersion, storage: 'writable' };
  }

  return {
    async check(): Promise<ReadyCheckResult> {
      const timestamp = now();
      if (cached && timestamp - cached.at < cacheMs) return cached.value;
      if (!inflight) {
        inflight = probe().then(value => {
          cached = { at: now(), value };
          return value;
        }).finally(() => { inflight = undefined; });
      }
      return inflight;
    },
    invalidate(): void { cached = undefined; },
  };
}

export function registerHealthRoutes(app: FastifyInstance, deps: HealthDeps): void {
  const ready = createReadyChecker(deps);
  app.get('/healthz', async (request, reply) => {
    return reply.code(200).send({ ok: true, value: { status: 'alive' }, requestId: request.id });
  });
  app.get('/readyz', async (request, reply) => {
    const result = await ready.check();
    if (result.ok) {
      return reply.code(200).send({
        ok: true,
        value: { status: 'ready', migrationVersion: result.migrationVersion, storage: 'writable' },
        requestId: request.id,
      });
    }
    throw new ApiError(503, 'service_unavailable', '服务尚未就绪，请稍后重试。', true, 5, { failed: result.failed });
  });
}
