import type { Database } from '../db.js';
import { ConfigError } from '../errors.js';
import { hashPassword, isValidEmail, normalizeEmail, passwordIssue } from './security.js';
import { insertUser, insertWorkspace } from './repository.js';

export type BootstrapOutcome =
  | { status: 'created'; email: string }
  | { status: 'skipped'; reason: 'no_vars' | 'users_exist' }
  | { status: 'invalid' };

/**
 * Creates the initial admin and private workspace from LOGINOTE_BOOTSTRAP_ADMIN_EMAIL /
 * LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD when the users table is empty.
 * - Both unset → no-op.
 * - Users already exist → ignore vars (even partial/invalid) and warn.
 * - Empty users table: only one set or invalid email/password → safe ConfigError.
 * Called by the migrate entry after applying migrations.
 */
export async function bootstrapAdmin(db: Database, env: NodeJS.ProcessEnv = process.env): Promise<BootstrapOutcome> {
  const rawEmail = env.LOGINOTE_BOOTSTRAP_ADMIN_EMAIL?.trim() ?? '';
  const rawPassword = env.LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD ?? '';
  if (!rawEmail && !rawPassword) return { status: 'skipped', reason: 'no_vars' };
  // Existing users win over bootstrap vars: ignore them (even partial/invalid) with a safe warning.
  const counted = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM users');
  if (counted.rows[0]?.n !== '0') return { status: 'skipped', reason: 'users_exist' };
  if (!rawEmail || !rawPassword) {
    throw new ConfigError('LOGINOTE_BOOTSTRAP_ADMIN_EMAIL 与 LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD 必须成对配置。');
  }
  if (!isValidEmail(rawEmail)) throw new ConfigError('LOGINOTE_BOOTSTRAP_ADMIN_EMAIL 不是合法的邮箱地址。');
  const issue = passwordIssue(rawPassword);
  if (issue) throw new ConfigError(`LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD 无效：${issue}`);
  const email = rawEmail.trim();
  const emailNormalized = normalizeEmail(email);
  const passwordHash = await hashPassword(rawPassword);
  return db.transaction(async sql => {
    await sql.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['loginote:web-bootstrap-admin']);
    const existing = await sql.query<{ n: string }>('SELECT count(*)::text AS n FROM users');
    if (existing.rows[0]?.n !== '0') return { status: 'skipped', reason: 'users_exist' };
    const user = await insertUser(sql, {
      email, emailNormalized, displayName: '管理员', role: 'admin', status: 'active',
      passwordHash, activatedAt: new Date(),
    });
    await insertWorkspace(sql, user.id, '知识库');
    return { status: 'created', email };
  });
}
