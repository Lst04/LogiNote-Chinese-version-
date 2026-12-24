import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiClientError } from '../../host/web/http';
import { describeAuthError, webAdapter } from './webApi';

const WEEKDAY_OPTIONS = [
  { value: 1, label: '周一' }, { value: 2, label: '周二' }, { value: 3, label: '周三' }, { value: 4, label: '周四' },
  { value: 5, label: '周五' }, { value: 6, label: '周六' }, { value: 0, label: '周日' },
];

function today(): string { return new Date().toISOString().slice(0, 10); }

interface PlanSummary {
  isComplete?: boolean;
  question?: string;
  rootTitle?: string;
  planMeta?: { summary?: string; startDate?: string; targetDate?: string; dailyStudyMinutes?: number };
  planTree?: Array<{ key?: string; title?: string; startDate?: string; dueDate?: string; outcome?: string; children?: unknown[] }>;
}

/**
 * Web plan generation: sends typed domain input to the server-side
 * `plan-generation` workflow via SSE (no provider/model/prompt/key fields), shows
 * progress/streaming output, supports cancel, and displays the parsed result.
 */
export function WebPlanGenerationView() {
  const [subject, setSubject] = useState('');
  const [expectation, setExpectation] = useState('');
  const [startingLevel, setStartingLevel] = useState<'new' | 'basic' | 'intermediate' | 'advanced'>('basic');
  const [pace, setPace] = useState<'relaxed' | 'balanced' | 'intensive'>('balanced');
  const [startDate, setStartDate] = useState(today());
  const [targetDate, setTargetDate] = useState('');
  const [deadlineMode, setDeadlineMode] = useState<'hard' | 'flexible'>('flexible');
  const [dailyStudyMinutes, setDailyStudyMinutes] = useState(60);
  const [weeklyBudgetMinutes, setWeeklyBudgetMinutes] = useState(600);
  const [preferredSessionMinutes, setPreferredSessionMinutes] = useState(45);
  const [activeWeekdays, setActiveWeekdays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [constraintNotes, setConstraintNotes] = useState('');
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState('');
  const [content, setContent] = useState('');
  const [parsed, setParsed] = useState<PlanSummary | null>(null);
  const [usage, setUsage] = useState<{ inputTokens: number; outputTokens: number; estimated: boolean; calls: number } | null>(null);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [missingReason, setMissingReason] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let active = true;
    void webAdapter.llm.config().then(config => { if (active) { setAvailable(config.available); setMissingReason(config.missingReason ?? ''); } })
      .catch(error => { if (active) { setAvailable(false); setMissingReason(describeAuthError(error).message); } });
    return () => { active = false; abortRef.current?.abort(); };
  }, []);

  const toggleWeekday = (day: number) => {
    setActiveWeekdays(current => current.includes(day) ? current.filter(item => item !== day) : [...current, day].sort((a, b) => a - b));
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (running || !subject.trim()) return;
    setRunning(true); setError(null); setContent(''); setParsed(null); setUsage(null); setNotice('正在连接模型服务…');
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const result = await webAdapter.llm.runWorkflow('plan-generation', {
        subject: subject.trim(), expectation: expectation.trim(), startingLevel, pace,
        startDate, ...(targetDate ? { targetDate } : {}), deadlineMode,
        dailyStudyMinutes, weeklyBudgetMinutes, preferredSessionMinutes, activeWeekdays,
        ...(constraintNotes.trim() ? { constraintNotes: constraintNotes.trim() } : {}),
      }, {
        signal: controller.signal,
        onChunk(chunk) {
          if (chunk.type === 'content') setContent(current => current + chunk.text);
          if (chunk.type === 'response') setParsed(chunk.result as PlanSummary);
        },
        onActivity(message) { setNotice(message); },
      });
      if (result.result) setParsed(result.result as PlanSummary);
      else if (result.content) {
        try { setParsed(JSON.parse(result.content) as PlanSummary); } catch { /* keep raw content */ }
      }
      setUsage(result.usage ?? null);
      setNotice('计划生成完成。');
    } catch (cause) {
      if (cause instanceof ApiClientError && cause.code === 'cancelled') setNotice('已取消本次计划生成。');
      else {
        const apiError = cause instanceof ApiClientError ? cause : null;
        setError({ message: apiError ? apiError.message : (cause instanceof Error ? cause.message : '计划生成失败'), code: apiError?.code });
        setNotice('');
      }
    } finally { setRunning(false); abortRef.current = null; }
  };

  const cancel = () => { abortRef.current?.abort(); };

  return (
    <section className="web-panel" aria-labelledby="web-plan-generation-title">
      <header className="web-panel__header">
        <h2 id="web-plan-generation-title">学习计划生成</h2>
        <p>填写目标与时间条件后生成结构化计划树。提示词、模型选择与 API Key 由服务端统一管理；结果仅在此预览，不会自动写入笔记。其他 AI 功能（逻辑检查、心流分析、复习导师、教材生成、Agent 等）暂未迁移，不在此提供入口。</p>
      </header>

      {available === false && (
        <div className="web-alert web-alert--error" role="alert" data-testid="plan-unavailable">
          <p>AI 功能当前不可用：{missingReason || '服务端未配置模型。'}</p>
        </div>
      )}

      <form className="web-admin-form" onSubmit={submit} aria-label="计划生成">
        <div className="web-admin-form__fields">
          <label htmlFor="plan-subject">学习目标
            <input id="plan-subject" type="text" value={subject} onChange={event => setSubject(event.target.value)} required disabled={running || available === false} placeholder="例如：三个月掌握 Rust 命令行开发" />
          </label>
          <label htmlFor="plan-expectation">期望效果
            <input id="plan-expectation" type="text" value={expectation} onChange={event => setExpectation(event.target.value)} disabled={running || available === false} placeholder="可观察、可验收的结果" />
          </label>
          <label htmlFor="plan-level">当前基础
            <select id="plan-level" value={startingLevel} onChange={event => setStartingLevel(event.target.value as typeof startingLevel)} disabled={running || available === false}>
              <option value="new">零基础或刚开始</option><option value="basic">有基础了解</option><option value="intermediate">中级水平</option><option value="advanced">高级水平</option>
            </select>
          </label>
          <label htmlFor="plan-pace">计划节奏
            <select id="plan-pace" value={pace} onChange={event => setPace(event.target.value as typeof pace)} disabled={running || available === false}>
              <option value="relaxed">轻松</option><option value="balanced">均衡</option><option value="intensive">强化</option>
            </select>
          </label>
          <label htmlFor="plan-start">开始日期
            <input id="plan-start" type="date" value={startDate} onChange={event => setStartDate(event.target.value)} required disabled={running || available === false} />
          </label>
          <label htmlFor="plan-target">目标日期（可选）
            <input id="plan-target" type="date" value={targetDate} onChange={event => setTargetDate(event.target.value)} disabled={running || available === false} />
          </label>
          <label htmlFor="plan-deadline">截止类型
            <select id="plan-deadline" value={deadlineMode} onChange={event => setDeadlineMode(event.target.value as typeof deadlineMode)} disabled={running || available === false}>
              <option value="flexible">弹性截止</option><option value="hard">硬截止</option>
            </select>
          </label>
          <label htmlFor="plan-daily">每日学习分钟
            <input id="plan-daily" type="number" min={5} max={1440} value={dailyStudyMinutes} onChange={event => setDailyStudyMinutes(Number(event.target.value))} disabled={running || available === false} />
          </label>
          <label htmlFor="plan-weekly">每周可投入分钟
            <input id="plan-weekly" type="number" min={0} max={10080} value={weeklyBudgetMinutes} onChange={event => setWeeklyBudgetMinutes(Number(event.target.value))} disabled={running || available === false} />
          </label>
          <label htmlFor="plan-session">单次专注分钟
            <input id="plan-session" type="number" min={5} max={1440} value={preferredSessionMinutes} onChange={event => setPreferredSessionMinutes(Number(event.target.value))} disabled={running || available === false} />
          </label>
        </div>
        <fieldset className="web-field-row" disabled={running || available === false}>
          <legend className="web-textarea-label">学习日</legend>
          {WEEKDAY_OPTIONS.map(day => (
            <label key={day.value} className="web-check"><input type="checkbox" checked={activeWeekdays.includes(day.value)} onChange={() => toggleWeekday(day.value)} />{day.label}</label>
          ))}
        </fieldset>
        <label htmlFor="plan-constraints">其他约束
          <input id="plan-constraints" type="text" value={constraintNotes} onChange={event => setConstraintNotes(event.target.value)} disabled={running || available === false} placeholder="例如：工作日每天最多 1 小时" />
        </label>
        <div className="web-row">
          <button type="submit" className="web-btn web-btn--primary" disabled={running || available === false || !subject.trim()}>{running ? '正在生成…' : '生成学习计划'}</button>
          {running && <button type="button" className="web-btn web-btn--danger" onClick={cancel}>取消生成</button>}
        </div>
      </form>

      {notice && <p role="status" className="web-alert" data-testid="plan-status">{notice}</p>}
      {error && <p role="alert" className="web-alert web-alert--error" data-testid="plan-error">{error.message}{error.code ? `（${error.code}）` : ''}</p>}
      {usage && (
        <p className="web-muted" data-testid="plan-usage">
          本次用量：输入 {usage.inputTokens} / 输出 {usage.outputTokens} tokens{usage.estimated ? '（估算）' : ''}，共 {usage.calls} 次模型调用。
        </p>
      )}

      {parsed && (
        <div className="web-notes__import" data-testid="plan-result">
          {!parsed.isComplete && parsed.question ? (
            <>
              <h3>模型需要补充信息</h3>
              <p>{parsed.question}</p>
            </>
          ) : (
            <>
              <h3>生成结果：{parsed.rootTitle || '未命名计划'}</h3>
              {parsed.planMeta?.summary && <p>{parsed.planMeta.summary}</p>}
              {parsed.planMeta && (
                <p className="web-muted">周期：{parsed.planMeta.startDate || '—'} → {parsed.planMeta.targetDate || '待定'}，每日 {parsed.planMeta.dailyStudyMinutes ?? '—'} 分钟</p>
              )}
              <ul>
                {(Array.isArray(parsed.planTree) ? parsed.planTree : []).map((node, index) => (
                  <li key={node.key || index}><strong>{node.title}</strong>{node.startDate || node.dueDate ? `（${node.startDate || '—'} → ${node.dueDate || '—'}）` : ''}{node.outcome ? `：${node.outcome}` : ''}</li>
                ))}
              </ul>
              <p className="web-muted">结果仅用于预览核对，尚未写入笔记；计划树写入笔记与完整编辑功能将在后续阶段接入。</p>
            </>
          )}
        </div>
      )}

      {content && !parsed && (
        <details>
          <summary className="web-textarea-label">查看流式原始输出</summary>
          <pre className="web-notes__content" style={{ whiteSpace: 'pre-wrap', maxHeight: 240, overflow: 'auto' }}>{content}</pre>
        </details>
      )}
    </section>
  );
}

export default WebPlanGenerationView;
