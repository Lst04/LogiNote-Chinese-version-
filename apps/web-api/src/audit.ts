import type { Sql } from './db.js';

export type AuditAction =
  | 'user.create'
  | 'user.activation_code_regenerate'
  | 'user.disable'
  | 'user.enable'
  | 'user.update';

/** Writes an admin audit record; metadata must never contain passwords, tokens or activation codes. */
export async function recordAudit(
  sql: Sql,
  entry: { actorUserId: string; action: AuditAction; targetUserId?: string | null; metadata?: Record<string, unknown> },
): Promise<void> {
  await sql.query(
    'INSERT INTO audit_logs(actor_user_id, action, target_user_id, metadata) VALUES($1, $2, $3, $4::jsonb)',
    [entry.actorUserId, entry.action, entry.targetUserId ?? null, JSON.stringify(entry.metadata ?? {})],
  );
}
