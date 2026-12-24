import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { describeAuthError, webAdapter } from './webApi';
import { WebTextbookSectionBody } from './textbookContent';

const SECTION_LABELS: Record<string, string> = {
  explanation: '讲解', boundaries: '适用边界', workedExample: '例题', practice: '练习',
  answer: '参考答案', selfCheck: '自检', summary: '小结',
};

function downloadBlob(filename: string, content: string, type: string): void {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url; anchor.download = filename; anchor.click(); anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function safeFilename(value: string): string {
  return value.replace(/[^\w\u4e00-\u9fff.-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 80) || 'textbook';
}

function sectionEntries(chapter: Record<string, unknown> | undefined): Array<[string, string]> {
  const sections = chapter && typeof chapter === 'object' ? chapter.sections as Record<string, unknown> | undefined : undefined;
  if (!sections || typeof sections !== 'object') return [];
  return Object.entries(sections).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim().length > 0);
}

function chapterMarkdown(artifact: any): string {
  const chapter = artifact?.payload?.chapter as Record<string, unknown> | undefined;
  const title = typeof chapter?.title === 'string' && chapter.title ? chapter.title : '章节';
  const lines: string[] = [`# ${title}`, ''];
  for (const [section, text] of sectionEntries(chapter)) {
    lines.push(`## ${SECTION_LABELS[section] ?? section}`, '', text.trim(), '');
  }
  return lines.join('\n').trimEnd() + '\n';
}

function bookMarkdown(artifact: any, chapters: any[]): string {
  const payload = artifact?.payload ?? {};
  const lines: string[] = [`# ${payload.title ?? '教材'}`, ''];
  const objectives = Array.isArray(payload.objectives) ? payload.objectives : [];
  if (objectives.length) {
    lines.push('## 学习目标', '');
    for (const objective of objectives) {
      const text = typeof objective === 'string' ? objective : objective?.text;
      if (typeof text === 'string' && text.trim()) lines.push(`- ${text.trim()}`);
    }
    lines.push('');
  }
  const byId = new Map(chapters.map(chapter => [chapter.id, chapter]));
  const entries = Array.isArray(payload.chapters) ? payload.chapters : [];
  for (const entry of entries) {
    const chapter = entry?.artifactId ? byId.get(entry.artifactId) : undefined;
    if (!chapter?.payload?.chapter) continue;
    lines.push(chapterMarkdown(chapter).replace(/^# /u, '## '), '');
  }
  return lines.join('\n').trimEnd() + '\n';
}

function pageMarkdown(page: any): string {
  const payload = page?.payload ?? {};
  const lines: string[] = [`# ${payload.title ?? '课程页面'}`, '', String(payload.content ?? '').trim(), ''];
  if (typeof payload.practice === 'string' && payload.practice.trim()) lines.push('## 练习', '', payload.practice.trim(), '');
  if (typeof payload.summary === 'string' && payload.summary.trim()) lines.push('## 小结', '', payload.summary.trim(), '');
  return lines.join('\n').trimEnd() + '\n';
}

function courseMarkdown(course: any): string {
  const payload = course?.payload ?? {};
  const lines: string[] = [`# ${payload.title ?? '渐进课程'}`, ''];
  const objectives = Array.isArray(payload.objectives) ? payload.objectives : [];
  if (objectives.length) {
    lines.push('## 学习目标', '');
    for (const objective of objectives) {
      const text = typeof objective === 'string' ? objective : objective?.text;
      if (typeof text === 'string' && text.trim()) lines.push(`- ${text.trim()}`);
    }
    lines.push('');
  }
  for (const page of Array.isArray(payload.pages) ? payload.pages : []) {
    lines.push(`## ${page.title ?? page.id ?? '页面'}`, '');
  }
  return lines.join('\n').trimEnd() + '\n';
}

/** Web textbook/progressive workbench: create server jobs, watch progress, preview & export read-only artifacts. */
export function WebTextbookView() {
  const textbookApi = webAdapter.textbook;
  const [notes, setNotes] = useState<Array<{ id: string; title: string }>>([]);
  const [documents, setDocuments] = useState<Array<{ id: string; title: string }>>([]);
  const [projectId, setProjectId] = useState('');
  const [sourceIds, setSourceIds] = useState<string[]>([]);
  const [jobs, setJobs] = useState<any[]>([]);
  const [artifacts, setArtifacts] = useState<any[]>([]);
  const [course, setCourse] = useState<any>(null);
  const [selectedArtifact, setSelectedArtifact] = useState<any>(null);
  const [pendingReference, setPendingReference] = useState(false);
  const [pendingArtifactId, setPendingArtifactId] = useState('');
  const [noteVersions, setNoteVersions] = useState<Record<string, number>>({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async (noteId: string) => {
    if (!textbookApi || !noteId) return;
    try {
      const [jobList, artifactList, courseValue, reference] = await Promise.all([
        textbookApi.listJobs(noteId), textbookApi.listArtifacts(noteId), textbookApi.course(noteId),
        textbookApi.referenceState ? textbookApi.referenceState(noteId).catch(() => null) : Promise.resolve(null),
      ]);
      setJobs(jobList);
      setArtifacts(artifactList);
      setCourse(courseValue);
      setPendingReference(Boolean(reference?.hasPendingReference));
      const latestBook = artifactList.filter((item: any) => item.kind === 'textbook').sort((a: any, b: any) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
      setPendingArtifactId(latestBook?.id ?? '');
      if (reference?.hasPendingReference) setNoteVersions(webAdapter.vault.versions());
    } catch (cause) {
      setError(describeAuthError(cause).message);
    }
  }, [textbookApi]);

  useEffect(() => {
    if (!textbookApi) return;
    void (async () => {
      try {
        const loaded = await webAdapter.vault.load();
        const projects = (loaded.notes as Array<Record<string, unknown>>).filter(note => note.noteType === 'project' && typeof note.id === 'string')
          .map(note => ({ id: String(note.id), title: String(note.title || '（无标题项目）') }));
        setNotes(projects);
        const docs = await webAdapter.documents?.list();
        if (docs) setDocuments(docs.filter(doc => doc.status === 'parsed').map(doc => ({ id: doc.id, title: doc.title })));
      } catch (cause) { setError(describeAuthError(cause).message); }
    })();
  }, [textbookApi]);

  // Poll while a job is active; reload recovers state from the server.
  useEffect(() => {
    if (!projectId || !textbookApi) return undefined;
    const timer = setInterval(() => { void refresh(projectId); }, 1000);
    return () => clearInterval(timer);
  }, [projectId, textbookApi, refresh]);
  useEffect(() => { if (projectId) void refresh(projectId); }, [projectId, refresh]);

  if (!textbookApi) return <section className="web-panel"><h2>教材</h2><p>当前宿主不支持教材生成。</p></section>;

  const createTextbook = async (event: FormEvent) => {
    event.preventDefault();
    if (!projectId) { setError('请选择项目笔记。'); return; }
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await textbookApi.createJob({ projectNoteId: projectId, ...(sourceIds.length ? { sourceDocumentIds: sourceIds } : {}) });
      setNotice(result.reused ? '已有教材生成任务正在进行，继续查看进度。' : '已提交教材生成任务；关闭页面后仍会继续。');
      await refresh(projectId);
    } catch (cause) { setError(describeAuthError(cause).message); } finally { setBusy(false); }
  };

  const createCourse = async (resume = false) => {
    if (!projectId) { setError('请选择项目笔记。'); return; }
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await textbookApi.createCourse({ projectNoteId: projectId, ...(sourceIds.length ? { sourceDocumentIds: sourceIds } : {}), ...(resume ? { resume: true } : {}) });
      setNotice(result.reused ? '已有渐进课程任务正在进行，继续查看进度。' : (resume ? '已提交继续生成渐进课程任务。' : '已提交渐进课程任务。'));
      await refresh(projectId);
    } catch (cause) { setError(describeAuthError(cause).message); } finally { setBusy(false); }
  };

  const stopJob = async (jobId: string) => {
    setBusy(true); setError('');
    try {
      const result = await textbookApi.stopJob(jobId);
      setNotice(result.status === 'cancelled' ? '已停止生成；已完成章节会保留。' : '已请求停止生成；已完成章节会保留。');
      await refresh(projectId);
    } catch (cause) { setError(describeAuthError(cause).message); } finally { setBusy(false); }
  };

  const openArtifact = async (id: string) => {
    try { setSelectedArtifact(await textbookApi.getArtifact(id)); } catch (cause) { setError(describeAuthError(cause).message); }
  };

  const mergePendingReference = async () => {
    if (!textbookApi?.mergeReference || !pendingArtifactId) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const expectedVersion = noteVersions[projectId];
      await textbookApi.mergeReference(pendingArtifactId, expectedVersion);
      setPendingReference(false);
      setNotice('已将生成物引用合并到项目笔记。');
      await webAdapter.vault.load();
      await refresh(projectId);
    } catch (cause) { setError(describeAuthError(cause).message); } finally { setBusy(false); }
  };

  const exportJson = (artifact: any) => {
    downloadBlob(`${artifact.kind}-${artifact.id}.json`, JSON.stringify(artifact.payload, null, 2), 'application/json');
  };

  const exportMarkdown = (artifact: any) => {
    const chapters = artifact.kind === 'textbook_chapter' ? [artifact] : artifacts.filter(item => item.kind === 'textbook_chapter');
    const markdown = artifact.kind === 'textbook_chapter' ? chapterMarkdown(artifact)
      : artifact.kind === 'textbook' ? bookMarkdown(artifact, chapters)
      : artifact.kind === 'progressive_page' ? pageMarkdown(artifact)
      : artifact.kind === 'progressive_course' ? courseMarkdown(artifact)
      : `# ${artifact.kind}\n\n\`\`\`json\n${JSON.stringify(artifact.payload, null, 2)}\n\`\`\`\n`;
    const title = artifact.kind === 'textbook_chapter' ? artifact.payload?.chapter?.title : artifact.payload?.title;
    downloadBlob(`${safeFilename(String(title || artifact.kind))}.md`, markdown, 'text/markdown;charset=utf-8');
  };

  const bookArtifacts = artifacts.filter(item => item.kind === 'textbook');
  const chapterArtifacts = artifacts.filter(item => item.kind === 'textbook_chapter');
  const activeJob = jobs.find(job => job.status === 'queued' || job.status === 'running');
  const sections = selectedArtifact?.kind === 'textbook_chapter' ? sectionEntries(selectedArtifact.payload?.chapter) : [];

  return (
    <section className="web-panel web-textbook" aria-labelledby="web-textbook-title">
      <h2 id="web-textbook-title">教材与渐进课程</h2>
      <p className="web-panel__lead">从项目笔记与已解析资料生成教材/渐进课程。任务在服务端后台执行，关闭页面不会中断；生成物只读预览并可导出 Markdown/JSON。</p>
      {error && <p role="alert" className="web-alert web-alert--error" data-testid="web-textbook-error">{error}</p>}
      {notice && <p role="status" className="web-alert" data-testid="web-textbook-notice">{notice}</p>}
      <form className="web-doc-upload" aria-label="教材生成" onSubmit={event => void createTextbook(event)}>
        <label htmlFor="web-textbook-project">项目笔记
          <select id="web-textbook-project" value={projectId} onChange={event => setProjectId(event.target.value)} disabled={busy}>
            <option value="">请选择</option>
            {notes.map(note => <option key={note.id} value={note.id}>{note.title}</option>)}
          </select>
        </label>
        <label htmlFor="web-textbook-sources">来源资料（已解析，可多选）
          <select id="web-textbook-sources" multiple size={4} value={sourceIds} onChange={event => setSourceIds(Array.from(event.target.selectedOptions, option => option.value))} disabled={busy}>
            {documents.map(doc => <option key={doc.id} value={doc.id}>{doc.title}</option>)}
          </select>
        </label>
        <button type="submit" className="web-btn" disabled={busy} data-testid="web-textbook-create">生成教材</button>
        <button type="button" className="web-btn" disabled={busy} onClick={() => void createCourse(false)} data-testid="web-progressive-create">生成渐进课程</button>
      </form>
      {activeJob && (
        <p className="web-doc-meta" data-testid="web-textbook-progress">
          生成中：{activeJob.cancelRequested ? 'cancel_requested' : activeJob.status} · {activeJob.progress}%
          <button type="button" className="web-btn" disabled={busy} onClick={() => void stopJob(activeJob.jobId)} data-testid="web-textbook-stop">停止生成</button>
        </p>
      )}
      {jobs.length > 0 && (
        <ul className="web-doc-list" aria-label="生成任务">
          {jobs.map(job => (
            <li key={job.jobId} className="web-doc-item" data-testid="web-textbook-job" data-job-status={job.cancelRequested && job.status === 'running' ? 'cancel_requested' : job.status}>
              <div className="web-doc-item__header"><strong>{job.kind === 'progressive.generate' ? '渐进课程' : '教材'}</strong><span className="web-doc-meta">{job.cancelRequested && job.status === 'running' ? 'cancel_requested' : job.status} · {job.progress}%</span></div>
              {job.error && <p className="web-doc-error">{job.error}</p>}
            </li>
          ))}
        </ul>
      )}
      {pendingReference && pendingArtifactId && (
        <div className="web-alert" role="status" data-testid="web-textbook-pending-reference">
          <p>生成物已就绪，但项目笔记在生成期间被修改，引用尚未写入（未覆盖你的编辑）。</p>
          <button type="button" className="web-btn" disabled={busy} onClick={() => void mergePendingReference()} data-testid="web-textbook-merge-reference">合并生成物引用</button>
        </div>
      )}
      {(bookArtifacts.length > 0 || chapterArtifacts.length > 0) && (
        <div aria-label="只读预览" data-testid="web-textbook-preview">
          <h3>只读预览</h3>
          <ul className="web-doc-list">
            {[...bookArtifacts, ...chapterArtifacts].map(artifact => (
              <li key={artifact.id} className="web-doc-item" data-testid="web-textbook-artifact" data-artifact-kind={artifact.kind}>
                <div className="web-doc-item__header"><strong>{artifact.kind === 'textbook' ? artifact.payload?.title ?? '教材' : '章节'}</strong></div>
                <div className="web-doc-item__actions">
                  <button type="button" className="web-btn" onClick={() => void openArtifact(artifact.id)} data-testid="web-textbook-open">阅读</button>
                  <button type="button" className="web-btn" onClick={() => exportMarkdown(artifact)} data-testid="web-textbook-export-md">导出 Markdown</button>
                  <button type="button" className="web-btn" onClick={() => exportJson(artifact)} data-testid="web-textbook-export">导出 JSON</button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {selectedArtifact && (
        <article className="web-doc-reader" data-testid="web-textbook-reader" data-artifact-kind={selectedArtifact.kind}>
          <div className="web-doc-item__header"><strong>{selectedArtifact.payload?.title ?? selectedArtifact.payload?.chapter?.title ?? selectedArtifact.kind}</strong>
            <span className="web-doc-item__actions">
              <button type="button" className="web-btn" onClick={() => exportMarkdown(selectedArtifact)} data-testid="web-textbook-reader-export-md">导出 Markdown</button>
              <button type="button" className="web-btn" onClick={() => setSelectedArtifact(null)}>关闭阅读</button>
            </span>
          </div>
          {selectedArtifact.kind === 'textbook_chapter' ? (
            sections.length > 0
              ? sections.map(([section, text]) => (
                <section key={section} data-section={section}>
                  <h4>{SECTION_LABELS[section] ?? section}</h4>
                  <WebTextbookSectionBody text={text} />
                </section>
              ))
              : <p className="web-doc-meta">该章节暂无正文。</p>
          ) : selectedArtifact.kind === 'progressive_page' ? (
            <section data-section="content">
              <WebTextbookSectionBody text={String(selectedArtifact.payload?.content ?? '')} />
            </section>
          ) : (
            <div>
              <p style={{ whiteSpace: 'pre-wrap' }}>{String(selectedArtifact.payload?.title ?? '')}</p>
              {Array.isArray(selectedArtifact.payload?.chapters) && (
                <ul className="web-doc-list">
                  {selectedArtifact.payload.chapters.map((chapter: any) => (
                    <li key={chapter.id ?? chapter.title} className="web-doc-meta">{chapter.title}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </article>
      )}
      {course && Array.isArray(course.pages) && course.pages.length > 0 && (
        <div aria-label="渐进课程" data-testid="web-progressive-course">
          <h3>渐进课程</h3>
          <p className="web-doc-meta">共 {course.pageCount} 页{course.progress ? ` · 进度页 ${course.progress.pageId ?? ''} · 已完成 ${(course.progress.completedPageIds ?? []).length} 页` : ''}</p>
          <div className="web-doc-item__actions">
            {course.course && (
              <>
                <button type="button" className="web-btn" onClick={() => exportJson(course.course)} data-testid="web-progressive-export">导出课程 JSON</button>
                <button type="button" className="web-btn" onClick={() => exportMarkdown(course.course)} data-testid="web-progressive-export-md">导出课程 Markdown</button>
              </>
            )}
          </div>
          <ul className="web-doc-list">
            {course.pages.map((page: any, index: number) => (
              <li key={page.id} className="web-doc-item" data-testid="web-progressive-page">
                <div className="web-doc-item__header"><strong>第 {index + 1} 页 · {page.payload?.title ?? ''}</strong></div>
                <div className="web-doc-item__actions">
                  <button type="button" className="web-btn" onClick={() => { setSelectedArtifact(page); void saveProgress(page.payload?.pageId ?? `main-${index + 1}`); }} data-testid="web-progressive-open">阅读</button>
                  <button type="button" className="web-btn" onClick={() => exportJson(page)} data-testid="web-progressive-page-export">导出 JSON</button>
                  <button type="button" className="web-btn" onClick={() => exportMarkdown(page)} data-testid="web-progressive-page-export-md">导出 Markdown</button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      <p className="web-panel__footnote">联网证据读取、交互图、H5P/S2 场景与未迁移 AI 分析入口不在 Web 端开放。Mermaid 图示在浏览器内渲染，渲染失败仅显示源码。</p>
    </section>
  );

  async function saveProgress(pageId: string): Promise<void> {
    try {
      const existing = course?.progress?.completedPageIds;
      const completedPageIds = Array.from(new Set([...(Array.isArray(existing) ? existing.filter((id: unknown): id is string => typeof id === 'string') : []), pageId]));
      const progress = { version: 1 as const, pageId, completedPageIds, updatedAt: new Date().toISOString() };
      await webAdapter.vault.savePersonalState([{ noteId: projectId, fields: { progressiveProgress: progress } }]);
    } catch { /* best effort; reading works regardless */ }
  }
}

export default WebTextbookView;
