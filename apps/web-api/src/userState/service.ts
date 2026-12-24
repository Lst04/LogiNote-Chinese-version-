import type { Database } from '../db.js';
import { ApiError } from '../errors.js';
import {
  defaultUserStateValue, isUserStateKind, validateUserStateValue, stripForbiddenSettingsFields, type UserStateKind,
} from './kinds.js';

export interface UserStateRecord { kind: UserStateKind; value: Record<string, unknown>; version: number }

/**
 * Versioned user-state aggregate scoped to the caller's own (user_id, workspace_id).
 * The user/workspace identifiers always come from the authenticated session.
 */
export class UserStateService {
  constructor(private readonly db: Database) {}

  async get(userId: string, workspaceId: string, kind: string): Promise<UserStateRecord> {
    if (!isUserStateKind(kind)) throw new ApiError(404, 'not_found', '资源不存在。');
    const result = await this.db.query<{ value: Record<string, unknown>; version: number }>(
      'SELECT value, version FROM user_settings WHERE user_id=$1 AND workspace_id=$2 AND kind=$3', [userId, workspaceId, kind]);
    const row = result.rows[0];
    if (!row) return { kind, value: defaultUserStateValue(kind), version: 0 };
    const value = kind === 'settings' ? stripForbiddenSettingsFields(row.value) : row.value;
    return { kind, value, version: row.version };
  }

  /**
   * Conditional write: expectedVersion null → create only (version 1);
   * integer → must equal the stored version (version + 1); otherwise 409.
   */
  async put(userId: string, workspaceId: string, kind: string, rawValue: unknown, expectedVersion: number | null): Promise<{ version: number }> {
    if (!isUserStateKind(kind)) throw new ApiError(404, 'not_found', '资源不存在。');
    const validation = validateUserStateValue(kind, rawValue);
    if (!validation.ok) {
      throw new ApiError(422, 'validation_failed', '提交的数据未通过校验。', false, undefined, { issues: validation.issues });
    }
    // llm_preference values are already normalized to {provider, model} (no provider key/baseUrl can ever reach storage).
    const value = kind === 'llm_preference'
      ? { provider: validation.value.provider ?? null, model: validation.value.model ?? null }
      : validation.value;
    return this.db.transaction(async sql => {
      // Serialize concurrent writers of the same aggregate (including create-only races where no row exists to lock).
      await sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`loginote:user-state:${userId}:${workspaceId}:${kind}`]);
      const existing = await sql.query<{ version: number }>(
        'SELECT version FROM user_settings WHERE user_id=$1 AND workspace_id=$2 AND kind=$3 FOR UPDATE', [userId, workspaceId, kind]);
      const currentVersion = existing.rows[0]?.version ?? null;
      const conflict = (currentVersionValue: number | null): never => {
        throw new ApiError(409, 'version_conflict', '数据已被其他窗口更新，请重新加载后再保存。', false, undefined, {
          kind, currentVersion: currentVersionValue, expectedVersion,
          conflicts: [{ id: kind, expectedVersion, currentVersion: currentVersionValue }],
        });
      };
      if (currentVersion === null) {
        if (expectedVersion !== null) conflict(null);
        try {
          await sql.query(
            'INSERT INTO user_settings(user_id, workspace_id, kind, value, version, updated_at) VALUES($1,$2,$3,$4::jsonb,1,now())',
            [userId, workspaceId, kind, JSON.stringify(value)]);
        } catch (error) {
          if ((error as { code?: string }).code === '23505') {
            const latest = await this.db.query<{ version: number }>(
              'SELECT version FROM user_settings WHERE user_id=$1 AND workspace_id=$2 AND kind=$3', [userId, workspaceId, kind]);
            conflict(latest.rows[0]?.version ?? 1);
          }
          throw error;
        }
        return { version: 1 };
      }
      if (expectedVersion === null || expectedVersion !== currentVersion) conflict(currentVersion);
      const nextVersion = currentVersion + 1;
      await sql.query(
        'UPDATE user_settings SET value=$4::jsonb, version=$5, updated_at=now() WHERE user_id=$1 AND workspace_id=$2 AND kind=$3',
        [userId, workspaceId, kind, JSON.stringify(value), nextVersion]);
      return { version: nextVersion };
    });
  }
}
