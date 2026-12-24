import { useCallback, useEffect, useState } from 'react';
import type { PublicLlmConfig } from '../../host/types';
import { ApiClientError } from '../../host/web/http';
import { describeAuthError, webAdapter } from './webApi';

/**
 * Web model settings (read-only): shows availability/missingReason, the
 * server-side provider/model whitelist and workflow bindings, and lets the user
 * pick a default model from the whitelist (saved to user-state llm_preference).
 * Provider/Key/baseURL editing is never rendered on Web.
 */
export function WebLlmSettingsView() {
  const llm = webAdapter.llm;
  const [config, setConfig] = useState<PublicLlmConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [preference, setPreference] = useState<{ provider: string | null; model: string | null }>({ provider: null, model: null });
  const [version, setVersion] = useState(0);
  const [selected, setSelected] = useState(''); // `${provider}::${model}` or '' = use server default
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [conflict, setConflict] = useState(false);

  const load = useCallback(async () => {
    setLoading(true); setLoadError(''); setConflict(false); setMessage(null);
    try {
      const [cfg, pref] = await Promise.all([llm.config(), llm.preference()]);
      setConfig(cfg);
      setPreference({ provider: pref.provider, model: pref.model });
      setVersion(pref.version);
      setSelected(pref.provider && pref.model ? `${pref.provider}::${pref.model}` : '');
    } catch (error) {
      setLoadError(describeAuthError(error).message);
    } finally { setLoading(false); }
  }, [llm]);

  useEffect(() => { void load(); }, [load]);

  const save = async () => {
    if (saving) return;
    setSaving(true); setMessage(null); setConflict(false);
    const [provider, model] = selected ? selected.split('::') : [null, null];
    try {
      const result = await llm.savePreference(provider, model, version === 0 ? null : version);
      setVersion(result.version);
      setPreference({ provider, model });
      setMessage({ text: provider ? `默认模型已保存：${provider} / ${model}（仅白名单内模型）。` : '已恢复为服务器默认模型。' });
    } catch (error) {
      const code = error instanceof ApiClientError ? error.code : '';
      if (code === 'version_conflict') {
        setConflict(true);
        setMessage({ text: '默认模型偏好已在其他窗口被更新，请重新加载后再保存。', error: true });
      } else {
        setMessage({ text: describeAuthError(error).message, error: true });
      }
    } finally { setSaving(false); }
  };

  if (loading) return <section className="web-panel" aria-busy="true"><p role="status">正在读取模型配置…</p></section>;
  if (loadError) {
    return (
      <section className="web-panel">
        <p role="alert" className="web-alert web-alert--error">模型配置读取失败：{loadError}</p>
        <button type="button" className="web-btn web-btn--primary" onClick={() => void load()}>重新读取模型配置</button>
      </section>
    );
  }

  return (
    <section className="web-panel" aria-labelledby="web-llm-config-title">
      <header className="web-panel__header">
        <h2 id="web-llm-config-title">模型配置（只读）</h2>
        <p>模型供应商、API Key 与接口地址仅由服务端运维通过 <code>.env</code> 配置，浏览器不提供编辑或查看 Key 的入口。你只能在白名单内选择自己的默认模型。</p>
      </header>

      {config && !config.available && (
        <div className="web-alert web-alert--error" role="alert" data-testid="llm-unavailable">
          <p><strong>AI 功能当前不可用</strong>：{config.missingReason || '服务端未配置模型。'}</p>
          <p className="web-muted">笔记与学习数据功能不受影响；请联系管理员在服务端 <code>.env</code> 配置模型后重启服务。</p>
        </div>
      )}

      {message && <p role={message.error ? 'alert' : 'status'} className={message.error ? 'web-alert web-alert--error' : 'web-alert'}>{message.text}</p>}
      {conflict && <button type="button" className="web-btn" onClick={() => void load()}>重新加载最新设置</button>}

      {config?.available && (
        <>
          <div className="web-table-wrap">
            <table className="web-table" aria-label="模型供应商白名单">
              <thead><tr><th>供应商</th><th>名称</th><th>可用模型（白名单）</th><th>默认模型</th></tr></thead>
              <tbody>
                {config.providers.map(provider => (
                  <tr key={provider.id} data-provider={provider.id}>
                    <td><code>{provider.id}</code></td>
                    <td>{provider.name}</td>
                    <td>{provider.models.join('、')}</td>
                    <td>{provider.defaultModel}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="web-muted">当前开放的 AI 工作流：{config.workflows.map(workflow => `${workflow.id}（${workflow.provider} / ${workflow.model}）`).join('；') || '无'}。</p>

          <fieldset className="web-settings-fieldset" disabled={saving}>
            <legend>我的默认模型偏好</legend>
            <p className="web-muted">已保存偏好：{preference.provider && preference.model ? `${preference.provider} / ${preference.model}` : '未设置（使用服务器默认）'}{version > 0 ? `（版本 v${version}）` : ''}。对管理员在服务端显式绑定的工作流不生效。</p>
            <label htmlFor="web-llm-preference" className="web-textarea-label">选择默认模型</label>
            <select id="web-llm-preference" value={selected} onChange={event => setSelected(event.target.value)}>
              <option value="">使用服务器默认</option>
              {config.defaultModelWhitelist.map(item => (
                <option key={`${item.provider}::${item.model}`} value={`${item.provider}::${item.model}`}>{item.provider} / {item.model}</option>
              ))}
            </select>
            <div className="web-row">
              <button type="button" className="web-btn web-btn--primary" onClick={() => void save()} disabled={saving}>{saving ? '正在保存…' : '保存默认模型偏好'}</button>
              <button type="button" className="web-btn" onClick={() => void load()} disabled={saving}>重新读取</button>
            </div>
          </fieldset>
          <p className="web-panel__footnote">调用云端模型时，该工作流所需的笔记片段或复述会发送给你在服务端配置的模型供应商；用量计入你的月度 token 配额。</p>
        </>
      )}
    </section>
  );
}

export default WebLlmSettingsView;
