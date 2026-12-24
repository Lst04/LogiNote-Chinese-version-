import { useCallback, useEffect, useMemo, useState, type ChangeEvent, type FormEvent } from 'react';
import type { DocumentIndexStatus, DocumentStructure, HostDocumentDto, HostDocumentStatus, RetrievalSearchItem } from '../../host/types';
import { describeAuthError, webAdapter } from './webApi';

const STATUS_LABEL: Record<HostDocumentStatus, string> = {
  uploaded: '已上传',
  queued: '排队中',
  parsing: '解析中',
  parsed: '已完成',
  failed: '解析失败',
  cancelled: '已取消',
};

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function isActive(doc: HostDocumentDto): boolean {
  return doc.status === 'uploaded' || doc.status === 'queued' || doc.status === 'parsing';
}

function errorText(error: unknown): string {
  const described = describeAuthError(error).message;
  const code = (error as { code?: string })?.code;
  if (code === 'payload_too_large') return `${described}（请检查文件大小或工作区存储配额）`;
  if (code === 'unsupported_media_type') return described;
  return described;
}

/**
 * Web 资料库工作台（Phase 5）：浏览器流式上传、解析状态/进度轮询、取消/重试、
 * 分类与项目绑定编辑、认证下载/预览、软删除。刷新页面后从服务端恢复全部状态。
 * 未迁移的资料 AI 处理入口（论证图/知识抽取/批量处理）不渲染。
 */
export function WebDocumentsView() {
  const documentsApi = webAdapter.documents;
  const [documents, setDocuments] = useState<HostDocumentDto[]>([]);
  const [projectNotes, setProjectNotes] = useState<Array<{ id: string; title: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [categoryDrafts, setCategoryDrafts] = useState<Record<string, string>>({});
  const [bindingDrafts, setBindingDrafts] = useState<Record<string, string[]>>({});
  const [indexStatuses, setIndexStatuses] = useState<Record<string, DocumentIndexStatus>>({});
  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState<RetrievalSearchItem[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [reader, setReader] = useState<{ doc: HostDocumentDto; structure: DocumentStructure; highlight?: { charStart?: number; charEnd?: number } } | null>(null);
  const [readerError, setReaderError] = useState('');

  const projectTitle = useMemo(() => new Map(projectNotes.map(note => [note.id, note.title])), [projectNotes]);

  const syncDrafts = useCallback((list: HostDocumentDto[]) => {
    setCategoryDrafts(prev => {
      const next = { ...prev };
      for (const doc of list) if (!(doc.id in next)) next[doc.id] = doc.category;
      return next;
    });
    setBindingDrafts(prev => {
      const next = { ...prev };
      for (const doc of list) if (!(doc.id in next)) next[doc.id] = [...doc.bindings];
      return next;
    });
  }, []);

  const refreshDocuments = useCallback(async (options: { silent?: boolean } = {}) => {
    if (!documentsApi) return;
    if (!options.silent) setLoading(true);
    try {
      const list = await documentsApi.list();
      setDocuments(list);
      syncDrafts(list);
      if (!options.silent) setError('');
    } catch (cause) {
      if (!options.silent) setError(errorText(cause));
    } finally {
      if (!options.silent) setLoading(false);
    }
  }, [documentsApi, syncDrafts]);

  const refreshNotes = useCallback(async () => {
    try {
      const loaded = await webAdapter.vault.load();
      const projects = (loaded.notes as Array<Record<string, unknown>>)
        .filter(note => note.noteType === 'project' && typeof note.id === 'string')
        .map(note => ({ id: String(note.id), title: String(note.title || '（无标题项目）') }))
        .sort((left, right) => left.title.localeCompare(right.title));
      setProjectNotes(projects);
    } catch { /* project binding list is optional for viewing */ }
  }, []);

  useEffect(() => { void refreshDocuments(); void refreshNotes(); }, [refreshDocuments, refreshNotes]);

  const refreshIndexStatuses = useCallback(async (list: HostDocumentDto[]) => {
    if (!documentsApi) return;
    const parsed = list.filter(doc => doc.status === 'parsed').slice(0, 50);
    const entries = await Promise.all(parsed.map(async doc => {
      try { return [doc.id, await documentsApi.indexStatus(doc.id)] as const; } catch { return null; }
    }));
    setIndexStatuses(prev => {
      const next = { ...prev };
      for (const entry of entries) if (entry) next[entry[0]] = entry[1];
      return next;
    });
  }, [documentsApi]);

  useEffect(() => { if (documents.length > 0) void refreshIndexStatuses(documents); }, [documents, refreshIndexStatuses]);

  // Keep polling index statuses while any parsed document is still indexing (or not yet indexed),
  // so the UI reaches "已索引" without requiring a manual refresh.
  const needsIndexPolling = documents.some(doc => {
    if (doc.status !== 'parsed') return false;
    const status = indexStatuses[doc.id];
    return !status || status.status === 'indexing' || status.status === 'not_indexed';
  });
  useEffect(() => {
    if (!needsIndexPolling) return undefined;
    const timer = setInterval(() => { void refreshIndexStatuses(documents); }, 1000);
    return () => clearInterval(timer);
  }, [needsIndexPolling, documents, refreshIndexStatuses]);

  // Poll while any parse is active; also recovers state after reload (server is authoritative).
  useEffect(() => {
    if (!documents.some(isActive)) return undefined;
    const timer = setInterval(() => { void refreshDocuments({ silent: true }); }, 1000);
    return () => clearInterval(timer);
  }, [documents, refreshDocuments]);

  const handleUpload = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!documentsApi) return;
    const form = event.currentTarget;
    const fileInput = form.querySelector<HTMLInputElement>('#web-doc-file');
    const titleInput = form.querySelector<HTMLInputElement>('#web-doc-title');
    const categoryInput = form.querySelector<HTMLInputElement>('#web-doc-category');
    const projectSelect = form.querySelector<HTMLSelectElement>('#web-doc-project');
    const file = fileInput?.files?.[0];
    if (!file) { setError('请选择要上传的资料文件（TXT / Markdown / PDF / DOCX / PPTX）。'); return; }
    setUploading(true); setError(''); setNotice('');
    try {
      const metadata: { title?: string; category?: string; projectNoteIds?: string[] } = {};
      if (titleInput?.value.trim()) metadata.title = titleInput.value.trim();
      if (categoryInput?.value.trim()) metadata.category = categoryInput.value.trim();
      if (projectSelect?.value) metadata.projectNoteIds = [projectSelect.value];
      const result = await documentsApi.upload(file, metadata);
      setNotice(`已上传「${result.document.title}」，后台解析中。可以关闭页面，完成后重新打开即可查看状态。`);
      if (fileInput) fileInput.value = '';
      if (titleInput) titleInput.value = '';
      await refreshDocuments({ silent: true });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setUploading(false);
    }
  };

  const saveMeta = async (doc: HostDocumentDto) => {
    if (!documentsApi) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const updated = await documentsApi.update(doc.id, {
        category: categoryDrafts[doc.id] ?? '',
        projectNoteIds: bindingDrafts[doc.id] ?? [],
      });
      setCategoryDrafts(prev => ({ ...prev, [doc.id]: updated.category }));
      setBindingDrafts(prev => ({ ...prev, [doc.id]: [...updated.bindings] }));
      setNotice(`已更新「${updated.title}」的分类与项目绑定。`);
      await refreshDocuments({ silent: true });
    } catch (cause) {
      setError(errorText(cause));
    } finally { setBusy(false); }
  };

  const runSearch = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!documentsApi) return;
    const trimmed = query.trim();
    if (!trimmed) { setSearchError('请输入检索关键词。'); return; }
    setSearching(true); setSearchError(''); setError('');
    try {
      const outcome = await documentsApi.search({ query: trimmed, scope: 'documents', limit: 10 });
      setSearchResults(outcome.results);
    } catch (cause) {
      setSearchError(errorText(cause));
      setSearchResults(null);
    } finally { setSearching(false); }
  };

  const openReader = async (docId: string, highlight?: { charStart?: number; charEnd?: number }) => {
    if (!documentsApi) return;
    setReaderError('');
    try {
      const [doc, structure] = await Promise.all([documentsApi.get(docId), documentsApi.structure(docId)]);
      setReader({ doc, structure, ...(highlight ? { highlight } : {}) });
    } catch (cause) {
      setReaderError(errorText(cause));
    }
  };

  const rebuildIndex = async (doc: HostDocumentDto) => {
    if (!documentsApi) return;
    setBusy(true); setError(''); setNotice('');
    try {
      await documentsApi.reindex(doc.id, { force: true });
      setNotice(`已提交「${doc.title}」的索引重建任务，稍后在索引状态中查看进度。`);
      await refreshIndexStatuses([doc]);
      await refreshDocuments({ silent: true });
    } catch (cause) {
      setError(errorText(cause));
    } finally { setBusy(false); }
  };

  const removeDoc = async (doc: HostDocumentDto) => {
    if (!documentsApi) return;
    if (pendingDeleteId !== doc.id) { setPendingDeleteId(doc.id); setNotice('再次点击“确认删除”以软删除该资料及其项目绑定。'); return; }
    setBusy(true); setError(''); setNotice('');
    try {
      await documentsApi.remove(doc.id);
      setPendingDeleteId(null);
      setNotice(`已删除「${doc.title}」。`);
      await refreshDocuments({ silent: true });
    } catch (cause) {
      setError(errorText(cause));
    } finally { setBusy(false); }
  };

  const retryParse = async (doc: HostDocumentDto) => {
    if (!documentsApi) return;
    setBusy(true); setError(''); setNotice('');
    try {
      await documentsApi.parse(doc.id);
      setNotice(`已重新提交「${doc.title}」的解析任务。`);
      await refreshDocuments({ silent: true });
    } catch (cause) {
      setError(errorText(cause));
    } finally { setBusy(false); }
  };

  const cancelParse = async (doc: HostDocumentDto) => {
    if (!documentsApi || !doc.parseJobId) return;
    setBusy(true); setError(''); setNotice('');
    try {
      await documentsApi.cancelJob(doc.parseJobId);
      setNotice(`正在取消「${doc.title}」的解析任务。`);
      await refreshDocuments({ silent: true });
    } catch (cause) {
      setError(errorText(cause));
    } finally { setBusy(false); }
  };

  const downloadContent = async (doc: HostDocumentDto, mode: 'download' | 'preview') => {
    if (!documentsApi) return;
    setError('');
    try {
      const blob = await documentsApi.content(doc.id, { download: mode === 'download' });
      const url = URL.createObjectURL(blob);
      if (mode === 'download') {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = doc.originalFilename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      } else {
        window.open(url, '_blank', 'noopener');
      }
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  if (!documentsApi) {
    return <section className="web-panel" aria-labelledby="web-documents-title"><h2 id="web-documents-title">资料库</h2><p>当前宿主不支持资料库。</p></section>;
  }

  return (
    <section className="web-panel web-documents" aria-labelledby="web-documents-title">
      <h2 id="web-documents-title">资料库</h2>
      <p className="web-panel__lead">上传学习资料原件（TXT / Markdown / PDF / DOCX / PPTX），服务端按内容哈希存储并由后台 Worker 解析为结构化文档。关闭页面不会中断后台解析。</p>
      {error && <p role="alert" className="web-alert web-alert--error" data-testid="web-doc-error">{error}</p>}
      {notice && <p role="status" className="web-alert" data-testid="web-doc-notice">{notice}</p>}
      {readerError && <p role="alert" className="web-alert web-alert--error">{readerError}</p>}

      <form className="web-doc-search" aria-label="检索资料" onSubmit={event => void runSearch(event)}>
        <label htmlFor="web-doc-search-query">检索资料
          <input id="web-doc-search-query" type="search" maxLength={2000} value={query} onChange={(event: ChangeEvent<HTMLInputElement>) => setQuery(event.target.value)} placeholder="输入关键词或问题，按语义与关键词混合检索" disabled={searching} />
        </label>
        <button type="submit" className="web-btn" disabled={searching}>{searching ? '检索中…' : '检索'}</button>
      </form>
      {searchError && <p role="alert" className="web-alert web-alert--error" data-testid="web-doc-search-error">{searchError}</p>}
      {searchResults && (
        <ul className="web-doc-search-results" aria-label="检索结果" data-testid="web-doc-search-results">
          {searchResults.length === 0 && <li className="web-panel__footnote">没有匹配的资料片段。请确认资料已解析并完成索引。</li>}
          {searchResults.map(item => (
            <li key={item.chunkId} data-testid="web-doc-search-result">
              <div className="web-doc-item__header">
                <strong>{item.title ?? item.documentId}</strong>
                <span className="web-doc-meta">相关度 {(item.score * 100).toFixed(1)}% · 关键词 {(item.keywordScore * 100).toFixed(0)}%</span>
              </div>
              <p className="web-doc-snippet">{item.snippet}</p>
              {item.sectionPath && <p className="web-doc-meta">{item.sectionPath}</p>}
              <button
                type="button" className="web-btn" data-testid="web-doc-search-open"
                onClick={() => void openReader(item.documentId!, { charStart: item.locator.charStart, charEnd: item.locator.charEnd })}
              >定位阅读</button>
            </li>
          ))}
        </ul>
      )}
      {reader && (
        <section className="web-doc-reader" aria-label="资料阅读" data-testid="web-doc-reader">
          <div className="web-doc-item__header">
            <strong>{reader.doc.title}</strong>
            <button type="button" className="web-btn" onClick={() => setReader(null)}>关闭阅读</button>
          </div>
          {readerError && <p role="alert" className="web-alert web-alert--error">{readerError}</p>}
          <p className="web-doc-meta">{reader.structure.sourceVersion ? `源版本 ${reader.structure.sourceVersion.slice(0, 12)}…` : ''} · {reader.structure.structure.blocks.length} 个内容块</p>
          <ol className="web-doc-reader-blocks">
            {reader.structure.structure.blocks
              .filter(block => block.kind !== 'notes')
              .slice(0, 500)
              .map(block => {
                const text = reader.structure.structure.normalizedText.slice(block.textStart, block.textEnd);
                const highlighted = reader.highlight
                  && typeof reader.highlight.charStart === 'number' && typeof reader.highlight.charEnd === 'number'
                  && block.textEnd > reader.highlight.charStart && block.textStart < reader.highlight.charEnd;
                return (
                  <li key={block.id} className={highlighted ? 'is-highlighted' : ''} data-block-id={block.id} data-highlighted={highlighted ? 'true' : 'false'}>
                    {block.kind === 'heading' ? <h4>{text}</h4> : <p>{text}</p>}
                  </li>
                );
              })}
          </ol>
        </section>
      )}

      <form className="web-doc-upload" aria-label="上传资料" onSubmit={event => void handleUpload(event)}>
        <label htmlFor="web-doc-file">选择文件
          <input id="web-doc-file" type="file" accept=".txt,.md,.markdown,.pdf,.docx,.pptx" disabled={uploading} />
        </label>
        <label htmlFor="web-doc-title">标题（可选）
          <input id="web-doc-title" type="text" maxLength={500} placeholder="默认使用文件名" disabled={uploading} />
        </label>
        <label htmlFor="web-doc-category">分类（可选）
          <input id="web-doc-category" type="text" maxLength={120} placeholder="例如：课程资料" disabled={uploading} />
        </label>
        <label htmlFor="web-doc-project">绑定项目（可选）
          <select id="web-doc-project" disabled={uploading}>
            <option value="">不绑定</option>
            {projectNotes.map(note => <option key={note.id} value={note.id}>{note.title}</option>)}
          </select>
        </label>
        <button type="submit" className="web-btn" disabled={uploading}>{uploading ? '正在上传…' : '上传资料'}</button>
      </form>

      {loading && <p role="status">正在加载资料列表…</p>}
      {!loading && documents.length === 0 && <p className="web-panel__footnote" data-testid="web-doc-empty">还没有资料，请先上传一个文件。</p>}
      <ul className="web-doc-list" aria-label="资料列表">
        {documents.map(doc => {
          const draftCategory = categoryDrafts[doc.id] ?? doc.category;
          const draftBindings = bindingDrafts[doc.id] ?? doc.bindings;
          return (
            <li key={doc.id} className="web-doc-item" data-document-id={doc.id} data-status={doc.status}>
              <div className="web-doc-item__header">
                <strong>{doc.title}</strong>
                <span className="web-doc-meta">{doc.originalFilename} · {formatSize(doc.size)} · {doc.fileType.toUpperCase()}</span>
                <span className={`web-doc-status web-doc-status--${doc.status}`} data-testid={`web-doc-status-${doc.id}`}>
                  {STATUS_LABEL[doc.status]}
                  {isActive(doc) && typeof doc.parseJobProgress === 'number' ? ` ${doc.parseJobProgress}%` : ''}
                </span>
              </div>
              {doc.error && <p className="web-doc-error" data-testid={`web-doc-error-${doc.id}`}>{doc.error}</p>}
              <p className="web-doc-meta">
                分类：{doc.category || '未分类'} · 绑定项目：{doc.bindings.length ? doc.bindings.map(id => projectTitle.get(id) ?? id).join('、') : '未绑定'}
              </p>
              {doc.status === 'parsed' && (() => {
                const status = indexStatuses[doc.id];
                return (
                  <p className="web-doc-meta" data-testid={`web-doc-index-${doc.id}`}>
                    索引：{status ? ({ not_indexed: '未索引', indexing: `索引中${typeof status.jobProgress === 'number' ? ` ${status.jobProgress}%` : ''}`, indexed: '已索引', failed: '索引失败', stale: '索引需重建' } as Record<string, string>)[status.status] : '加载中'}
                    {status?.status === 'indexed' && typeof status.chunkCount === 'number' ? `（${status.chunkCount} 个片段）` : ''}
                    {status?.error ? ` · ${status.error}` : ''}
                  </p>
                );
              })()}
              {doc.status === 'parsed' && (
                <button type="button" className="web-btn" disabled={busy} onClick={() => void rebuildIndex(doc)} data-testid={`web-doc-reindex-${doc.id}`}>重建索引</button>
              )}
              <div className="web-doc-item__actions">
                <button type="button" className="web-btn" disabled={busy} onClick={() => void downloadContent(doc, 'download')} data-testid={`web-doc-download-${doc.id}`}>下载原件</button>
                <button type="button" className="web-btn" disabled={busy} onClick={() => void downloadContent(doc, 'preview')} data-testid={`web-doc-preview-${doc.id}`}>预览</button>
                {isActive(doc) && doc.parseJobId && (
                  <button type="button" className="web-btn" disabled={busy} onClick={() => void cancelParse(doc)} data-testid={`web-doc-cancel-${doc.id}`}>取消解析</button>
                )}
                {(doc.status === 'failed' || doc.status === 'cancelled') && (
                  <button type="button" className="web-btn" disabled={busy} onClick={() => void retryParse(doc)} data-testid={`web-doc-retry-${doc.id}`}>重试解析</button>
                )}
                <button type="button" className="web-btn web-btn--danger" disabled={busy} onClick={() => void removeDoc(doc)} data-testid={`web-doc-delete-${doc.id}`}>
                  {pendingDeleteId === doc.id ? '确认删除' : '删除'}
                </button>
              </div>
              <div className="web-doc-edit">
                <label>分类
                  <input
                    id={`web-doc-category-${doc.id}`} type="text" maxLength={120} value={draftCategory}
                    onChange={(event: ChangeEvent<HTMLInputElement>) => setCategoryDrafts(prev => ({ ...prev, [doc.id]: event.target.value }))}
                  />
                </label>
                <label>绑定项目
                  <select
                    id={`web-doc-bindings-${doc.id}`} multiple size={Math.min(4, Math.max(2, projectNotes.length))}
                    value={draftBindings}
                    onChange={(event: ChangeEvent<HTMLSelectElement>) => setBindingDrafts(prev => ({ ...prev, [doc.id]: Array.from(event.target.selectedOptions, option => option.value) }))}
                  >
                    {projectNotes.map(note => <option key={note.id} value={note.id}>{note.title}</option>)}
                  </select>
                </label>
                <button type="button" className="web-btn" disabled={busy} onClick={() => void saveMeta(doc)} data-testid={`web-doc-save-${doc.id}`}>保存分类与绑定</button>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="web-panel__footnote">论证图、知识抽取、批量处理与资料语义检索将在后续阶段开放；当前仅提供原件存储、后台解析与项目管理绑定。</p>
    </section>
  );
}

export default WebDocumentsView;
