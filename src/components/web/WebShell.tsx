import { useCallback, useEffect, useState } from 'react';
import type { SessionState } from '../../host/types';
import { describeAuthError, isNetworkFailure, onWebSessionInvalid, webAdapter } from './webApi';
import { SignInView } from './SignInView';
import { ActivateView } from './ActivateView';
import { AdminUsersPanel } from './AdminUsersPanel';
import { WebKnowledgeLifecycleSection, WebProfileSection, WebSettingsSection } from './WebSettingsView';
import { WebLlmSettingsView } from './WebLlmSettingsView';
import { WebNotesView } from './WebNotesView';
import { WebDocumentsView } from './WebDocumentsView';
import { WebTextbookView } from './WebTextbookView';
import { WebLearningView } from './WebLearningView';
import { WebPlanGenerationView } from './WebPlanGenerationView';
import './WebShell.css';

type AuthView = 'sign-in' | 'activate';
type Tab = 'overview' | 'notes' | 'documents' | 'textbook' | 'learning' | 'plan-generation' | 'settings' | 'profile' | 'knowledge_lifecycle' | 'admin';

/**
 * Web host shell. Online-first: the session comes from GET /api/v1/auth/session,
 * CSRF stays in memory, and server failures show an explicit error with retry
 * (never a local-storage fallback).
 */
export function WebShell() {
  const [session, setSession] = useState<SessionState>({ kind: 'guest' });
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState('');
  const [authView, setAuthView] = useState<AuthView>('sign-in');
  const [tab, setTab] = useState<Tab>('overview');
  const [authNotice, setAuthNotice] = useState('');

  const loadSession = useCallback(async () => {
    setBooting(true); setBootError('');
    try {
      const next = await webAdapter.auth.session();
      setSession(next);
      if (next.kind === 'guest') setTab('overview');
    } catch (cause) {
      setBootError(describeAuthError(cause).message);
    } finally { setBooting(false); }
  }, []);

  useEffect(() => { void loadSession(); }, [loadSession]);
  useEffect(() => {
    onWebSessionInvalid(message => {
      webAdapter.auth.clearSession();
      setSession({ kind: 'guest' }); setTab('overview');
      setAuthNotice(message ? `会话已失效，请重新登录（${message}）` : '会话已失效，请重新登录。');
    });
  }, []);

  const handleSignIn = async (email: string, password: string) => {
    const next = await webAdapter.auth.signIn(email, password);
    setAuthNotice('');
    setSession(next); setTab('overview');
  };
  const handleActivate = async (code: string, password: string) => {
    const next = await webAdapter.auth.activate(code, password);
    setAuthNotice('');
    setSession(next); setTab('overview');
  };
  const handleSignOut = async () => {
    try { await webAdapter.auth.signOut(); } catch { /* session is cleared locally regardless */ }
    setSession({ kind: 'guest' }); setTab('overview');
  };

  if (booting) {
    return (
      <main className="web-shell">
        <section className="web-shell__card" aria-busy="true"><p role="status">正在连接 LogiNote 服务器…</p></section>
      </main>
    );
  }

  if (bootError) {
    return (
      <main className="web-shell">
        <header className="web-shell__header">
          <p className="web-shell__brand">LogiNote · 自托管 Web</p>
          <h1 className="web-shell__title">无法连接服务器</h1>
        </header>
        <section className="web-shell__card web-shell__card--offline" aria-live="polite">
          <div className="web-shell__error" role="alert">
            <p>无法连接 LogiNote 服务器。请确认服务已启动（docker compose ps）并检查当前网络地址。</p>
            <p className="web-shell__detail">{bootError}</p>
            <button type="button" className="web-shell__retry" onClick={() => void loadSession()}>重新连接</button>
          </div>
          <p className="web-shell__lead">在线优先：服务器不可达时不会写入本地数据，也不会提供离线数据回退。</p>
        </section>
      </main>
    );
  }

  if (session.kind === 'guest') {
    return (
      <main className="web-shell web-shell--auth">
        <header className="web-shell__header">
          <p className="web-shell__brand">LogiNote · 自托管 Web</p>
          <h1 className="web-shell__title">登录你的知识库</h1>
          <p className="web-shell__lead">账号由实例管理员开通。首次使用请先输入激活码设置密码。</p>
        </header>
        <section className="web-shell__card web-auth-card">
          <nav className="web-tabs" aria-label="登录或激活">
            <button type="button" className={authView === 'sign-in' ? 'is-active' : ''} onClick={() => setAuthView('sign-in')} aria-pressed={authView === 'sign-in'}>登录</button>
            <button type="button" className={authView === 'activate' ? 'is-active' : ''} onClick={() => setAuthView('activate')} aria-pressed={authView === 'activate'}>激活账号</button>
          </nav>
          {authNotice && <p role="alert" className="web-alert web-alert--error" data-testid="session-expired-notice">{authNotice}</p>}
          {authView === 'sign-in' ? <SignInView onSubmit={handleSignIn} /> : <ActivateView onSubmit={handleActivate} />}
        </section>
      </main>
    );
  }

  const isAdmin = session.user.role === 'admin';
  const tabs: Array<{ id: Tab; label: string }> = [
    { id: 'overview', label: '概览' },
    { id: 'notes', label: '笔记' },
    ...(webAdapter.hasCapability('documents') ? [{ id: 'documents' as const, label: '资料' }] : []),
    ...(webAdapter.hasCapability('textbook') ? [{ id: 'textbook' as const, label: '教材' }] : []),
    ...(webAdapter.hasCapability('quick-check') ? [{ id: 'learning' as const, label: '学习' }] : []),
    ...(webAdapter.hasCapability('ai:plan-generation') ? [{ id: 'plan-generation' as const, label: '计划生成' }] : []),
    { id: 'settings', label: '设置' },
    { id: 'profile', label: '学习画像' },
    { id: 'knowledge_lifecycle', label: '知识点整理' },
    ...(isAdmin ? [{ id: 'admin' as const, label: '账号管理' }] : []),
  ];

  return (
    <main className="web-shell web-shell--app">
      <header className="web-app-header">
        <div>
          <p className="web-shell__brand">LogiNote · {session.workspace.name}</p>
          <p className="web-app-header__user" data-testid="session-user">
            {session.user.displayName}（{session.user.email}）· {isAdmin ? '管理员' : '成员'}
          </p>
        </div>
        <button type="button" className="web-btn" onClick={() => void handleSignOut()}>退出登录</button>
      </header>

      <nav className="web-tabs" aria-label="功能导航">
        {tabs.map(item => (
          <button key={item.id} type="button" data-tab={item.id} className={tab === item.id ? 'is-active' : ''} onClick={() => setTab(item.id)} aria-pressed={tab === item.id}>{item.label}</button>
        ))}
      </nav>

      {tab === 'overview' && (
        <section className="web-panel" aria-labelledby="web-overview-title">
          <h2 id="web-overview-title">欢迎，{session.user.displayName}</h2>
          <p>你已登录自托管知识库「{session.workspace.name}」。每个账号拥有独立私有工作区，数据保存在服务器并由版本控制并发写入。</p>
          <ul className="web-overview-list">
            <li>已开放：账号登录与激活、管理员账号管理、笔记工作台、资料库（上传/解析/检索/下载）、教材与渐进课程生成（服务端后台任务、只读预览与导出）、学习计划生成与学习任务生成、模型设置只读白名单与默认模型偏好、设置与学习画像同步。</li>
            <li>后续阶段逐步开放：教材、学习闭环、资料语义检索及更多 AI 工作流。未迁移入口不会显示。</li>
            <li>当前浏览器不会在本地保存会话令牌或学习数据；刷新页面后将从服务器恢复会话。</li>
          </ul>
          <p className="web-panel__footnote">会话到期时间：{new Date(session.expiresAt).toLocaleString()}。如管理员停用账号或重置密码，当前会话会立即失效。</p>
        </section>
      )}
      {tab === 'notes' && <WebNotesView />}
      {tab === 'documents' && webAdapter.hasCapability('documents') && <WebDocumentsView />}
      {tab === 'textbook' && webAdapter.hasCapability('textbook') && <WebTextbookView />}
      {tab === 'learning' && webAdapter.hasCapability('quick-check') && <WebLearningView />}
      {tab === 'plan-generation' && webAdapter.hasCapability('ai:plan-generation') && <WebPlanGenerationView />}
      {tab === 'settings' && (
        <>
          <WebSettingsSection userState={webAdapter.userState} />
          {webAdapter.hasCapability('llm-config') && <WebLlmSettingsView />}
        </>
      )}
      {tab === 'profile' && <WebProfileSection userState={webAdapter.userState} accountName={session.user.displayName} />}
      {tab === 'knowledge_lifecycle' && <WebKnowledgeLifecycleSection userState={webAdapter.userState} />}
      {tab === 'admin' && isAdmin && webAdapter.auth.admin && <AdminUsersPanel admin={webAdapter.auth.admin} />}

      <footer className="web-shell__footer">
        <p>当前阶段已开放能力：账号与激活、账号管理、笔记工作台、资料库、教材 / 渐进课程、计划生成 / 学习任务生成、模型设置（只读）与设置 / 学习画像 / 知识点整理。未迁移的资料 AI 处理与其余入口不会显示。</p>
      </footer>
    </main>
  );
}

export default WebShell;
