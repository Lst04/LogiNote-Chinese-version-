import type { Database, Sql } from '../db.js';
import type { ApiConfig } from '../config.js';
import { ApiError, requireValue } from '../errors.js';
import { recordAudit } from '../audit.js';
import { redactIdempotencyActivationCodes, systemClock, type Clock } from '../platform/operations.js';
import {
  isValidEmail, newActivationCode, normalizeEmail, tokenHash,
} from '../auth/security.js';
import {
  findUserById, insertActivationCode, insertUser, insertWorkspace, listUsers, lockActiveAdmins,
  revokeAllSessionsForUser, revokeUnusedActivationCodesForUser, userSummary,
  type UserRole, type UserRow, type UserSummary,
} from '../auth/repository.js';

export const MAX_DISPLAY_NAME = 100;

export interface CreatedUserResult {
  user: UserSummary;
  activationCode: string;
  expiresAt: string;
}

export interface IssuedCodeResult { activationCode: string; expiresAt: string }

function assertDisplayName(value: string): string {
  const trimmed = value.trim();
  requireValue(trimmed.length >= 1 && trimmed.length <= MAX_DISPLAY_NAME, 400, 'invalid_request', '显示名长度需为 1–100 个字符。');
  return trimmed;
}

function assertRole(value: string): UserRole {
  requireValue(value === 'admin' || value === 'member', 400, 'invalid_request', '角色无效。');
  return value;
}

/** Admin account management; administrators manage accounts only and never read other users' content. */
export class AdminService {
  private readonly clock: Clock;

  constructor(private readonly db: Database, private readonly config: Pick<ApiConfig, 'activationTtlHours'>, clock: Clock = systemClock) {
    this.clock = clock;
  }

  private codeExpiry(now: Date): Date {
    return new Date(now.getTime() + this.config.activationTtlHours * 3_600_000);
  }

  private async issueCode(sql: Sql, userId: string, now: Date): Promise<{ code: string; expiresAt: Date }> {
    const code = newActivationCode();
    const expiresAt = this.codeExpiry(now);
    await insertActivationCode(sql, userId, tokenHash(code), expiresAt);
    return { code, expiresAt };
  }

  private async lockAndCheckLastAdmin(sql: Sql, target: UserRow, action: 'demote' | 'disable' | 'reset'): Promise<void> {
    if (target.role !== 'admin' || target.status !== 'active') return;
    const admins = await lockActiveAdmins(sql);
    if (admins.length <= 1) {
      throw new ApiError(400, 'last_admin_protected', '不能停用、降级或重置最后一个启用的管理员账号。');
    }
  }

  /** Revokes all unused activation codes of a user and scrubs their plaintext from idempotency results. */
  private async revokeAndRedactCodes(tx: Sql, userId: string, now: Date): Promise<void> {
    const unused = await tx.query<{ code_hash: string }>('SELECT code_hash FROM activation_codes WHERE user_id=$1 AND revoked_at IS NULL AND used_at IS NULL', [userId]);
    await revokeUnusedActivationCodesForUser(tx, userId, now);
    await redactIdempotencyActivationCodes(tx, unused.rows.map(row => row.code_hash));
  }

  /**
   * Idempotency replay guard for responses that carry a one-time activation code:
   * while the code is still valid replay returns the original response; once it
   * was used, revoked or expired, the plaintext code is redacted (never replayed).
   */
  async validateReplay(stored: unknown, sql: Sql): Promise<unknown> {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return stored;
    const record = stored as Record<string, unknown>;
    if (typeof record.activationCode !== 'string' || record.activationCodeUnavailable === true) return record;
    const hash = tokenHash(record.activationCode);
    const row = await sql.query<{ valid: boolean }>(
      'SELECT (used_at IS NULL AND revoked_at IS NULL AND expires_at > $2) AS valid FROM activation_codes WHERE code_hash=$1', [hash, this.clock()]);
    if (row.rows[0]?.valid) return record;
    return { ...record, activationCode: null, activationCodeUnavailable: true };
  }

  async list(): Promise<UserSummary[]> {
    return (await listUsers(this.db)).map(userSummary);
  }

  async createUser(actorUserId: string, input: { email: string; displayName: string; role?: string }, sql?: Sql): Promise<CreatedUserResult> {
    const email = input.email.trim();
    requireValue(isValidEmail(email), 400, 'invalid_request', '邮箱格式不正确。');
    const displayName = assertDisplayName(input.displayName);
    const role = assertRole(input.role ?? 'member');
    const emailNormalized = normalizeEmail(email);
    const work = async (tx: Sql): Promise<CreatedUserResult> => {
      const existing = await tx.query<{ id: string }>('SELECT id FROM users WHERE email_normalized=$1', [emailNormalized]);
      if (existing.rows[0]) throw new ApiError(409, 'email_exists', '该邮箱已存在。');
      const now = this.clock();
      let user: UserRow;
      try {
        user = await insertUser(tx, { email, emailNormalized, displayName, role, status: 'pending' });
      } catch (error) {
        // Concurrent create with the same email (case-insensitive) loses the unique-index race.
        if ((error as { code?: string }).code === '23505') throw new ApiError(409, 'email_exists', '该邮箱已存在。');
        throw error;
      }
      await insertWorkspace(tx, user.id, '知识库');
      const { code, expiresAt } = await this.issueCode(tx, user.id, now);
      await recordAudit(tx, { actorUserId, action: 'user.create', targetUserId: user.id, metadata: { role } });
      return { user: userSummary(user), activationCode: code, expiresAt: expiresAt.toISOString() };
    };
    return sql ? work(sql) : this.db.transaction(work);
  }

  async regenerateActivationCode(actorUserId: string, targetId: string, sql?: Sql): Promise<IssuedCodeResult> {
    const work = async (tx: Sql): Promise<IssuedCodeResult> => {
      const target = await findUserById(tx, targetId, true);
      if (!target) throw new ApiError(404, 'not_found', '账号不存在。');
      // Regenerating resets the password and un-pends the account; disabled accounts must be enabled first.
      if (target.status === 'disabled') {
        throw new ApiError(409, 'invalid_account_state', '账号已停用，请先启用后再重新生成激活码。');
      }
      await this.lockAndCheckLastAdmin(tx, target, 'reset');
      const now = this.clock();
      await this.revokeAndRedactCodes(tx, target.id, now);
      await revokeAllSessionsForUser(tx, target.id, now);
      // Password reset: the account returns to pending until the new code is activated.
      await tx.query("UPDATE users SET status='pending', disabled_at=NULL, updated_at=$2 WHERE id=$1", [target.id, now]);
      const { code, expiresAt } = await this.issueCode(tx, target.id, now);
      await recordAudit(tx, { actorUserId, action: 'user.activation_code_regenerate', targetUserId: target.id, metadata: {} });
      return { activationCode: code, expiresAt: expiresAt.toISOString() };
    };
    return sql ? work(sql) : this.db.transaction(work);
  }

  async disable(actorUserId: string, targetId: string, sql?: Sql): Promise<UserSummary> {
    const work = async (tx: Sql): Promise<UserSummary> => {
      const target = await findUserById(tx, targetId, true);
      if (!target) throw new ApiError(404, 'not_found', '账号不存在。');
      if (target.status === 'disabled') return userSummary(target);
      await this.lockAndCheckLastAdmin(tx, target, 'disable');
      const now = this.clock();
      const updated = await tx.query<UserRow>(
        "UPDATE users SET status='disabled', disabled_at=$2, updated_at=$2 WHERE id=$1 RETURNING *", [target.id, now]);
      await revokeAllSessionsForUser(tx, target.id, now);
      await this.revokeAndRedactCodes(tx, target.id, now);
      await recordAudit(tx, { actorUserId, action: 'user.disable', targetUserId: target.id, metadata: {} });
      return userSummary(updated.rows[0]);
    };
    return sql ? work(sql) : this.db.transaction(work);
  }

  async enable(actorUserId: string, targetId: string, sql?: Sql): Promise<UserSummary> {
    const work = async (tx: Sql): Promise<UserSummary> => {
      const target = await findUserById(tx, targetId, true);
      if (!target) throw new ApiError(404, 'not_found', '账号不存在。');
      if (target.status !== 'disabled') return userSummary(target);
      const now = this.clock();
      const nextStatus = target.password_hash ? 'active' : 'pending';
      const updated = await tx.query<UserRow>(
        "UPDATE users SET status=$2, disabled_at=NULL, updated_at=$3 WHERE id=$1 RETURNING *", [target.id, nextStatus, now]);
      await recordAudit(tx, { actorUserId, action: 'user.enable', targetUserId: target.id, metadata: { status: nextStatus } });
      return userSummary(updated.rows[0]);
    };
    return sql ? work(sql) : this.db.transaction(work);
  }

  async update(actorUserId: string, targetId: string, input: { displayName?: string; role?: string }, sql?: Sql): Promise<UserSummary> {
    requireValue(input.displayName !== undefined || input.role !== undefined, 400, 'invalid_request', '请提供 displayName 或 role。');
    const displayName = input.displayName !== undefined ? assertDisplayName(input.displayName) : undefined;
    const role = input.role !== undefined ? assertRole(input.role) : undefined;
    const work = async (tx: Sql): Promise<UserSummary> => {
      const target = await findUserById(tx, targetId, true);
      if (!target) throw new ApiError(404, 'not_found', '账号不存在。');
      if (role === 'member' && target.role === 'admin' && target.status === 'active') {
        await this.lockAndCheckLastAdmin(tx, target, 'demote');
      }
      const now = this.clock();
      const updated = await tx.query<UserRow>(
        'UPDATE users SET display_name=$2, role=$3, updated_at=$4 WHERE id=$1 RETURNING *',
        [target.id, displayName ?? target.display_name, role ?? target.role, now]);
      await recordAudit(tx, {
        actorUserId, action: 'user.update', targetUserId: target.id,
        metadata: { ...(displayName !== undefined ? { displayNameChanged: true } : {}), ...(role !== undefined ? { role } : {}) },
      });
      return userSummary(updated.rows[0]);
    };
    return sql ? work(sql) : this.db.transaction(work);
  }
}
