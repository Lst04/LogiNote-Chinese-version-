import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { AdminUserSummary, AuthAdapter, IssuedActivationCode, CreatedUserResult, UserRole } from '../../host/types';
import { describeAuthError } from './webApi';

interface OneTimeCode {
  email: string;
  activationCode: string;
  expiresAt: string;
}

/** Admin account management panel. Activation codes are shown once in memory and never persisted. */
export function AdminUsersPanel({ admin }: { admin: NonNullable<AuthAdapter['admin']> }) {
  const [users, setUsers] = useState<AdminUserSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [oneTimeCode, setOneTimeCode] = useState<OneTimeCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [role, setRole] = useState<UserRole>('member');
  const [editing, setEditing] = useState<{ id: string; displayName: string; role: UserRole } | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try { setUsers(await admin.listUsers()); }
    catch (cause) { setError(describeAuthError(cause).message); }
    finally { setLoading(false); }
  }, [admin]);

  useEffect(() => { void load(); }, [load]);

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try { await work(); }
    catch (cause) { setError(describeAuthError(cause).message); }
    finally { setBusy(false); }
  };

  const create = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      if (!email.trim() || !displayName.trim()) { setError('请填写邮箱和显示名。'); return; }
      const result: CreatedUserResult = await admin.createUser({ email: email.trim(), displayName: displayName.trim(), role });
      setOneTimeCode({ email: result.user.email, activationCode: result.activationCode, expiresAt: result.expiresAt });
      setEmail(''); setDisplayName(''); setRole('member');
      setUsers(await admin.listUsers());
      setNotice(`已创建账号 ${result.user.email}（待激活）。`);
    });
  };

  const regenerate = (user: AdminUserSummary) => {
    void run(async () => {
      const issued: IssuedActivationCode = await admin.regenerateActivationCode(user.id);
      setOneTimeCode({ email: user.email, activationCode: issued.activationCode, expiresAt: issued.expiresAt });
      setUsers(await admin.listUsers());
      setNotice(`已为 ${user.email} 生成新的激活码；旧激活码与现有会话已失效。`);
    });
  };

  const toggleDisabled = (user: AdminUserSummary) => {
    void run(async () => {
      const updated = user.status === 'disabled' ? await admin.enableUser(user.id) : await admin.disableUser(user.id);
      setUsers(await admin.listUsers());
      setNotice(`${updated.email} 已${updated.status === 'disabled' ? '停用' : updated.status === 'active' ? '启用' : '恢复为待激活'}。`);
    });
  };

  const saveEdit = () => {
    if (!editing) return;
    const target = editing;
    void run(async () => {
      await admin.updateUser(target.id, { displayName: target.displayName.trim(), role: target.role });
      setEditing(null);
      setUsers(await admin.listUsers());
      setNotice('账号信息已更新。');
    });
  };

  return (
    <section className="web-panel" aria-labelledby="web-admin-users-title">
      <header className="web-panel__header">
        <h2 id="web-admin-users-title">账号管理</h2>
        <p>管理员只管理账号与激活码，不能读取其他成员的学习内容。每个账号拥有独立的私有知识库。</p>
      </header>

      {oneTimeCode && (
        <div className="web-onetime-code" role="status" aria-live="polite">
          <p><strong>请立即复制激活码并交给 {oneTimeCode.email}：仅显示一次，刷新或关闭后无法再次查看。</strong></p>
          <code className="web-onetime-code__value" data-testid="activation-code">{oneTimeCode.activationCode}</code>
          <p className="web-onetime-code__meta">有效期至 {new Date(oneTimeCode.expiresAt).toLocaleString()}；过期后需重新生成。</p>
          <div className="web-row">
            <button type="button" className="web-btn" onClick={() => { void navigator.clipboard?.writeText(oneTimeCode.activationCode).catch(() => undefined); }}>复制激活码</button>
            <button type="button" className="web-btn" onClick={() => setOneTimeCode(null)}>我已保存，关闭</button>
          </div>
        </div>
      )}

      {error && <p role="alert" className="web-alert web-alert--error">{error}</p>}
      {notice && <p role="status" className="web-alert">{notice}</p>}

      <form className="web-admin-form" onSubmit={create} aria-label="创建账号">
        <h3>创建账号</h3>
        <div className="web-admin-form__fields">
          <label htmlFor="admin-new-email">邮箱
            <input id="admin-new-email" type="email" value={email} onChange={event => setEmail(event.target.value)} required disabled={busy} />
          </label>
          <label htmlFor="admin-new-display-name">显示名
            <input id="admin-new-display-name" type="text" maxLength={100} value={displayName} onChange={event => setDisplayName(event.target.value)} required disabled={busy} />
          </label>
          <label htmlFor="admin-new-role">角色
            <select id="admin-new-role" value={role} onChange={event => setRole(event.target.value as UserRole)} disabled={busy}>
              <option value="member">成员</option>
              <option value="admin">管理员</option>
            </select>
          </label>
        </div>
        <button type="submit" className="web-btn web-btn--primary" disabled={busy}>创建账号并生成激活码</button>
      </form>

      <div className="web-table-wrap">
        {loading ? <p role="status">正在读取账号列表…</p> : (
          <table className="web-table" aria-label="账号列表">
            <thead>
              <tr><th>邮箱</th><th>显示名</th><th>角色</th><th>状态</th><th>操作</th></tr>
            </thead>
            <tbody>
              {users.map(user => {
                const isEditing = editing?.id === user.id;
                return (
                  <tr key={user.id} data-email={user.email}>
                    <td>{user.email}</td>
                    <td>
                      {isEditing ? (
                        <input aria-label={`编辑 ${user.email} 显示名`} type="text" maxLength={100} value={editing.displayName} onChange={event => setEditing({ ...editing, displayName: event.target.value })} disabled={busy} />
                      ) : user.displayName}
                    </td>
                    <td>
                      {isEditing ? (
                        <select aria-label={`编辑 ${user.email} 角色`} value={editing.role} onChange={event => setEditing({ ...editing, role: event.target.value as UserRole })} disabled={busy}>
                          <option value="member">成员</option>
                          <option value="admin">管理员</option>
                        </select>
                      ) : (user.role === 'admin' ? '管理员' : '成员')}
                    </td>
                    <td>{user.status === 'active' ? '已启用' : user.status === 'pending' ? '待激活' : '已停用'}</td>
                    <td className="web-table__actions">
                      {isEditing ? (
                        <>
                          <button type="button" className="web-btn web-btn--primary" onClick={saveEdit} disabled={busy}>保存</button>
                          <button type="button" className="web-btn" onClick={() => setEditing(null)} disabled={busy}>取消</button>
                        </>
                      ) : (
                        <>
                          <button type="button" className="web-btn" onClick={() => setEditing({ id: user.id, displayName: user.displayName, role: user.role })} disabled={busy}>编辑</button>
                          <button type="button" className="web-btn" onClick={() => regenerate(user)} disabled={busy}>重新生成激活码</button>
                          <button type="button" className="web-btn" onClick={() => toggleDisabled(user)} disabled={busy}>{user.status === 'disabled' ? '启用' : '停用'}</button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

export default AdminUsersPanel;
