import { randomUUID } from 'node:crypto';
import type { Sql } from '../db.js';

export type UserRole = 'admin' | 'member';
export type UserStatus = 'pending' | 'active' | 'disabled';

export interface UserRow {
  id: string;
  email: string;
  email_normalized: string;
  display_name: string;
  role: UserRole;
  status: UserStatus;
  password_hash: string | null;
  created_at: Date;
  updated_at: Date;
  activated_at: Date | null;
  disabled_at: Date | null;
}

export interface WorkspaceRow { id: string; owner_user_id: string; name: string; created_at: Date; updated_at: Date }
export interface SessionRow {
  id: string; user_id: string; token_hash: string; csrf_token: string;
  created_at: Date; expires_at: Date; revoked_at: Date | null; last_seen_at: Date | null;
}
export interface ActivationCodeRow {
  id: string; user_id: string; code_hash: string; expires_at: Date;
  used_at: Date | null; revoked_at: Date | null; created_at: Date;
}
export interface SessionLookupRow {
  session_id: string; user_id: string; csrf_token: string; expires_at: Date;
  email: string; display_name: string; role: UserRole; status: UserStatus;
  workspace_id: string; workspace_name: string;
}

export interface UserSummary {
  id: string; email: string; displayName: string; role: UserRole; status: UserStatus; createdAt: string;
}

export const userSummary = (row: Pick<UserRow, 'id' | 'email' | 'display_name' | 'role' | 'status' | 'created_at'>): UserSummary => ({
  id: row.id, email: row.email, displayName: row.display_name, role: row.role, status: row.status,
  createdAt: new Date(row.created_at).toISOString(),
});

export async function findUserByEmail(sql: Sql, emailNormalized: string): Promise<UserRow | null> {
  const result = await sql.query<UserRow>('SELECT * FROM users WHERE email_normalized=$1', [emailNormalized]);
  return result.rows[0] ?? null;
}

export async function findUserById(sql: Sql, id: string, forUpdate = false): Promise<UserRow | null> {
  const result = await sql.query<UserRow>(`SELECT * FROM users WHERE id=$1${forUpdate ? ' FOR UPDATE' : ''}`, [id]);
  return result.rows[0] ?? null;
}

export async function listUsers(sql: Sql): Promise<UserRow[]> {
  const result = await sql.query<UserRow>('SELECT * FROM users ORDER BY created_at, email');
  return result.rows;
}

export async function insertUser(sql: Sql, input: {
  email: string; emailNormalized: string; displayName: string; role: UserRole; status: UserStatus;
  passwordHash?: string | null; activatedAt?: Date | null;
}): Promise<UserRow> {
  const now = new Date();
  const result = await sql.query<UserRow>(`INSERT INTO users(id, email, email_normalized, display_name, role, status, password_hash, created_at, updated_at, activated_at, disabled_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,NULL) RETURNING *`,
  [randomUUID(), input.email, input.emailNormalized, input.displayName, input.role, input.status, input.passwordHash ?? null, now, input.activatedAt ?? null]);
  return result.rows[0];
}

export async function insertWorkspace(sql: Sql, ownerUserId: string, name = '知识库'): Promise<WorkspaceRow> {
  const now = new Date();
  const result = await sql.query<WorkspaceRow>(
    'INSERT INTO workspaces(id, owner_user_id, name, created_at, updated_at) VALUES($1,$2,$3,$4,$4) RETURNING *',
    [randomUUID(), ownerUserId, name, now]);
  return result.rows[0];
}

export async function insertActivationCode(sql: Sql, userId: string, codeHash: string, expiresAt: Date): Promise<ActivationCodeRow> {
  const result = await sql.query<ActivationCodeRow>(
    'INSERT INTO activation_codes(id, user_id, code_hash, expires_at, created_at) VALUES($1,$2,$3,$4,now()) RETURNING *',
    [randomUUID(), userId, codeHash, expiresAt]);
  return result.rows[0];
}

export async function revokeUnusedActivationCodesForUser(sql: Sql, userId: string, at: Date): Promise<void> {
  await sql.query('UPDATE activation_codes SET revoked_at=$2 WHERE user_id=$1 AND revoked_at IS NULL AND used_at IS NULL', [userId, at]);
}

export async function revokeAllSessionsForUser(sql: Sql, userId: string, at: Date): Promise<void> {
  await sql.query('UPDATE sessions SET revoked_at=$2 WHERE user_id=$1 AND revoked_at IS NULL', [userId, at]);
}

export async function revokeSessionByTokenHash(sql: Sql, tokenHash: string, at: Date): Promise<void> {
  await sql.query('UPDATE sessions SET revoked_at=$2 WHERE token_hash=$1 AND revoked_at IS NULL', [tokenHash, at]);
}

export async function insertSession(sql: Sql, input: { userId: string; tokenHash: string; csrfToken: string; expiresAt: Date }): Promise<SessionRow> {
  const result = await sql.query<SessionRow>(
    'INSERT INTO sessions(id, user_id, token_hash, csrf_token, created_at, expires_at, last_seen_at) VALUES($1,$2,$3,$4,now(),$5,now()) RETURNING *',
    [randomUUID(), input.userId, input.tokenHash, input.csrfToken, input.expiresAt]);
  return result.rows[0];
}

export async function findSessionLookup(sql: Sql, tokenHash: string, now: Date): Promise<SessionLookupRow | null> {
  const result = await sql.query<SessionLookupRow>(`SELECT s.id AS session_id, s.user_id, s.csrf_token, s.expires_at,
      u.email, u.display_name, u.role, u.status, w.id AS workspace_id, w.name AS workspace_name
    FROM sessions s JOIN users u ON u.id = s.user_id JOIN workspaces w ON w.owner_user_id = u.id
    WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > $2 AND u.status='active'`, [tokenHash, now]);
  return result.rows[0] ?? null;
}

/** Serializes last-admin protection checks by locking all active admin rows. */
export async function lockActiveAdmins(sql: Sql): Promise<string[]> {
  const result = await sql.query<{ id: string }>("SELECT id FROM users WHERE role='admin' AND status='active' ORDER BY id FOR UPDATE");
  return result.rows.map(row => row.id);
}
