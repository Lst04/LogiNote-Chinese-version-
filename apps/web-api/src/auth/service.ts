import { createHash } from 'node:crypto';
import type { Database, Sql } from '../db.js';
import type { ApiConfig } from '../config.js';
import { ApiError } from '../errors.js';
import { RateLimiter, redactIdempotencyActivationCodes, systemClock, type Clock } from '../platform/operations.js';
import {
  dummyPasswordCheck, hashPassword, opaqueToken, passwordWithinBounds, sessionTokenHash, tokenHash, verifyPassword,
} from './security.js';
import {
  findSessionLookup, findUserByEmail, findUserById, insertSession, revokeAllSessionsForUser,
  revokeSessionByTokenHash, userSummary, type UserRow, type UserSummary,
} from './repository.js';
import { sessionDto, type SessionDto, type SessionView } from './session.js';

// Rate limits (per window). Tests can trigger these with repeated failed requests.
export const LOGIN_MAX_ATTEMPTS_PER_ACCOUNT = 10;
export const LOGIN_MAX_ATTEMPTS_PER_IP = 30;
export const AUTH_WINDOW_MS = 15 * 60_000;
export const ACTIVATE_MAX_ATTEMPTS_PER_IP = 15;

export interface AuthDeps {
  db: Database;
  config: ApiConfig;
  clock?: Clock;
  rateLimiter?: RateLimiter;
}

export interface AuthResult { session: SessionDto; token: string; expiresAt: string; user: UserSummary }

export class AuthService {
  readonly rateLimiter: RateLimiter;
  private readonly clock: Clock;

  constructor(private readonly deps: AuthDeps) {
    this.clock = deps.clock ?? systemClock;
    this.rateLimiter = deps.rateLimiter ?? new RateLimiter(deps.db, this.clock);
  }

  private sessionExpiry(now: Date): Date {
    return new Date(now.getTime() + this.deps.config.sessionTtlDays * 86_400_000);
  }

  private async issueSession(sql: Sql, user: UserRow, now: Date): Promise<{ view: SessionView; token: string }> {
    const workspace = await sql.query<{ id: string; name: string }>('SELECT id, name FROM workspaces WHERE owner_user_id=$1', [user.id]);
    const workspaceRow = workspace.rows[0];
    if (!workspaceRow) throw new ApiError(500, 'internal_error', '账号工作区缺失，请联系管理员。');
    const token = opaqueToken();
    const csrfToken = opaqueToken();
    const expiresAt = this.sessionExpiry(now);
    const session = await insertSession(sql, { userId: user.id, tokenHash: sessionTokenHash(this.deps.config.sessionSecret, token), csrfToken, expiresAt });
    return {
      token,
      view: {
        sessionId: session.id, userId: user.id, workspaceId: workspaceRow.id, workspaceName: workspaceRow.name,
        email: user.email, displayName: user.display_name, role: user.role, csrfToken, expiresAt: expiresAt.toISOString(),
      },
    };
  }

  async lookup(token: string | undefined): Promise<SessionView | null> {
    if (!token || token.length > 512) return null;
    const row = await findSessionLookup(this.deps.db, sessionTokenHash(this.deps.config.sessionSecret, token), this.clock());
    if (!row) return null;
    return {
      sessionId: row.session_id, userId: row.user_id, workspaceId: row.workspace_id, workspaceName: row.workspace_name,
      email: row.email, displayName: row.display_name, role: row.role, csrfToken: row.csrf_token,
      expiresAt: new Date(row.expires_at).toISOString(),
    };
  }

  async signIn(input: { email: string; password: string }, clientIp: string): Promise<AuthResult> {
    const now = this.clock();
    const emailNormalized = input.email.trim().toLowerCase();
    const ipBucket = `sign-in:ip:${clientIp}`;
    // Hash the email so 320-char addresses stay within the 240-char bucket limit (and never store emails in rate_limits).
    const accountKey = createHash('sha256').update(emailNormalized, 'utf8').digest('hex');
    const accountBucket = `sign-in:account:${accountKey}`;
    await this.rateLimiter.consume(ipBucket, LOGIN_MAX_ATTEMPTS_PER_IP, AUTH_WINDOW_MS);
    await this.rateLimiter.consume(accountBucket, LOGIN_MAX_ATTEMPTS_PER_ACCOUNT, AUTH_WINDOW_MS);
    const user = await findUserByEmail(this.deps.db, emailNormalized);
    let passwordOk: boolean;
    if (!user || !user.password_hash) { await dummyPasswordCheck(input.password); passwordOk = false; }
    else passwordOk = await verifyPassword(input.password, user.password_hash) && passwordWithinBounds(input.password);
    if (!user || !passwordOk) throw new ApiError(401, 'authentication_failed', '邮箱或密码不正确。');
    if (user.status === 'disabled') throw new ApiError(403, 'account_disabled', '账号已停用，请联系管理员。');
    if (user.status !== 'active') throw new ApiError(401, 'authentication_failed', '邮箱或密码不正确。');
    const result = await this.deps.db.transaction(async sql => {
      const current = await findUserById(sql, user.id);
      if (!current || current.status === 'disabled') throw new ApiError(403, 'account_disabled', '账号已停用，请联系管理员。');
      if (current.status !== 'active') throw new ApiError(401, 'authentication_failed', '邮箱或密码不正确。');
      await sql.query('UPDATE users SET updated_at=$2 WHERE id=$1', [current.id, now]);
      const issued = await this.issueSession(sql, current, now);
      return { issued, user: current };
    });
    // Successful sign-in resets the per-account failure window.
    await this.deps.db.query('DELETE FROM rate_limits WHERE bucket=$1', [accountBucket]);
    return {
      session: sessionDto(result.issued.view), token: result.issued.token, expiresAt: result.issued.view.expiresAt,
      user: userSummary(result.user),
    };
  }

  async activate(input: { code: string; password: string }, clientIp: string): Promise<AuthResult> {
    const now = this.clock();
    await this.rateLimiter.consume(`activate:ip:${clientIp}`, ACTIVATE_MAX_ATTEMPTS_PER_IP, AUTH_WINDOW_MS);
    const codeHash = tokenHash(input.code.trim());
    return this.deps.db.transaction(async sql => {
      // Lock the code row so parallel activations of the same code serialize.
      const codeResult = await sql.query<{ id: string; user_id: string; expires_at: Date; used_at: Date | null; revoked_at: Date | null }>(
        'SELECT id, user_id, expires_at, used_at, revoked_at FROM activation_codes WHERE code_hash=$1 FOR UPDATE', [codeHash]);
      const code = codeResult.rows[0];
      if (!code || code.used_at || code.revoked_at || new Date(code.expires_at).getTime() <= now.getTime()) {
        throw new ApiError(400, 'activation_invalid', '激活码无效、已过期或已使用。');
      }
      const user = await findUserById(sql, code.user_id, true);
      if (!user || user.status === 'disabled' || user.status === 'active') {
        throw new ApiError(400, 'activation_invalid', '激活码无效、已过期或已使用。');
      }
      const passwordHash = await hashPassword(input.password);
      const otherCodes = await sql.query<{ code_hash: string }>(
        'SELECT code_hash FROM activation_codes WHERE user_id=$1 AND revoked_at IS NULL AND used_at IS NULL AND id<>$2', [user.id, code.id]);
      await sql.query("UPDATE activation_codes SET used_at=$2 WHERE id=$1", [code.id, now]);
      await sql.query("UPDATE activation_codes SET revoked_at=$2 WHERE user_id=$1 AND revoked_at IS NULL AND used_at IS NULL", [user.id, now]);
      // Consumed/revoked codes must never be replayed from stored idempotency results.
      await redactIdempotencyActivationCodes(sql, [codeHash, ...otherCodes.rows.map(row => row.code_hash)]);
      const updated = await sql.query<UserRow>(`UPDATE users SET password_hash=$2, status='active', activated_at=$3, disabled_at=NULL, updated_at=$3
        WHERE id=$1 RETURNING *`, [user.id, passwordHash, now]);
      await revokeAllSessionsForUser(sql, user.id, now);
      const issued = await this.issueSession(sql, updated.rows[0], now);
      return { session: sessionDto(issued.view), token: issued.token, expiresAt: issued.view.expiresAt, user: userSummary(updated.rows[0]) };
    });
  }

  async signOut(token: string | undefined): Promise<void> {
    if (!token) return;
    await revokeSessionByTokenHash(this.deps.db, sessionTokenHash(this.deps.config.sessionSecret, token), this.clock());
  }
}

