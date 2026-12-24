import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { CognitionChange, MasteryReadModel, ProfileReadModel } from '../../host/types';
import { describeAuthError, webAdapter } from './webApi';

/**
 * Web learning loop (Phase 8): quick-check generate/answer/evaluate, review chat + scoring,
 * explicit confirm-to-write review records/DSR + episode, cognition preview→confirm,
 * profile/mastery read models and report Blob export. No writes happen before an explicit click.
 */
export function WebLearningView() {
  const learning = webAdapter.learning;
  const cognitionApi = webAdapter.cognition;
  const [notes, setNotes] = useState<Array<{ id: string; title: string; noteType?: string; content?: string }>>([]);
  const [noteId, setNoteId] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [profile, setProfile] = useState<ProfileReadModel | null>(null);
  const [mastery, setMastery] = useState<MasteryReadModel | null>(null);
  const [reviewCount, setReviewCount] = useState(0);

  // Quick check state
  const [card, setCard] = useState<any>(null);
  const [cardError, setCardError] = useState('');
  const [answers, setAnswers] = useState<Record<string, { text?: string; optionId?: string; skipped?: boolean; assisted?: boolean }>>({});
  const [assessment, setAssessment] = useState<any>(null);
  const [wroteReview, setWroteReview] = useState(false);
  // Review chat state
  const [messages, setMessages] = useState<Array<{ role: 'user' | 'tutor'; content: string }>>([]);
  const [draft, setDraft] = useState('');
  const [scoring, setScoring] = useState<any>(null);
  const [tutorRunning, setTutorRunning] = useState(false);
  // Cognition state
  const [cognition, setCognition] = useState<any>(null);
  const [cognitionItem, setCognitionItem] = useState('');
  const [preview, setPreview] = useState<any>(null);
  const sessionMemory = useRef<{ cardId?: string; reviewId?: string; writtenIds: Record<string, boolean> }>({ writtenIds: {} });

  const selectedNote = useMemo(() => notes.find(note => note.id === noteId), [notes, noteId]);

  const refreshReadModels = useCallback(async () => {
    if (!learning) return;
    try {
      const [profileValue, masteryValue] = await Promise.all([
        learning.profileReadModel(), learning.masteryReadModel(noteId || undefined).catch(() => null),
      ]);
      setProfile(profileValue);
      if (masteryValue) setMastery(masteryValue);
    } catch (cause) { setError(describeAuthError(cause).message); }
  }, [learning, noteId]);

  const refreshCognition = useCallback(async () => {
    if (!cognitionApi) return;
    try { setCognition(await cognitionApi.state()); } catch (cause) { setError(describeAuthError(cause).message); }
  }, [cognitionApi]);

  useEffect(() => {
    void (async () => {
      try {
        const loaded = await webAdapter.vault.load();
        const list = (loaded.notes as Array<Record<string, unknown>>)
          .filter(note => typeof note.id === 'string')
          .map(note => ({ id: String(note.id), title: String(note.title || '（无标题）'), noteType: String(note.noteType || ''), content: typeof note.content === 'string' ? note.content : '' }));
        setNotes(list);
        const firstKnowledge = list.find(note => note.noteType === 'knowledge') ?? list[0];
        if (firstKnowledge) setNoteId(firstKnowledge.id);
      } catch (cause) { setError(describeAuthError(cause).message); }
    })();
  }, []);
  useEffect(() => { void refreshReadModels(); }, [refreshReadModels]);
  useEffect(() => { void refreshCognition(); }, [refreshCognition]);

  if (!learning || !cognitionApi) return <section className="web-panel"><h2>学习闭环</h2><p>当前宿主不支持学习闭环。</p></section>;

  const run = async (work: () => Promise<void>) => { setBusy(true); setError(''); try { await work(); } catch (cause) { setError(describeAuthError(cause).message); } finally { setBusy(false); } };

  const generateCard = async () => {
    if (!selectedNote) { setError('请选择知识点笔记。'); return; }
    if (selectedNote.noteType !== 'knowledge' || !String(selectedNote.content || '').trim()) { setError('请先选择有正文的知识点笔记。'); return; }
    setBusy(true); setError(''); setNotice(''); setCard(null); setAssessment(null); setWroteReview(false); setAnswers({});
    try {
      const result = await webAdapter.llm.runWorkflow('quick-check-generate', {
        noteId: selectedNote.id, noteTitle: selectedNote.title, noteContent: String(selectedNote.content).slice(0, 20000),
        targets: [{ id: 'concept', label: '概念理解', layer: 'concept', state: 'provisional' }],
        sources: [{ sourceId: `note-${selectedNote.id}`, title: selectedNote.title, text: String(selectedNote.content).slice(0, 6000) }],
        requestedSlots: ['Q1', 'Q2', 'Q3'],
      });
      const parsed = result.result as any;
      if (!parsed?.questions?.length) throw new Error('模型未返回有效简测题目。');
      sessionMemory.current.cardId = `quick-check:${Date.now()}`;
      setCard({ ...parsed, noteId: selectedNote.id, noteTitle: selectedNote.title, sources: [{ sourceId: `note-${selectedNote.id}`, title: selectedNote.title, text: String(selectedNote.content).slice(0, 6000) }] });
      setNotice('已生成简测卡片；作答并评估后需点击「确认写入」才会记录。');
    } catch (cause) { setError(describeAuthError(cause).message); } finally { setBusy(false); }
  };

  const evaluateCard = async () => {
    if (!card) return;
    setBusy(true); setError('');
    try {
      const questions = (card.questions as any[]).map(question => ({
        id: question.id, type: question.type, prompt: question.prompt, criterionIds: question.criterionIds, referenceIds: question.referenceIds,
        ...(question.options ? { options: question.options } : {}),
        answer: answers[question.id] ?? { skipped: true },
      }));
      // Derive criteria from the generated card's targets/criterion ids (fallback: single concept criterion).
      const criterionIds = [...new Set((card.questions as any[]).flatMap(question => question.criterionIds ?? []))];
      const criteria = criterionIds.length > 0
        ? criterionIds.map(id => ({ id, layer: 'concept', question: `能否解释与检验项 ${id} 相关的内容？` }))
        : [{ id: 'concept', layer: 'concept', question: '能否用自己的话解释概念？' }];
      const result = await webAdapter.llm.runWorkflow('quick-check-evaluate', {
        sessionId: sessionMemory.current.cardId, noteId: card.noteId, noteTitle: card.noteTitle,
        questions, sources: card.sources, criteria,
      });
      setAssessment(result.result);
      setNotice('评估完成（尚未写入）。确认写入后才会记录复习与 DSR。');
    } catch (cause) { setError(describeAuthError(cause).message); } finally { setBusy(false); }
  };

  const confirmQuickCheck = async () => {
    if (!card || !assessment) return;
    if (sessionMemory.current.writtenIds.quickCheck) { setNotice('本次简测已写入，无需重复确认。'); return; }
    setBusy(true); setError('');
    try {
      const unanswered = Object.values(answers).filter(answer => answer.skipped || (!answer.text?.trim() && !answer.optionId));
      const totalQuestions = card.questions.length;
      const skipped = unanswered.length >= totalQuestions;
      // Score from the server-evaluated criterion states (partial counts half; unobserved states count 0).
      const states = (assessment.questionEvaluations ?? []).flatMap((row: any) => row.criteria ?? []).map((criterion: any) => criterion.state);
      const passCount = states.filter((state: string) => state === 'pass').length;
      const partialCount = states.filter((state: string) => state === 'partial').length;
      const scoredCount = Math.max(1, states.length);
      const overallScore = skipped ? 0 : Math.max(0, Math.min(100, Math.round(((passCount + 0.5 * partialCount) / scoredCount) * 100)));
      const now = new Date().toISOString();
      const recordId = `rr-quick-${sessionMemory.current.cardId ?? Date.now()}`;
      const episodeId = `ep-quick-${sessionMemory.current.cardId ?? Date.now()}`;
      const append = await learning.appendReviewRecords({ records: [{
        id: recordId, noteId: card.noteId, occurredAt: now, kind: 'quick_check',
        payload: { rating: skipped ? undefined : 'good', overallScore, reviewedAt: now, assessment: { sessionId: sessionMemory.current.cardId, skipped, passCount } },
      }] });
      if (append.accepted.length > 0) {
        await learning.appendEpisodes({ events: [{
          id: episodeId, type: 'quick_check', occurredAt: now,
          payload: { noteId: card.noteId, sessionId: sessionMemory.current.cardId, skipped, passCount },
        }] });
      }
      sessionMemory.current.writtenIds.quickCheck = true;
      setWroteReview(true);
      setReviewCount(prev => prev + append.accepted.length);
      setNotice(append.duplicated.length ? '该简测已写入（重复提交已忽略）。' : '简测结果已写入复习记录与 DSR（新记录已排期）。');
      await refreshReadModels();
    } catch (cause) { setError(describeAuthError(cause).message); } finally { setBusy(false); }
  };

  const sendTutor = async (event?: FormEvent) => {
    event?.preventDefault();
    const text = draft.trim();
    if (!text || !selectedNote) return;
    const history = [...messages, { role: 'user' as const, content: text }];
    setMessages(history);
    setDraft('');
    setTutorRunning(true); setError('');
    try {
      const result = await webAdapter.llm.runWorkflow('review-tutor', {
        noteId: selectedNote.id, noteTitle: selectedNote.title, knowledgeContext: String(selectedNote.content || '').slice(0, 20000),
        history, projectKnowledgeNames: [selectedNote.title], hintLevel: 0,
      });
      const visible = String((result.result as any)?.content ?? result.content ?? '').replace(/\[(?:意图|检验)[:：][^\]]*\]/gu, '').trim();
      setMessages(history.concat([{ role: 'tutor', content: visible || '（导师未返回内容）' }]));
    } catch (cause) { setError(describeAuthError(cause).message); } finally { setTutorRunning(false); }
  };

  const scoreReview = async () => {
    if (!selectedNote || messages.length === 0) { setError('请先开始复习对话。'); return; }
    setBusy(true); setError('');
    try {
      const answers = messages.filter(message => message.role === 'user').map(message => ({ hintLevel: 0, targetKnowledgeNames: [selectedNote.title], answer: message.content.slice(0, 8000) }));
      const result = await webAdapter.llm.runWorkflow('review-scoring', {
        noteId: selectedNote.id, noteTitle: selectedNote.title, knowledgeContext: String(selectedNote.content || '').slice(0, 20000),
        history: messages, evidence: answers,
      });
      setScoring(result.result);
      setNotice('复习评分完成（尚未写入）。确认写入后才会记录复习记录。');
    } catch (cause) { setError(describeAuthError(cause).message); } finally { setBusy(false); }
  };

  const confirmReview = async () => {
    if (!selectedNote || !scoring) return;
    if (sessionMemory.current.writtenIds.review) { setNotice('本次复习已写入，无需重复确认。'); return; }
    setBusy(true); setError('');
    try {
      const now = new Date().toISOString();
      const rating = scoring.overallRating ?? 'good';
      const overallScore = Math.round(((scoring.accuracyScore ?? 0) * 0.35 + (scoring.completenessScore ?? 0) * 0.25 + (scoring.logicScore ?? 0) * 0.25 + (scoring.relevanceScore ?? 0) * 0.15));
      const recordId = `rr-review-${sessionMemory.current.reviewId ?? (sessionMemory.current.reviewId = String(Date.now()))}`;
      const append = await learning.appendReviewRecords({ records: [{
        id: recordId, noteId: selectedNote.id, occurredAt: now, kind: 'review_chat',
        payload: { rating, overallScore, reviewedAt: now, feedback: typeof scoring.feedback === 'string' ? scoring.feedback.slice(0, 2000) : undefined, messageCount: messages.length },
      }] });
      if (append.accepted.length > 0) {
        await learning.appendEpisodes({ events: [{
          id: `ep-review-${sessionMemory.current.reviewId}`, type: 'review_session', occurredAt: now,
          payload: { noteId: selectedNote.id, rating, overallScore, messageCount: messages.length },
        }] });
      }
      sessionMemory.current.writtenIds.review = true;
      setReviewCount(prev => prev + append.accepted.length);
      setNotice(append.duplicated.length ? '该复习记录已写入（重复提交已忽略）。' : '复习评分已写入复习记录并更新 DSR。');
      await refreshReadModels();
    } catch (cause) { setError(describeAuthError(cause).message); } finally { setBusy(false); }
  };

  const previewCognition = async () => {
    const text = cognitionItem.trim();
    if (!text) { setError('请输入要记录的认知陈述。'); return; }
    setBusy(true); setError(''); setNotice('');
    try {
      const changes: CognitionChange[] = [{ kind: 'upsert_item', item: { id: `cog-${Date.now()}`, title: selectedNote?.title ?? '认知陈述', text, kind: 'statement' } }];
      setPreview(await cognitionApi.preview(changes));
      setNotice('已生成认知变更预览（尚未写入）。确认后才会保存。');
    } catch (cause) { setError(describeAuthError(cause).message); } finally { setBusy(false); }
  };

  const confirmCognition = async () => {
    if (!preview) return;
    setBusy(true); setError(''); setNotice('');
    try {
      await cognitionApi.confirm({ candidateDigest: preview.candidateDigest, changes: preview.changes, expectedRevisions: preview.revisions });
      setPreview(null);
      setCognitionItem('');
      setNotice('认知变更已确认写入。');
      await refreshCognition();
    } catch (cause: any) {
      if ((cause as { code?: string })?.code === 'version_conflict') {
        setError('认知库已被其他操作更新，旧预览已失效。请重新生成预览后再确认。');
        // Re-preview against the current baseline so the user can confirm the same change safely.
        try { setPreview(await cognitionApi.preview(preview.changes)); } catch { /* leave stale preview cleared */ }
      } else setError(describeAuthError(cause).message);
    } finally { setBusy(false); }
  };

  const exportReport = () => {
    const report = {
      format: 'loginote-web-learning-report',
      exportedAt: new Date().toISOString(),
      timezone: profile?.timezone ?? mastery?.timezone ?? 'UTC',
      asOfDate: profile?.asOfDate ?? mastery?.asOfDate,
      profile: profile ? { derived: profile.derived, evidenceSummary: profile.evidenceSummary, profile: profile.profile } : null,
      mastery: mastery ? { summary: mastery.summary, notesMastery: mastery.notesMastery, timeline: mastery.timeline } : null,
      cognition: cognition ? { itemCount: cognition.items.length, relationCount: cognition.relations.length } : null,
      reviews: reviewCount,
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url; anchor.download = `learning-report-${profile?.asOfDate ?? 'today'}.json`;
    anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    setNotice('学习报告已导出（浏览器下载）。');
  };

  return (
    <section className="web-panel web-learning" aria-labelledby="web-learning-title">
      <h2 id="web-learning-title">学习闭环</h2>
      <p className="web-panel__lead">简测、苏格拉底式复习与复述评分、认知预览→确认写入、画像/掌握度读模型与报告导出。所有结果仅在点击确认后写入服务端。</p>
      {error && <p role="alert" className="web-alert web-alert--error" data-testid="web-learning-error">{error}</p>}
      {notice && <p role="status" className="web-alert" data-testid="web-learning-notice">{notice}</p>}
      <label htmlFor="web-learning-note">知识点笔记
        <select id="web-learning-note" value={noteId} onChange={event => setNoteId(event.target.value)} disabled={busy}>
          <option value="">请选择</option>
          {notes.filter(note => note.noteType !== 'project').map(note => <option key={note.id} value={note.id}>{note.title}</option>)}
        </select>
      </label>

      <section aria-label="简测" data-testid="web-quick-check">
        <h3>简测</h3>
        <div className="web-row">
          <button type="button" className="web-btn" disabled={busy || !noteId} onClick={() => void run(generateCard)} data-testid="web-quick-check-generate">生成简测</button>
          {card && <button type="button" className="web-btn" disabled={busy} onClick={() => void evaluateCard()} data-testid="web-quick-check-evaluate">评估作答</button>}
          {assessment && <button type="button" className="web-btn web-btn--primary" disabled={busy} onClick={() => void confirmQuickCheck()} data-testid="web-quick-check-confirm">{wroteReview ? '已写入' : '确认写入'}</button>}
        </div>
        {card && (
          <ol className="web-doc-list" aria-label="简测题目" data-testid="web-quick-check-card">
            {(card.questions as any[]).map((question, index) => (
              <li key={question.id} className="web-doc-item" data-testid="web-quick-check-question">
                <div className="web-doc-item__header"><strong>第 {index + 1} 题 · {question.type === 'choice' || question.type === 'true_false' ? '选择' : '作答'}</strong></div>
                <p>{question.prompt}</p>
                {question.options
                  ? (question.options as Array<{ id: string; text: string }>).map(option => (
                    <label key={option.id} className="web-check">
                      <input type="radio" name={`${question.id}-${option.id}`} checked={answers[question.id]?.optionId === option.id}
                        onChange={() => setAnswers(prev => ({ ...prev, [question.id]: { optionId: option.id } }))} />
                      {option.id}. {option.text}
                    </label>
                  ))
                  : <textarea aria-label={`第 ${index + 1} 题作答`} value={answers[question.id]?.text ?? ''} onChange={event => setAnswers(prev => ({ ...prev, [question.id]: { text: event.target.value } }))} rows={3} />}
              </li>
            ))}
          </ol>
        )}
        {assessment && (
          <div className="web-alert" data-testid="web-quick-check-assessment">
            <p>评价结果：{(assessment.questionEvaluations ?? []).flatMap((row: any) => row.criteria ?? []).map((criterion: any) => `${criterion.id}: ${criterion.state}`).join('；') || '未返回逐题评价'}</p>
          </div>
        )}
      </section>

      <section aria-label="复习对话" data-testid="web-review-chat">
        <h3>苏格拉底式复习</h3>
        {messages.length > 0 && (
          <ul className="web-doc-list" aria-label="复习对话">
            {messages.map((message, index) => (
              <li key={`${message.role}-${index}`} className="web-doc-item"><strong>{message.role === 'user' ? '你' : '导师'}</strong><p style={{ whiteSpace: 'pre-wrap' }}>{message.content}</p></li>
            ))}
          </ul>
        )}
        <form aria-label="回复导师" onSubmit={event => void sendTutor(event)} className="web-row">
          <input aria-label="你的回答" id="web-review-input" value={draft} onChange={event => setDraft(event.target.value)} disabled={tutorRunning || busy} placeholder="用自己的话回答导师的问题…" />
          <button type="submit" className="web-btn" disabled={tutorRunning || busy || !draft.trim()} data-testid="web-review-send">发送</button>
          <button type="button" className="web-btn" disabled={busy || messages.length === 0} onClick={() => void scoreReview()} data-testid="web-review-score">评分</button>
          {scoring && <button type="button" className="web-btn web-btn--primary" disabled={busy} onClick={() => void confirmReview()} data-testid="web-review-confirm">确认写入复习</button>}
        </form>
        {scoring && (
          <div className="web-alert" data-testid="web-review-scoring">
            <p>综合评级：{scoring.overallRating} · 准确 {scoring.accuracyScore} / 完整 {scoring.completenessScore} / 逻辑 {scoring.logicScore} / 关联 {scoring.relevanceScore}</p>
            {scoring.feedback && <p>{scoring.feedback}</p>}
          </div>
        )}
      </section>

      <section aria-label="认知库" data-testid="web-cognition">
        <h3>个人认知（预览 → 确认）</h3>
        {cognition && <p className="web-doc-meta">认知块 {cognition.items.length} · 关系 {cognition.relations.length}</p>}
        <ul className="web-doc-list">
          {(cognition?.items ?? []).slice(0, 20).map((item: any) => (
            <li key={item.id} className="web-doc-item" data-testid="web-cognition-item">
              <div className="web-doc-item__header"><strong>{item.payload?.title ?? item.id}</strong><span className="web-doc-meta">r{item.revision}</span></div>
              <p>{item.payload?.text}</p>
            </li>
          ))}
          {cognition && cognition.items.length === 0 && <li className="web-panel__footnote">还没有已确认的认知条目。撰写陈述并预览后确认写入。</li>}
        </ul>
        <textarea aria-label="认知陈述" id="web-cognition-input" value={cognitionItem} onChange={event => setCognitionItem(event.target.value)} rows={3} placeholder="例如：我理解导数是瞬时变化率…" />
        <div className="web-row">
          <button type="button" className="web-btn" disabled={busy || !cognitionItem.trim()} onClick={() => void previewCognition()} data-testid="web-cognition-preview">预览变更</button>
          {preview && <button type="button" className="web-btn web-btn--primary" disabled={busy} onClick={() => void confirmCognition()} data-testid="web-cognition-confirm">确认写入</button>}
        </div>
        {preview && (
          <div className="web-alert" data-testid="web-cognition-preview-panel">
            <p>待确认变更：{preview.changes.map((change: any) => `${change.kind}${change.item ? ` · ${change.item.text}` : ''}`).join('；')}</p>
            <p className="web-doc-meta">基线摘要 {String(preview.candidateDigest).slice(0, 12)}… · 未确认前不会写入。</p>
          </div>
        )}
      </section>

      <section aria-label="画像与掌握度" data-testid="web-read-models">
        <h3>画像与掌握度</h3>
        {profile && (
          <p className="web-doc-meta" data-testid="web-profile-read-model">本地日期 {profile.asOfDate}（{profile.timezone}） · 知识点 {profile.derived.knowledgeCount} · 今日复习 {profile.derived.reviewsToday}</p>
        )}
        {mastery && (
          <div data-testid="web-mastery-read-model">
            <p className="web-doc-meta">掌握度：未评估 {mastery.summary.bands.unassessed} · 暂定 {mastery.summary.bands.provisional} · 待复习 {mastery.summary.bands.needs_review} · 稳定 {mastery.summary.bands.stable}</p>
            <ul className="web-doc-list">
              {mastery.notesMastery.slice(0, 10).map(row => (
                <li key={row.noteId} className="web-doc-item"><strong>{row.title}</strong><span className="web-doc-meta">{row.band} · 复习 {row.reviewCount} 次</span></li>
              ))}
            </ul>
          </div>
        )}
        <div className="web-row">
          <button type="button" className="web-btn" disabled={busy} onClick={() => void refreshReadModels()} data-testid="web-read-model-refresh">刷新读模型</button>
          <button type="button" className="web-btn" disabled={busy || (!profile && !mastery)} onClick={exportReport} data-testid="web-report-export">导出学习报告</button>
        </div>
      </section>
      <p className="web-panel__footnote">未迁移的 AI 分析（如 flow-analysis）不在此开放；认知确认前不会写入任何数据。</p>
    </section>
  );
}

export default WebLearningView;
