import { useState, type FormEvent } from 'react';
import { describeAuthError } from './webApi';

export function SignInView({ onSubmit }: { onSubmit(email: string, password: string): Promise<void> }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [retryAfter, setRetryAfter] = useState<number | undefined>(undefined);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(''); setRetryAfter(undefined);
    if (!email.trim() || !password) { setError('请输入邮箱和密码。'); return; }
    setBusy(true);
    try {
      await onSubmit(email.trim(), password);
    } catch (cause) {
      const described = describeAuthError(cause);
      setError(described.message); setRetryAfter(described.retryAfterSeconds);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="web-auth-form" onSubmit={submit} noValidate aria-label="登录">
      <h2>登录</h2>
      <p className="web-auth-form__hint">使用管理员为你开通的账号登录。账号需先通过一次性激活码设置密码。</p>
      <label htmlFor="web-signin-email">邮箱</label>
      <input id="web-signin-email" name="email" type="email" autoComplete="username" value={email} onChange={event => setEmail(event.target.value)} required disabled={busy} />
      <label htmlFor="web-signin-password">密码</label>
      <input id="web-signin-password" name="password" type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required disabled={busy} />
      {error && <p role="alert" className="web-auth-form__error">{error}{retryAfter ? '' : ''}</p>}
      <button type="submit" className="web-btn web-btn--primary" disabled={busy}>{busy ? '正在登录…' : '登录'}</button>
    </form>
  );
}

export default SignInView;
