import { useState, type FormEvent } from 'react';
import { describeAuthError } from './webApi';

export function ActivateView({ onSubmit }: { onSubmit(code: string, password: string): Promise<void> }) {
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError('');
    if (!code.trim()) { setError('请输入激活码。'); return; }
    if (password.length < 12 || password.length > 128) { setError('密码长度需为 12–128 个字符。'); return; }
    if (password !== confirm) { setError('两次输入的密码不一致。'); return; }
    setBusy(true);
    try {
      await onSubmit(code.trim(), password);
    } catch (cause) {
      setError(describeAuthError(cause).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="web-auth-form" onSubmit={submit} noValidate aria-label="激活账号">
      <h2>激活账号</h2>
      <p className="web-auth-form__hint">输入管理员提供的一次性激活码，并设置你的登录密码（12–128 个字符）。激活码默认 7 天内有效且只能使用一次。</p>
      <label htmlFor="web-activate-code">激活码</label>
      <input id="web-activate-code" name="code" type="text" autoComplete="off" value={code} onChange={event => setCode(event.target.value)} required disabled={busy} spellCheck={false} />
      <label htmlFor="web-activate-password">设置密码</label>
      <input id="web-activate-password" name="new-password" type="password" autoComplete="new-password" minLength={12} maxLength={128} value={password} onChange={event => setPassword(event.target.value)} required disabled={busy} />
      <label htmlFor="web-activate-confirm">确认密码</label>
      <input id="web-activate-confirm" name="confirm-password" type="password" autoComplete="new-password" minLength={12} maxLength={128} value={confirm} onChange={event => setConfirm(event.target.value)} required disabled={busy} />
      {error && <p role="alert" className="web-auth-form__error">{error}</p>}
      <button type="submit" className="web-btn web-btn--primary" disabled={busy}>{busy ? '正在激活…' : '激活并登录'}</button>
    </form>
  );
}

export default ActivateView;
