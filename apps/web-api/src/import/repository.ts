import type { Database, Sql } from '../db.js';

export interface ImportRunRow { id: string; workspace_id: string; user_id: string; source_fingerprint: string; mode: string; status: string; report: unknown; created_at: Date; finished_at: Date | null }

export async function findReusableRun(sql: Sql, workspaceId: string, fingerprint: string, mode: string): Promise<ImportRunRow | null> {
  const result = await sql.query<ImportRunRow>(
    `SELECT * FROM import_runs WHERE workspace_id=$1 AND source_fingerprint=$2 AND mode=$3 AND status='succeeded'
      ORDER BY finished_at DESC NULLS LAST LIMIT 1`, [workspaceId, fingerprint, mode]);
  return result.rows[0] ?? null;
}

/** Latest run for a fingerprint/mode in any status (used for resumable failures and reports). */
export async function latestRun(sql: Sql, workspaceId: string, fingerprint: string, mode: string): Promise<ImportRunRow | null> {
  const result = await sql.query<ImportRunRow>(
    'SELECT * FROM import_runs WHERE workspace_id=$1 AND source_fingerprint=$2 AND mode=$3 ORDER BY created_at DESC LIMIT 1',
    [workspaceId, fingerprint, mode]);
  return result.rows[0] ?? null;
}

export async function insertRun(sql: Sql, input: { workspaceId: string; userId: string; fingerprint: string; mode: string; status: string; report: Record<string, unknown> }): Promise<string> {
  const result = await sql.query<{ id: string }>(
    `INSERT INTO import_runs(workspace_id, user_id, source_fingerprint, mode, status, report)
     VALUES($1,$2,$3,$4,$5,$6::jsonb) RETURNING id`,
    [input.workspaceId, input.userId, input.fingerprint, input.mode, input.status, JSON.stringify(input.report)]);
  return result.rows[0].id;
}

export async function finishRun(sql: Sql, runId: string, status: 'succeeded' | 'failed' | 'cancelled', report: Record<string, unknown>): Promise<void> {
  await sql.query('UPDATE import_runs SET status=$2, report=$3::jsonb, finished_at=now() WHERE id=$1',
    [runId, status, JSON.stringify(report)]);
}

/** True when the workspace already holds user data beyond this run's own ledger. */
export async function workspaceHasData(sql: Sql, workspaceId: string): Promise<boolean> {
  const result = await sql.query<{ has_data: boolean }>(
    `SELECT (EXISTS(SELECT 1 FROM notes WHERE workspace_id=$1) OR EXISTS(SELECT 1 FROM documents WHERE workspace_id=$1)
      OR EXISTS(SELECT 1 FROM generated_artifacts WHERE workspace_id=$1)) AS has_data`, [workspaceId]);
  return Boolean(result.rows[0]?.has_data);
}

export type { Database };
