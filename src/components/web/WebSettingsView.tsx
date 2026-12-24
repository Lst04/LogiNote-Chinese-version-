import { useCallback, useEffect, useState } from 'react';
import type { UserStateAdapter } from '../../host/types';
import { RESOURCE_FORMAT_PREFERENCES, normalizeResourceFormatPreference } from '../../services/resourceCuration';
import { DEFAULT_AGENT_PERSONA, normalizeAgentPersona } from '../../services/agent/persona';
import { describeAuthError } from './webApi';

interface SettingsValue {
  theme: 'light' | 'dark' | 'system';
  accentColor: string;
  fontSize: number;
  learningWeeklyBudgetMinutes?: number;
  autoAiSegment: boolean;
  dueNotification: boolean;
  resourceCollectionMode: 'review' | 'auto';
  resourceFormatPreference: string;
  agentExecutionMode: 'economy' | 'standard' | 'deep';
  agentPersona: typeof DEFAULT_AGENT_PERSONA;
  graphPhysics?: { repulsion: number; linkDistance: number; showTagsInGraph: boolean };
  /** IANA time zone used by the server for "today"/due calculations (default UTC until the browser writes its zone). */
  timezone?: string;
  [key: string]: unknown;
}

const DEFAULT_WEB_SETTINGS: SettingsValue = {
  theme: 'system',
  accentColor: 'emerald',
  fontSize: 16,
  autoAiSegment: false,
  dueNotification: false,
  resourceCollectionMode: 'review',
  resourceFormatPreference: 'adaptive',
  agentExecutionMode: 'standard',
  agentPersona: DEFAULT_AGENT_PERSONA,
};

function normalizeSettingsValue(raw: Record<string, unknown>): SettingsValue {
  const merged = { ...DEFAULT_WEB_SETTINGS, ...raw } as SettingsValue;
  if (!['light', 'dark', 'system'].includes(merged.theme)) merged.theme = DEFAULT_WEB_SETTINGS.theme;
  if (!Number.isFinite(merged.fontSize) || merged.fontSize < 12 || merged.fontSize > 28) merged.fontSize = DEFAULT_WEB_SETTINGS.fontSize;
  merged.agentPersona = normalizeAgentPersona(merged.agentPersona);
  merged.resourceCollectionMode = merged.resourceCollectionMode === 'auto' ? 'auto' : 'review';
  merged.resourceFormatPreference = normalizeResourceFormatPreference(merged.resourceFormatPreference);
  if (!['economy', 'standard', 'deep'].includes(merged.agentExecutionMode)) merged.agentExecutionMode = 'standard';
  return merged;
}

function browserTimeZone(): string | null {
  try {
    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === 'string' && zone.length > 0 && zone.length <= 100 ? zone : null;
  } catch { return null; }
}
function loginoteValues(record: { value: Record<string, unknown>; version: number }) {
  return { value: normalizeSettingsValue(record.value), version: record.version, record: record.value };
}

type LoadState = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready' };

/** Settings section bound to server user-state `settings` with optimistic version checks and explicit retry. */
export function WebSettingsSection({ userState }: { userState: UserStateAdapter }) {
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [value, setValue] = useState<SettingsValue>(DEFAULT_WEB_SETTINGS);
  const [version, setVersion] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [conflict, setConflict] = useState(false);

  const load = useCallback(async () => {
    setState({ status: 'loading' }); setConflict(false); setMessage(null);
    try {
      const record = await userState.load('settings');
      let current = loginoteValues(record);
      // First load with no stored timezone: persist the browser's IANA zone so server "today" matches the user.
      if (!current.value.timezone) {
        const zone = browserTimeZone();
        if (zone) {
          try {
            const { version: savedVersion } = await userState.save('settings', { ...current.value, timezone: zone }, record.version === 0 ? null : record.version);
            current = { ...current, value: { ...current.value, timezone: zone }, version: savedVersion };
          } catch { /* best effort; matches server UTC fallback until the user saves settings */ }
        }
      }
      setValue(current.value);
      setVersion(current.version);
      setDirty(false);
      setState({ status: 'ready' });
    } catch (cause) {
      setState({ status: 'error', message: describeAuthError(cause).message });
    }
  }, [userState]);

  useEffect(() => { void load(); }, [load]);

  const update = (patch: Partial<SettingsValue>) => {
    setValue(current => ({ ...current, ...patch }));
    setDirty(true); setMessage(null);
  };

  const save = async () => {
    if (saving) return;
    setSaving(true); setMessage(null);
    try {
      const { version: nextVersion } = await userState.save('settings', value as unknown as Record<string, unknown>, version === 0 ? null : version);
      setVersion(nextVersion); setDirty(false);
      setMessage({ text: '设置已保存到自托管服务端（知识库）。' });
    } catch (cause) {
      const code = (cause as { code?: string })?.code;
      if (code === 'version_conflict') {
        setConflict(true);
        setMessage({ text: '设置已在其他窗口被更新，请先重新加载最新版本，避免覆盖他人或另一窗口的修改。', error: true });
      } else {
        setMessage({ text: describeAuthError(cause).message, error: true });
      }
    } finally { setSaving(false); }
  };

  if (state.status === 'loading') return <section className="web-panel" aria-busy="true"><p role="status">正在从服务器读取设置…</p></section>;
  if (state.status === 'error') {
    return (
      <section className="web-panel">
        <p role="alert" className="web-alert web-alert--error">设置读取失败：{state.message} 在读取成功前不会写入或覆盖服务端数据。</p>
        <button type="button" className="web-btn web-btn--primary" onClick={() => void load()}>重新读取设置</button>
      </section>
    );
  }

  return (
    <section className="web-panel" aria-labelledby="web-settings-general-title">
      <header className="web-panel__header">
        <h2 id="web-settings-general-title">外观与设置</h2>
        <p>数据保存在自托管服务端；此页面不提供本地数据目录、加密、云同步或模型供应商 Key 编辑。</p>
      </header>
      {conflict && (
        <div className="web-alert web-alert--error" role="alert">
          <p>版本冲突：当前版本 v{version} 已过期。</p>
          <button type="button" className="web-btn" onClick={() => void load()}>重新加载最新设置</button>
        </div>
      )}
      {message && <p role={message.error ? 'alert' : 'status'} className={message.error ? 'web-alert web-alert--error' : 'web-alert'}>{message.text}</p>}

      <fieldset className="web-settings-fieldset" disabled={saving}>
        <legend>编辑器外观</legend>
        <div className="web-field-row">
          <span className="web-field-row__label">界面明暗</span>
          <div className="web-segmented" role="radiogroup" aria-label="界面明暗">
            {([['light', '浅色'], ['dark', '深色'], ['system', '跟随系统']] as const).map(([option, label]) => (
              <label key={option} className={value.theme === option ? 'is-selected' : ''}>
                <input type="radio" name="web-settings-theme" value={option} checked={value.theme === option} onChange={() => update({ theme: option })} />{label}
              </label>
            ))}
          </div>
        </div>
        <div className="web-field-row">
          <label htmlFor="web-settings-font-size" className="web-field-row__label">编辑器正文字号：{value.fontSize}px</label>
          <input id="web-settings-font-size" type="range" min={12} max={28} step={1} value={value.fontSize} onChange={event => update({ fontSize: Number(event.target.value) })} />
        </div>
        <div className="web-field-row">
          <label htmlFor="web-settings-budget" className="web-field-row__label">每周学习预算（分钟）</label>
          <input id="web-settings-budget" type="number" min={0} step={15} value={value.learningWeeklyBudgetMinutes ?? ''} onChange={event => update({ learningWeeklyBudgetMinutes: event.target.value === '' ? undefined : Number(event.target.value) })} />
        </div>
        <label className="web-check"><input type="checkbox" checked={value.autoAiSegment} onChange={event => update({ autoAiSegment: event.target.checked })} />自动整理 AI 分段</label>
        <label className="web-check"><input type="checkbox" checked={value.dueNotification} onChange={event => update({ dueNotification: event.target.checked })} />任务到期提醒</label>
      </fieldset>

      <fieldset className="web-settings-fieldset" disabled={saving}>
        <legend>学习资源与助手</legend>
        <div className="web-field-row">
          <label htmlFor="web-settings-collection-mode" className="web-field-row__label">资源收录方式</label>
          <select id="web-settings-collection-mode" value={value.resourceCollectionMode} onChange={event => update({ resourceCollectionMode: event.target.value as 'review' | 'auto' })}>
            <option value="review">筛选确认后收录</option>
            <option value="auto">自动推荐并收录</option>
          </select>
        </div>
        <div className="web-field-row">
          <label htmlFor="web-settings-format-preference" className="web-field-row__label">自动资源偏好</label>
          <select id="web-settings-format-preference" value={value.resourceFormatPreference} onChange={event => update({ resourceFormatPreference: event.target.value })}>
            {Object.entries(RESOURCE_FORMAT_PREFERENCES).map(([option, label]) => <option key={option} value={option}>{label}</option>)}
          </select>
        </div>
        <div className="web-field-row">
          <label htmlFor="web-settings-agent-mode" className="web-field-row__label">Agent 执行策略</label>
          <select id="web-settings-agent-mode" value={value.agentExecutionMode} onChange={event => update({ agentExecutionMode: event.target.value as SettingsValue['agentExecutionMode'] })}>
            <option value="economy">节省</option>
            <option value="standard">标准</option>
            <option value="deep">深入</option>
          </select>
        </div>
        <div className="web-field-row">
          <label htmlFor="web-settings-agent-name" className="web-field-row__label">助手显示名</label>
          <input id="web-settings-agent-name" type="text" maxLength={24} value={value.agentPersona.displayName} onChange={event => update({ agentPersona: normalizeAgentPersona({ ...value.agentPersona, displayName: event.target.value }) })} />
        </div>
      </fieldset>

      <div className="web-row">
        <button type="button" className="web-btn web-btn--primary" onClick={() => void save()} disabled={saving || !dirty}>{saving ? '正在保存…' : '保存设置'}</button>
        <button type="button" className="web-btn" onClick={() => void load()} disabled={saving}>放弃修改并重新读取</button>
        {dirty && <span className="web-muted">有未保存的修改（v{version}）</span>}
      </div>
      <p className="web-panel__footnote">调用云端模型时，该工作流所需的笔记片段或复述会发送给你在服务端配置的模型供应商；模型 Key 只保存在服务端，不会返回浏览器。</p>
    </section>
  );
}

/** Profile section bound to server user-state `profile` ({ profile, conceptAliasMap }). */
export function WebProfileSection({ userState, accountName }: { userState: UserStateAdapter; accountName: string }) {
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [profile, setProfile] = useState<unknown>(null);
  const [aliasMap, setAliasMap] = useState<Record<string, string>>({});
  const [version, setVersion] = useState(0);
  const [draftProfile, setDraftProfile] = useState('null');
  const [draftAliases, setDraftAliases] = useState('{}');
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [conflict, setConflict] = useState(false);

  const load = useCallback(async () => {
    setState({ status: 'loading' }); setConflict(false); setMessage(null);
    try {
      const record = await userState.load('profile');
      const nextProfile = record.value.profile ?? null;
      const nextAliases = (record.value.conceptAliasMap && typeof record.value.conceptAliasMap === 'object' && !Array.isArray(record.value.conceptAliasMap))
        ? record.value.conceptAliasMap as Record<string, string> : {};
      setProfile(nextProfile);
      setAliasMap(nextAliases);
      setDraftProfile(JSON.stringify(nextProfile, null, 2));
      setDraftAliases(JSON.stringify(nextAliases, null, 2));
      setVersion(record.version);
      setDirty(false);
      setState({ status: 'ready' });
    } catch (cause) {
      setState({ status: 'error', message: describeAuthError(cause).message });
    }
  }, [userState]);

  useEffect(() => { void load(); }, [load]);

  const save = async () => {
    if (saving) return;
    setMessage(null);
    let parsedProfile: unknown, parsedAliases: unknown;
    try { parsedProfile = JSON.parse(draftProfile); } catch { setMessage({ text: '画像内容不是有效的 JSON。', error: true }); return; }
    try { parsedAliases = JSON.parse(draftAliases); } catch { setMessage({ text: '概念别名映射不是有效的 JSON。', error: true }); return; }
    if (parsedProfile !== null && (typeof parsedProfile !== 'object' || Array.isArray(parsedProfile))) { setMessage({ text: '画像必须是对象或 null。', error: true }); return; }
    if (!parsedAliases || typeof parsedAliases !== 'object' || Array.isArray(parsedAliases) || Object.values(parsedAliases as Record<string, unknown>).some(entry => typeof entry !== 'string')) {
      setMessage({ text: '概念别名映射必须是文字到文字的 JSON 对象。', error: true }); return;
    }
    setSaving(true);
    try {
      const { version: nextVersion } = await userState.save('profile', { profile: parsedProfile, conceptAliasMap: parsedAliases }, version === 0 ? null : version);
      setVersion(nextVersion); setProfile(parsedProfile); setAliasMap(parsedAliases as Record<string, string>); setDirty(false);
      setMessage({ text: '学习画像已保存到自托管服务端。' });
    } catch (cause) {
      const code = (cause as { code?: string })?.code;
      if (code === 'version_conflict') { setConflict(true); setMessage({ text: '画像已在其他窗口被更新，请重新加载后再保存。', error: true }); }
      else setMessage({ text: describeAuthError(cause).message, error: true });
    } finally { setSaving(false); }
  };

  if (state.status === 'loading') return <section className="web-panel" aria-busy="true"><p role="status">正在从服务器读取学习画像…</p></section>;
  if (state.status === 'error') {
    return (
      <section className="web-panel">
        <p role="alert" className="web-alert web-alert--error">学习画像读取失败：{state.message} 在读取成功前不会写入服务端数据。</p>
        <button type="button" className="web-btn web-btn--primary" onClick={() => void load()}>重新读取学习画像</button>
      </section>
    );
  }
  return (
    <section className="web-panel" aria-labelledby="web-profile-title">
      <header className="web-panel__header">
        <h2 id="web-profile-title">学习画像</h2>
        <p>账号 {accountName} 的私有画像保存在服务端工作区，管理员无法通过接口读取。</p>
      </header>
      {conflict && <div className="web-alert web-alert--error" role="alert"><p>版本冲突：当前版本 v{version} 已过期。</p><button type="button" className="web-btn" onClick={() => void load()}>重新加载学习画像</button></div>}
      {message && <p role={message.error ? 'alert' : 'status'} className={message.error ? 'web-alert web-alert--error' : 'web-alert'}>{message.text}</p>}
      <p className="web-muted">当前状态：{profile ? '已有画像数据' : '尚未生成画像'}（版本 v{version}，别名映射 {Object.keys(aliasMap).length} 项）</p>
      <label className="web-textarea-label" htmlFor="web-profile-json">画像 JSON（可留空为 null）</label>
      <textarea id="web-profile-json" rows={8} value={draftProfile} onChange={event => { setDraftProfile(event.target.value); setDirty(true); }} disabled={saving} spellCheck={false} />
      <label className="web-textarea-label" htmlFor="web-profile-aliases">概念别名映射 JSON</label>
      <textarea id="web-profile-aliases" rows={5} value={draftAliases} onChange={event => { setDraftAliases(event.target.value); setDirty(true); }} disabled={saving} spellCheck={false} />
      <div className="web-row">
        <button type="button" className="web-btn web-btn--primary" onClick={() => void save()} disabled={saving || !dirty}>{saving ? '正在保存…' : '保存学习画像'}</button>
        <button type="button" className="web-btn" onClick={() => void load()} disabled={saving}>重新读取</button>
      </div>
    </section>
  );
}

/** Knowledge lifecycle section bound to server user-state `knowledge_lifecycle` ({ version: 1, entries }). */
export function WebKnowledgeLifecycleSection({ userState }: { userState: UserStateAdapter }) {
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [entries, setEntries] = useState<unknown[]>([]);
  const [version, setVersion] = useState(0);
  const [draft, setDraft] = useState('[]');
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [conflict, setConflict] = useState(false);

  const load = useCallback(async () => {
    setState({ status: 'loading' }); setConflict(false); setMessage(null);
    try {
      const record = await userState.load('knowledge_lifecycle');
      const next = Array.isArray(record.value.entries) ? record.value.entries : [];
      setEntries(next);
      setDraft(JSON.stringify(next, null, 2));
      setVersion(record.version);
      setDirty(false);
      setState({ status: 'ready' });
    } catch (cause) {
      setState({ status: 'error', message: describeAuthError(cause).message });
    }
  }, [userState]);

  useEffect(() => { void load(); }, [load]);

  const save = async () => {
    if (saving) return;
    setMessage(null);
    let parsed: unknown;
    try { parsed = JSON.parse(draft); } catch { setMessage({ text: '知识点整理记录不是有效的 JSON。', error: true }); return; }
    if (!Array.isArray(parsed)) { setMessage({ text: '知识点整理记录必须是数组。', error: true }); return; }
    setSaving(true);
    try {
      const { version: nextVersion } = await userState.save('knowledge_lifecycle', { version: 1, entries: parsed }, version === 0 ? null : version);
      setVersion(nextVersion); setEntries(parsed); setDirty(false);
      setMessage({ text: '知识点整理状态已保存到自托管服务端。' });
    } catch (cause) {
      const error = cause as { code?: string; details?: { issues?: Array<{ message?: string }> } };
      if (error.code === 'version_conflict') { setConflict(true); setMessage({ text: '知识点整理状态已在其他窗口被更新，请重新加载后再保存。', error: true }); }
      else if (error.code === 'validation_failed') setMessage({ text: error.details?.issues?.[0]?.message || '知识点整理记录格式无效。', error: true });
      else setMessage({ text: describeAuthError(cause).message, error: true });
    } finally { setSaving(false); }
  };

  if (state.status === 'loading') return <section className="web-panel" aria-busy="true"><p role="status">正在从服务器读取知识点整理状态…</p></section>;
  if (state.status === 'error') {
    return (
      <section className="web-panel">
        <p role="alert" className="web-alert web-alert--error">知识点整理状态读取失败：{state.message} 在读取成功前不会写入服务端数据。</p>
        <button type="button" className="web-btn web-btn--primary" onClick={() => void load()}>重新读取整理状态</button>
      </section>
    );
  }
  return (
    <section className="web-panel" aria-labelledby="web-lifecycle-title">
      <header className="web-panel__header">
        <h2 id="web-lifecycle-title">知识点整理状态</h2>
        <p>合并知识点时保留的来源与目标指向（knowledge_lifecycle），随工作区保存于服务端。</p>
      </header>
      {conflict && <div className="web-alert web-alert--error" role="alert"><p>版本冲突：当前版本 v{version} 已过期。</p><button type="button" className="web-btn" onClick={() => void load()}>重新加载整理状态</button></div>}
      {message && <p role={message.error ? 'alert' : 'status'} className={message.error ? 'web-alert web-alert--error' : 'web-alert'}>{message.text}</p>}
      <p className="web-muted">当前共 {entries.length} 条记录（版本 v{version}）</p>
      <label className="web-textarea-label" htmlFor="web-lifecycle-json">整理记录 JSON 数组</label>
      <textarea id="web-lifecycle-json" rows={8} value={draft} onChange={event => { setDraft(event.target.value); setDirty(true); }} disabled={saving} spellCheck={false} />
      <div className="web-row">
        <button type="button" className="web-btn web-btn--primary" onClick={() => void save()} disabled={saving || !dirty}>{saving ? '正在保存…' : '保存整理状态'}</button>
        <button type="button" className="web-btn" onClick={() => void load()} disabled={saving}>重新读取</button>
      </div>
    </section>
  );
}
