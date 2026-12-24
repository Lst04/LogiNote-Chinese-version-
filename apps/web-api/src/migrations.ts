import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Database } from './db.js';
import { ApiError } from './errors.js';

export const migrationsDirectory = fileURLToPath(new URL('../migrations/', import.meta.url));
export const MIGRATION_FILE_PATTERN = /^(\d+)_([a-z0-9_]+)\.sql$/;
const ADVISORY_LOCK_KEY = "loginote:web-schema-migrations";

export interface MigrationFile { name: string; checksum: string; sql: string }

export async function readMigrationFiles(directory = migrationsDirectory): Promise<MigrationFile[]> {
  const names = (await readdir(directory)).filter(file => MIGRATION_FILE_PATTERN.test(file)).sort();
  const result: MigrationFile[] = [];
  for (const name of names) {
    const sql = await readFile(path.join(directory, name), 'utf8');
    result.push({ name, checksum: createHash('sha256').update(sql, 'utf8').digest('hex'), sql });
  }
  return result;
}

/** Latest available migration name (used by /readyz as expected migration version). */
export async function latestMigrationVersion(directory = migrationsDirectory): Promise<string> {
  const files = await readMigrationFiles(directory);
  return files.length ? files[files.length - 1].name : 'none';
}

/**
 * Applies pending SQL migrations inside one transaction guarded by a
 * transaction-scoped advisory lock. Already applied migrations are verified by
 * checksum; a mismatch rejects the entire run without applying anything else.
 */
export async function applyMigrations(db: Database, directory = migrationsDirectory): Promise<string[]> {
  const files = await readMigrationFiles(directory);
  return db.transaction(async sql => {
    await sql.query('SELECT pg_advisory_xact_lock(hashtext($1))', [ADVISORY_LOCK_KEY]);
    await sql.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const existing = await sql.query<{ name: string; checksum: string }>('SELECT name, checksum FROM schema_migrations ORDER BY name');
    const appliedByFile = new Map(existing.rows.map(row => [row.name, row.checksum]));
    for (const file of files) {
      const stored = appliedByFile.get(file.name);
      if (stored !== undefined) {
        if (stored !== file.checksum) throw new ApiError(500, 'migration_checksum_mismatch', '迁移文件已应用但内容发生变化，拒绝继续。');
        continue;
      }
      await sql.query(file.sql);
      await sql.query('INSERT INTO schema_migrations(name, checksum) VALUES($1, $2)', [file.name, file.checksum]);
    }
    return files.filter(file => !appliedByFile.has(file.name)).map(file => file.name);
  });
}

/** Returns the latest applied migration name, or null when none applied. */
export async function appliedMigrationVersion(db: Database): Promise<string | null> {
  const table = await db.query<{ exists: boolean }>("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists");
  if (!table.rows[0]?.exists) return null;
  const result = await db.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1');
  return result.rows[0]?.name ?? null;
}

/** Returns applied migration names with checksums for backup manifests. */
export async function appliedMigrations(db: Database): Promise<Array<{ name: string; checksum: string; appliedAt: string }>> {
  const table = await db.query<{ exists: boolean }>("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists");
  if (!table.rows[0]?.exists) return [];
  const result = await db.query<{ name: string; checksum: string; applied_at: Date }>('SELECT name, checksum, applied_at FROM schema_migrations ORDER BY name');
  return result.rows.map(row => ({ name: row.name, checksum: row.checksum, appliedAt: new Date(row.applied_at).toISOString() }));
}
