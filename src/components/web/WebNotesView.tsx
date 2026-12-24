import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactElement } from 'react';
import type { VaultAdapter, VaultDeltaInput, VaultImportPreview, VaultImportRestoreResult } from '../../host/types';
import { MAX_NOTE_BACKUP_BYTES, parseNoteJsonBackup } from '../../../packages/core/src/noteJsonBackup';
import { describeAuthError, webAdapter } from './webApi';
import { ApiClientError } from '../../host/web/http';

const CHANNEL_NAME = 'loginote-vault';
const AUTOSAVE_DELAY_MS = 800;

type NoteRecord = Record<string, any> & { id: string; version: number };

interface DraftState {
  title: string;
  content: string;
}

function newNoteId(prefix: string): string {
  const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
  return `${prefix}-${random}`;
}

function nowIso(): string { return new Date().toISOString(); }

function isConflict(error: unknown): error is ApiClientError {
  return error instanceof ApiClientError && error.code === 'version_conflict';
}

function stripVersion(note: Record<string, unknown>): Record<string, unknown> {
  const { version: _version, ...rest } = note;
  return rest;
}

function TreeList({ notes, selectedId, onSelect }: { notes: NoteRecord[]; selectedId: string | null; onSelect(id: string): void }) {
  const children = useMemo(() => {
    const map = new Map<string | null, NoteRecord[]>();
    const ids = new Set(notes.map(note => note.id));
    for (const note of notes) {
      const parent = typeof note.parentId === 'string' && ids.has(note.parentId) && note.parentId !== note.id ? note.parentId : null;
      if (!map.has(parent)) map.set(parent, []);
      map.get(parent)!.push(note);
    }
    const sort = (list: NoteRecord[]) => list.sort((a, b) => (a.noteType === b.noteType ? String(a.title).localeCompare(String(b.title)) : a.noteType === 'project' ? -1 : 1));
    for (const list of map.values()) sort(list);
    return map;
  }, [notes]);
  const renderList = (parent: string | null, depth: number): ReactElement[] => {
    const rows: ReactElement[] = [];
    for (const note of children.get(parent) || []) {
      rows.push(
        <li key={note.id}>
          <button type="button" className={`web-note-tree__item ${selectedId === note.id ? 'is-selected' : ''}`} style={{ paddingLeft: 10 + depth * 14 }}
            data-note-id={note.id} onClick={() => onSelect(note.id)}>
            <span className={`web-note-tree__badge ${note.noteType === 'project' ? 'is-project' : ''}`}>{note.noteType === 'project' ? '项目' : '知识'}</span>
            <span className="web-note-tree__title">{note.title || '（无标题）'}</span>
            {note.pinned && <span title="已置顶" aria-label="已置顶">★</span>}
            {note.isFavorite && <span title="已收藏" aria-label="已收藏">♥</span>}
          </button>
          {renderList(note.id, depth + 1)}
        </li>,
      );
    }
    return rows;
  };
  return <ul className="web-note-tree" aria-label="笔记列表">{renderList(null, 0)}</ul>;
}

export function WebNotesView() {
  const vault = webAdapter.vault;
  const [notes, setNotes] = useState<NoteRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftState>({ title: '', content: '' });
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [conflict, setConflict] = useState<{ noteId: string; title: string; updatedAt?: string; remote?: NoteRecord | null; localDraft: DraftState; message: string; deleted?: boolean } | null>(null);
  const [pausedNoteIds, setPausedNoteIds] = useState<Set<string>>(new Set());
  const [deletedNoteIds, setDeletedNoteIds] = useState<Set<string>>(new Set());
  const [refreshing, setRefreshing] = useState(false);
  const [staleNotice, setStaleNotice] = useState(false);
  const [pendingSwitchId, setPendingSwitchId] = useState<string | null>(null);
  const [taskState, setTaskState] = useState<{ running: boolean; notice: string; error: string; tasks: string[]; usage: { inputTokens: number; outputTokens: number; estimated: boolean; calls: number } | null }>({ running: false, notice: '', error: '', tasks: [], usage: null });
  const [aiAvailable, setAiAvailable] = useState<boolean | null>(null);
  const taskAbortRef = useRef<AbortController | null>(null);
  const [readAnchor, setReadAnchor] = useState('');
  const [readScroll, setReadScroll] = useState('');
  const [importState, setImportState] = useState<{
    fileName: string; notes: NoteRecord[]; preview: VaultImportPreview | null; mode: 'missing' | 'replace'; busy: boolean;
  } | null>(null);
  const [importMessage, setImportMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const tabId = useMemo(() => newNoteId('tab'), []);
  const channel = useRef<BroadcastChannel | null>(null);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const draftRef = useRef(draft); draftRef.current = draft;
  const selectedRef = useRef<string | null>(null); selectedRef.current = selectedId;
  const conflictRef = useRef<typeof conflict>(null); conflictRef.current = conflict;
  const pausedRef = useRef(pausedNoteIds); pausedRef.current = pausedNoteIds;
  const notesRef = useRef<NoteRecord[]>(notes); notesRef.current = notes;
  /**
   * Acknowledged server baseline the current editor draft is based on (note + version at open/last save/reload).
   * Saves always build `before`/`baseVersions` from this baseline, never from a refreshed list row, so a
   * background refresh can never silently adopt another tab's version and overwrite its edit.
   */
  const draftBaseRef = useRef<NoteRecord | null>(null);

  // While a remote delete is pending resolution, keep rendering the draft's baseline note so the editor (and draft text) stays visible.
  const selected = notes.find(note => note.id === selectedId)
    ?? (draftBaseRef.current && draftBaseRef.current.id === selectedId && pausedNoteIds.has(selectedId) ? draftBaseRef.current : null);

  const refreshNotes = useCallback(async (options: { silent?: boolean; keepDraft?: boolean } = {}) => {
    if (!options.silent) { setLoading(true); setLoadError(''); }
    else setRefreshing(true);
    try {
      const loaded = await vault.load();
      const next = loaded.notes as NoteRecord[];
      notesRef.current = next;
      setNotes(next);
      const sel = selectedRef.current;
      if (sel && !next.some(note => note.id === sel)) {
        if (dirtyRef.current) {
          // Remote delete while editing: never discard the local draft silently; pause autosave and open the dialog.
          setPausedNoteIds(prev => new Set(prev).add(sel));
          setDeletedNoteIds(prev => new Set(prev).add(sel));
          setConflict(prev => prev && prev.noteId === sel ? prev : {
            noteId: sel, title: '笔记已被其他窗口删除', localDraft: { ...draftRef.current },
            message: '笔记已在其他窗口被删除。本地草稿仍保留，可复制或另存为副本。', deleted: true,
          });
        } else {
          setSelectedId(null); setDirty(false); draftBaseRef.current = null;
        }
      } else if (sel && !dirtyRef.current) {
        // Clean editor: silently adopt the refreshed server version (drafts with unsaved edits are never overwritten).
        const current = next.find(note => note.id === sel);
        if (current) {
          draftBaseRef.current = current;
          setDraft({ title: String(current.title ?? ''), content: String(current.content ?? '') });
          setReadAnchor(String(current.textbookReadingState?.blockAnchor ?? ''));
          setReadScroll(current.textbookReadingState?.scrollTop !== undefined ? String(current.textbookReadingState.scrollTop) : '');
        }
      } else if (sel && dirtyRef.current) {
        // Dirty editor: the refreshed list row may carry a newer server version, but the edit baseline stays fixed
        // so the next save is checked against the version the draft was actually based on (→ 409 on remote change).
        const refreshed = next.find(note => note.id === sel);
        const baseline = draftBaseRef.current;
        if (refreshed && baseline && refreshed.version > baseline.version) setStaleNotice(true);
      }
    } catch (error) {
      if (!options.silent) setLoadError(describeAuthError(error).message);
      else setSaveMessage({ text: `同步最新笔记失败：${describeAuthError(error).message}`, error: true });
    } finally { setLoading(false); setRefreshing(false); }
  }, [vault]);

  useEffect(() => { void refreshNotes(); }, [refreshNotes]);
  useEffect(() => {
    let active = true;
    void webAdapter.llm.config().then(config => { if (active && webAdapter.hasCapability('ai:study-task-generation')) setAiAvailable(config.available); })
      .catch(() => { if (active) setAiAvailable(false); });
    return () => { active = false; taskAbortRef.current?.abort(); };
  }, []);

  // Cross-tab notifications (BroadcastChannel) and cross-device focus/visibility refresh.
  useEffect(() => {
    let active = true;
    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel(CHANNEL_NAME);
      channel.current = bc;
      bc.onmessage = (event: MessageEvent) => {
        const data = event.data as { type?: string; tabId?: string; noteIds?: string[] } | null;
        if (!active || !data || data.type !== 'changed' || data.tabId === tabId) return;
        const changed = new Set(data.noteIds || []);
        const sel = selectedRef.current;
        // Dirty editor: never silently pause/drop. Keep the draft and let the next save hit the server 409
        // (which opens the conflict dialog with reload / save-copy / keep-draft). Note list is refreshed without touching the draft.
        void refreshNotes({ silent: true, keepDraft: true });
        if (sel && dirtyRef.current && (changed.size === 0 || changed.has(sel))) {
          setStaleNotice(true);
        }
      };
    }
    const onFocus = () => {
      if (document.visibilityState === 'hidden') return;
      if (dirtyRef.current) return; // Never drop a local draft on focus refresh.
      void refreshNotes({ silent: true });
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      active = false;
      channel.current?.close(); channel.current = null;
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [refreshNotes, tabId]);

  const broadcastChanged = useCallback((noteIds: string[]) => {
    try { channel.current?.postMessage({ type: 'changed', tabId, noteIds }); } catch { /* channel closed */ }
  }, [tabId]);

  const openNote = (id: string) => {
    const note = notesRef.current.find(item => item.id === id);
    if (!note) return;
    draftBaseRef.current = note;
    setSelectedId(id);
    setDraft({ title: String(note.title ?? ''), content: String(note.content ?? '') });
    setDirty(false);
    setStaleNotice(false);
    setConflict(null);
    setDeletedNoteIds(prev => { if (!prev.has(id)) return prev; const next = new Set(prev); next.delete(id); return next; });
    setSaveMessage(null);
    setReadAnchor(String(note.textbookReadingState?.blockAnchor ?? ''));
    setReadScroll(note.textbookReadingState?.scrollTop !== undefined ? String(note.textbookReadingState.scrollTop) : '');
    taskAbortRef.current?.abort();
    setTaskState({ running: false, notice: '', error: '', tasks: [], usage: null });
  };

  const selectNote = (id: string) => {
    if (id === selectedRef.current) return;
    // Never discard unsaved edits silently: ask the user to save (or explicitly discard) before switching.
    if (dirtyRef.current && selectedRef.current) { setPendingSwitchId(id); return; }
    openNote(id);
  };

  const confirmSwitchSave = async () => {
    const target = pendingSwitchId;
    if (!target) return;
    const saved = await flushSave();
    if (!saved) {
      // Save failed (e.g. 409 conflict): keep the current note selected so the editor/dialog stays on the affected draft.
      setPendingSwitchId(null);
      return;
    }
    setPendingSwitchId(null);
    openNote(target);
  };

  const confirmSwitchDiscard = () => {
    const target = pendingSwitchId;
    setPendingSwitchId(null);
    if (target) openNote(target);
  };

  const applyLocalNote = (id: string, patch: Partial<NoteRecord>) => {
    setNotes(list => list.map(note => note.id === id ? { ...note, ...patch } : note));
  };

  /** Keeps the editor's acknowledged baseline in sync with a write this tab just committed (personal state, reading position). */
  const updateDraftBaseline = (id: string, patch: Partial<NoteRecord>) => {
    if (draftBaseRef.current && draftBaseRef.current.id === id) draftBaseRef.current = { ...draftBaseRef.current, ...patch };
  };

  const clearPaused = (id: string) => {
    setPausedNoteIds(prev => { if (!prev.has(id)) return prev; const next = new Set(prev); next.delete(id); return next; });
    setDeletedNoteIds(prev => { if (!prev.has(id)) return prev; const next = new Set(prev); next.delete(id); return next; });
  };

  const saveNote = useCallback(async (noteId: string, useDraft: DraftState, options: { asCopy?: boolean } = {}): Promise<boolean> => {
    // The delta must be checked against the acknowledged baseline this draft was based on — never against a
    // potentially newer background-refreshed list row (that would silently overwrite another tab's edit).
    const baselineFromRef = draftBaseRef.current && draftBaseRef.current.id === noteId ? draftBaseRef.current : null;
    const current = baselineFromRef ?? notesRef.current.find(note => note.id === noteId);
    if (!current) return false;
    if (options.asCopy) {
      const id = newNoteId(current.noteType === 'project' ? 'project' : 'knowledge');
      const stamp = nowIso();
      const copy: NoteRecord = {
        ...(stripVersion(current) as Record<string, any>), id, title: `${useDraft.title}（副本）`, content: useDraft.content, updatedAt: stamp, createdAt: stamp,
        tags: Array.isArray(current.tags) ? current.tags : [], links: [], backlinks: [], dueDates: [], version: 0,
      };
      delete copy.parentId;
      const delta: VaultDeltaInput = { baseVersions: { [id]: null }, upserts: [{ note: copy as unknown as Record<string, unknown>, before: null }], removed: [] };
      try {
        const result = await vault.saveDelta(delta);
        const version = result.applied.upserts.find(entry => entry.id === id)?.version ?? 1;
        const created: NoteRecord = { ...copy, version };
        setNotes(list => [...list, created]);
        draftBaseRef.current = created;
        setSelectedId(id);
        setDraft({ title: created.title, content: created.content });
        setDirty(false);
        setStaleNotice(false);
        clearPaused(noteId);
        setSaveMessage({ text: '已另存为副本。' });
        broadcastChanged([id]);
        // Refresh the tree (e.g. pick up the original note's remote version) without touching the new copy's draft.
        window.setTimeout(() => { void refreshNotes({ silent: true, keepDraft: true }); }, 0);
        return true;
      } catch (error) {
        setSaveMessage({ text: `另存副本失败：${describeAuthError(error).message}`, error: true });
        return false;
      }
    }
    const stamp = nowIso();
    const next: NoteRecord = { ...current, title: useDraft.title, content: useDraft.content, updatedAt: stamp };
    const delta: VaultDeltaInput = {
      baseVersions: { [noteId]: typeof current.version === 'number' && current.version > 0 ? current.version : null },
      upserts: [{ note: next as unknown as Record<string, unknown>, before: current as unknown as Record<string, unknown> }],
      removed: [],
    };
    setSaving(true);
    try {
      const result = await vault.saveDelta(delta);
      const version = result.applied.upserts.find(entry => entry.id === noteId)?.version ?? current.version + 1;
      applyLocalNote(noteId, { title: next.title, content: next.content, updatedAt: stamp, version });
      // New acknowledged baseline = what the server just accepted.
      if (draftBaseRef.current?.id === noteId) draftBaseRef.current = { ...next, version };
      clearPaused(noteId);
      setConflict(prev => prev && prev.noteId === noteId ? null : prev);
      setDirty(false);
      setStaleNotice(false);
      setSaveMessage({ text: '已保存' });
      broadcastChanged([noteId]);
      return true;
    } catch (error) {
      if (isConflict(error)) {
        const conflicts = ((error.details as { conflicts?: Array<{ id: string; currentVersion: number | null }> })?.conflicts) ?? [];
        const remoteVersion = conflicts.find(entry => entry.id === noteId)?.currentVersion ?? null;
        // Pause autosave for the conflicted note and show the conflict dialog; keep local draft in memory.
        setPausedNoteIds(prev => new Set(prev).add(noteId));
        setConflict({ noteId, title: remoteVersion !== null ? `当前版本 v${remoteVersion}` : '笔记已变化', updatedAt: stamp, localDraft: { ...useDraft }, message: error.message });
        setSaveMessage({ text: '保存冲突：该笔记已被其他窗口更新，自动保存已暂停。', error: true });
      } else {
        setSaveMessage({ text: `保存失败：${describeAuthError(error).message}`, error: true });
      }
      return false;
    } finally { setSaving(false); }
  }, [vault, broadcastChanged]);

  // Debounced autosave for the selected note.
  useEffect(() => {
    if (!dirty || !selectedId || saving || conflictRef.current) return;
    if (pausedNoteIds.has(selectedId)) return;
    const noteId = selectedId;
    const pending = draft;
    const timer = setTimeout(() => {
      if (!dirtyRef.current) return;
      void saveNote(noteId, pending);
    }, AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [dirty, draft, selectedId, saving, pausedNoteIds, saveNote]);

  function flushSave(): Promise<boolean> {
    const noteId = selectedRef.current;
    if (!dirtyRef.current || !noteId) return Promise.resolve(false);
    // Explicit save re-attempts even when paused: it either succeeds or re-opens the conflict dialog.
    if (pausedRef.current.has(noteId)) clearPaused(noteId);
    return saveNote(noteId, draftRef.current);
  }

  const createNote = async (noteType: 'project' | 'knowledge') => {
    const stamp = nowIso();
    const id = newNoteId(noteType === 'project' ? 'project' : 'knowledge');
    const selectedNote = notesRef.current.find(note => note.id === selectedId);
    // New knowledge notes nest under the selected project (or the selected note's project); projects stay top-level.
    const parentId = noteType === 'knowledge' && selectedNote
      ? (selectedNote.noteType === 'project' ? selectedNote.id : (typeof selectedNote.parentId === 'string' ? selectedNote.parentId : undefined))
      : undefined;
    const note: NoteRecord = {
      id, title: noteType === 'project' ? '新项目' : '新知识笔记', content: '', noteType,
      ...(parentId ? { parentId } : {}),
      tags: [], links: [], backlinks: [], dueDates: [], createdAt: stamp, updatedAt: stamp, version: 0,
    };
    const delta: VaultDeltaInput = { baseVersions: { [id]: null }, upserts: [{ note: note as unknown as Record<string, unknown>, before: null }], removed: [] };
    setSaving(true); setSaveMessage(null);
    try {
      const result = await vault.saveDelta(delta);
      const version = result.applied.upserts.find(entry => entry.id === id)?.version ?? 1;
      const created: NoteRecord = { ...note, version };
      setNotes(list => [...list, created]);
      draftBaseRef.current = created;
      setSelectedId(id);
      setDraft({ title: created.title, content: created.content });
      setDirty(false);
      setStaleNotice(false);
      setSaveMessage({ text: '已创建' });
      broadcastChanged([id]);
    } catch (error) {
      setSaveMessage({ text: `创建失败：${describeAuthError(error).message}`, error: true });
    } finally { setSaving(false); }
  };

  const deleteSelected = async () => {
    if (!selected) return;
    const base = draftBaseRef.current && draftBaseRef.current.id === selected.id ? draftBaseRef.current : selected;
    setSaving(true); setSaveMessage(null);
    try {
      const delta: VaultDeltaInput = {
        baseVersions: { [base.id]: base.version },
        upserts: [],
        removed: [{ id: base.id, before: stripVersion(base) }],
      };
      await vault.saveDelta(delta);
      setNotes(list => list.filter(note => note.id !== base.id));
      draftBaseRef.current = null;
      setSelectedId(null); setDirty(false); clearPaused(base.id);
      setSaveMessage({ text: '已删除' });
      broadcastChanged([selected.id]);
      await refreshNotes({ silent: true });
    } catch (error) {
      if (isConflict(error)) {
        setSaveMessage({ text: '删除冲突：笔记已被其他窗口更新，请重新加载后再删除。', error: true });
      } else setSaveMessage({ text: `删除失败：${describeAuthError(error).message}`, error: true });
    } finally { setSaving(false); }
  };

  const resolveReload = async (noteIdArg?: string) => {
    const noteId = noteIdArg ?? conflict?.noteId;
    if (!noteId) return;
    setRefreshing(true);
    try {
      // Fetch the latest server version directly (the conflict draft remains in the dialog until we swap it out).
      const loaded = await vault.load();
      const next = loaded.notes as NoteRecord[];
      notesRef.current = next;
      setNotes(next);
      const remote = next.find(note => note.id === noteId) ?? null;
      clearPaused(noteId);
      setConflict(prev => prev && prev.noteId === noteId ? null : prev);
      if (remote) {
        draftBaseRef.current = remote;
        setSelectedId(noteId);
        setDraft({ title: String(remote.title ?? ''), content: String(remote.content ?? '') });
        setReadAnchor(String(remote.textbookReadingState?.blockAnchor ?? ''));
        setReadScroll(remote.textbookReadingState?.scrollTop !== undefined ? String(remote.textbookReadingState.scrollTop) : '');
        setDirty(false);
        setStaleNotice(false);
        setSaveMessage({ text: '已重新加载最新版本；冲突前的草稿文本保留在对话记录中供复制。' });
      } else {
        draftBaseRef.current = null;
        setSelectedId(null); setDirty(false); setStaleNotice(false);
        setSaveMessage({ text: '该笔记已被其他窗口删除。', error: true });
      }
    } catch (error) {
      setSaveMessage({ text: `重新加载失败：${describeAuthError(error).message}`, error: true });
    } finally { setRefreshing(false); }
  };

  const resolveSaveCopy = async (noteIdArg?: string, draftArg?: DraftState) => {
    const noteId = noteIdArg ?? conflict?.noteId;
    const localDraft = draftArg ?? conflict?.localDraft;
    if (!noteId || !localDraft) return;
    const saved = await saveNote(noteId, localDraft, { asCopy: true });
    if (saved) setConflict(prev => prev && prev.noteId === noteId ? null : prev);
  };

  const resolveKeepDraft = () => {
    if (!conflict) return;
    // Dismiss the dialog but keep the draft, and keep autosave paused for this note.
    // A persistent inline banner offers reload / save-copy / retry-save / discard so the user can resolve without reloading the page.
    const noteId = conflict.noteId;
    setPausedNoteIds(prev => new Set(prev).add(noteId));
    setConflict(null);
    setSaveMessage({ text: conflict.deleted ? '已保留本地草稿；笔记已被其他窗口删除，可另存为副本。' : '已保留本地草稿（自动保存保持暂停）。可使用上方提示重新加载、另存为副本或重试保存。', error: true });
  };

  const retryPausedSave = async () => {
    const noteId = selectedRef.current;
    if (!noteId) return;
    clearPaused(noteId);
    // Re-attempt the delta against the original baseline: succeeds if the remote changed back, else re-opens the 409 dialog.
    await saveNote(noteId, draftRef.current);
  };

  const discardDraft = async () => {
    const noteId = selectedRef.current;
    if (!noteId) return;
    clearPaused(noteId);
    setConflict(prev => prev && prev.noteId === noteId ? null : prev);
    try {
      const loaded = await vault.load();
      const next = loaded.notes as NoteRecord[];
      notesRef.current = next; setNotes(next);
      const remote = next.find(note => note.id === noteId) ?? null;
      if (remote) {
        draftBaseRef.current = remote;
        setDraft({ title: String(remote.title ?? ''), content: String(remote.content ?? '') });
        setReadAnchor(String(remote.textbookReadingState?.blockAnchor ?? ''));
        setReadScroll(remote.textbookReadingState?.scrollTop !== undefined ? String(remote.textbookReadingState.scrollTop) : '');
      } else {
        draftBaseRef.current = null;
        setSelectedId(null);
      }
      setDirty(false); setStaleNotice(false); setSaveMessage(null);
    } catch (error) {
      setSaveMessage({ text: `重新加载失败：${describeAuthError(error).message}`, error: true });
    }
  };

  const togglePersonal = async (field: 'pinned' | 'isFavorite', value: boolean) => {
    if (!selected) return;
    const noteId = selected.id;
    const baseVersion = draftBaseRef.current && draftBaseRef.current.id === noteId ? draftBaseRef.current.version : selected.version;
    // Optimistic UI so the toggle is immediately responsive; rolled back on failure.
    applyLocalNote(noteId, { [field]: value });
    try {
      const result = await vault.savePersonalState([{ noteId, fields: { [field]: value }, expectedVersion: baseVersion }]);
      const version = result.versions.find(entry => entry.noteId === noteId)?.version ?? baseVersion + 1;
      applyLocalNote(noteId, { [field]: value, version });
      // Personal-state writes bump notes.version server-side; the editor baseline must adopt it (keeping any unsaved draft).
      updateDraftBaseline(noteId, { [field]: value, version });
      broadcastChanged([noteId]);
    } catch (error) {
      applyLocalNote(noteId, { [field]: !value });
      if (isConflict(error)) setSaveMessage({ text: '个人状态冲突：笔记已被其他窗口更新，请重新加载。', error: true });
      else setSaveMessage({ text: `个人状态保存失败：${describeAuthError(error).message}`, error: true });
    }
  };

  const setColor = async (color: string) => {
    if (!selected) return;
    const noteId = selected.id;
    const baseVersion = draftBaseRef.current && draftBaseRef.current.id === noteId ? draftBaseRef.current.version : selected.version;
    try {
      const result = await vault.savePersonalState([{ noteId, fields: { color: color || null }, expectedVersion: baseVersion }]);
      const version = result.versions.find(entry => entry.noteId === noteId)?.version ?? baseVersion + 1;
      applyLocalNote(noteId, { color: color || undefined, version });
      updateDraftBaseline(noteId, { color: color || undefined, version });
      broadcastChanged([noteId]);
    } catch (error) {
      setSaveMessage({ text: `颜色保存失败：${describeAuthError(error).message}`, error: true });
    }
  };

  const saveReadingPosition = async () => {
    if (!selected || selected.noteType !== 'project') return;
    const revisionId = selected.textbook?.revisionId;
    if (typeof revisionId !== 'string') { setSaveMessage({ text: '该项目尚未关联教材，无法保存阅读进度。', error: true }); return; }
    const scroll = readScroll.trim() === '' ? undefined : Number(readScroll);
    if (scroll !== undefined && (!Number.isFinite(scroll) || scroll < 0)) { setSaveMessage({ text: '阅读位置滚动值无效。', error: true }); return; }
    try {
      const noteId = selected.id;
      const state = { revisionId, lastReadAt: nowIso(), ...(readAnchor.trim() ? { blockAnchor: readAnchor.trim() } : {}), ...(scroll !== undefined ? { scrollTop: scroll } : {}) };
      const result = await vault.saveReadingPositions([{ noteId, state }]);
      const version = result.versions.find(entry => entry.noteId === noteId)?.version ?? selected.version + 1;
      applyLocalNote(noteId, { textbookReadingState: state, version });
      updateDraftBaseline(noteId, { textbookReadingState: state, version });
      broadcastChanged([noteId]);
      setSaveMessage({ text: '阅读进度已保存' });
    } catch (error) {
      if (isConflict(error)) setSaveMessage({ text: '阅读进度冲突：教材修订已变化，请重新加载。', error: true });
      else setSaveMessage({ text: `阅读进度保存失败：${describeAuthError(error).message}`, error: true });
    }
  };

  const generateStudyTasks = async () => {
    if (!selected || taskState.running) return;
    if (dirtyRef.current) { const saved = await flushSave(); if (!saved) return; }
    const noteId = selectedRef.current;
    if (!noteId) return;
    const controller = new AbortController();
    taskAbortRef.current = controller;
    setTaskState({ running: true, notice: '正在生成学习任务…', error: '', tasks: [], usage: null });
    try {
      // Only typed domain input crosses the wire; prompt, model selection and keys stay server-side.
      const result = await webAdapter.llm.runWorkflow('study-task-generation', { noteId }, {
        signal: controller.signal,
        onChunk(chunk) { if (chunk.type === 'content') setTaskState(current => ({ ...current, notice: current.notice === '正在生成学习任务…' ? '模型正在输出…' : current.notice })); },
        onActivity() { /* progress phase only */ },
      });
      const tasks = Array.isArray((result.result as { tasks?: unknown })?.tasks)
        ? ((result.result as { tasks: unknown[] }).tasks).map(item => String(item).trim()).filter(Boolean)
        : [];
      if (tasks.length === 0) setTaskState({ running: false, notice: '', error: '模型未返回有效任务，请重试。', tasks: [], usage: result.usage ?? null });
      else setTaskState({ running: false, notice: `已生成 ${tasks.length} 条学习任务（尚未写入笔记）。`, error: '', tasks, usage: result.usage ?? null });
    } catch (cause) {
      if (cause instanceof ApiClientError && cause.code === 'cancelled') setTaskState(current => ({ ...current, running: false, notice: '已取消本次任务生成。' }));
      else setTaskState(current => ({ ...current, running: false, notice: '', error: describeAuthError(cause).message }));
    } finally { taskAbortRef.current = null; }
  };

  const appendGeneratedTasks = async () => {
    if (!selected || taskState.tasks.length === 0 || dirtyRef.current) return;
    const list = taskState.tasks.map(task => `- [ ] ${task}`).join('\n');
    const updatedContent = `${list}\n\n${draftRef.current.content}`;
    setDraft(current => ({ ...current, content: updatedContent }));
    setDirty(true);
    // Persist through the normal delta path (baseVersions from draftBaseRef); keep generated block marker like desktop.
    const noteId = selected.id;
    const base = draftBaseRef.current && draftBaseRef.current.id === noteId ? draftBaseRef.current : selected;
    const stamp = nowIso();
    const next: NoteRecord = {
      ...base, content: updatedContent, updatedAt: stamp,
      generatedContentBlocks: [...(Array.isArray(base.generatedContentBlocks) ? base.generatedContentBlocks : []), list],
    };
    setSaving(true);
    try {
      const delta: VaultDeltaInput = {
        baseVersions: { [noteId]: base.version },
        upserts: [{ note: next as unknown as Record<string, unknown>, before: base as unknown as Record<string, unknown> }],
        removed: [],
      };
      const result = await vault.saveDelta(delta);
      const version = result.applied.upserts.find(entry => entry.id === noteId)?.version ?? base.version + 1;
      const saved = { ...next, version };
      draftBaseRef.current = saved;
      applyLocalNote(noteId, { content: updatedContent, updatedAt: stamp, version, generatedContentBlocks: next.generatedContentBlocks });
      setDirty(false);
      setTaskState(current => ({ ...current, tasks: [], notice: `已写入 ${current.tasks.length} 条学习任务到笔记。` }));
      broadcastChanged([noteId]);
    } catch (cause) {
      if (isConflict(cause)) {
        setPausedNoteIds(prev => new Set(prev).add(noteId));
        setConflict({ noteId, title: '笔记已变化', localDraft: { title: draftRef.current.title, content: updatedContent }, message: '笔记已被其他窗口更新。' });
      } else setSaveMessage({ text: `写入学习任务失败：${describeAuthError(cause).message}`, error: true });
    } finally { setSaving(false); }
  };

  const exportJson = () => {
    const payload = notesRef.current.map(note => stripVersion(note));
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url; anchor.download = `LogiNote_Vault_Backup_${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };

  const readBackupFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0]; event.currentTarget.value = '';
    if (!file) return;
    setImportMessage(null);
    try {
      if (file.size > MAX_NOTE_BACKUP_BYTES) throw new Error('笔记备份超过 50 MB，请拆分后恢复');
      const text = await file.text();
      // Local format check (same rules as desktop) before calling the server preview.
      const parsed = parseNoteJsonBackup(text) as unknown as NoteRecord[];
      await flushSave();
      const preview = await vault.importPreview(parsed.map(note => stripVersion(note)));
      setImportState({ fileName: file.name, notes: parsed, preview, mode: 'missing', busy: false });
    } catch (error) {
      setImportState(null);
      const message = error instanceof Error ? error.message : '读取备份失败';
      setImportMessage({ text: message, error: true });
    }
  };

  const runImportRestore = async () => {
    if (!importState || !importState.preview || importState.busy) return;
    const preview = importState.preview;
    const affected = preview.added + (importState.mode === 'replace' ? preview.existing : 0);
    if (affected === 0) return;
    setImportState({ ...importState, busy: true });
    setImportMessage(null);
    try {
      const incoming = importState.notes.map(note => stripVersion(note));
      const result: VaultImportRestoreResult = await vault.importRestore({
        notes: incoming, mode: importState.mode,
        expected: importState.mode === 'replace' ? notesRef.current.map(note => stripVersion(note)) : undefined,
      });
      setImportState(null);
      setImportMessage({ text: `恢复完成：新增 ${result.added} 篇，恢复同编号笔记 ${result.replaced} 篇，跳过 ${result.skipped} 篇。` });
      await refreshNotes({ silent: true, keepDraft: true });
      broadcastChanged([]);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      const message = code === 'import_baseline_changed'
        ? '预览后笔记已发生变化，请重新选择备份后再恢复。'
        : describeAuthError(error).message;
      setImportState(state => state ? { ...state, busy: false } : state);
      setImportMessage({ text: message, error: true });
    }
  };

  if (loading) return <section className="web-panel" aria-busy="true"><p role="status">正在从服务器读取笔记…</p></section>;
  if (loadError) {
    return (
      <section className="web-panel">
        <p role="alert" className="web-alert web-alert--error">笔记读取失败：{loadError} 在线优先：未连接服务器时不会写入本地数据。</p>
        <button type="button" className="web-btn web-btn--primary" onClick={() => void refreshNotes()}>重新读取笔记</button>
      </section>
    );
  }

  return (
    <section className="web-notes" aria-label="笔记工作台">
      <aside className="web-notes__sidebar">
        <div className="web-notes__toolbar">
          <button type="button" className="web-btn web-btn--primary" onClick={() => void createNote('project')} disabled={saving}>新建项目</button>
          <button type="button" className="web-btn" onClick={() => void createNote('knowledge')} disabled={saving}>新建知识笔记</button>
        </div>
        <div className="web-row">
          <button type="button" className="web-btn" onClick={() => void refreshNotes({ silent: true })} disabled={refreshing}>{refreshing ? '正在同步…' : '刷新'}</button>
          <button type="button" className="web-btn" onClick={exportJson} disabled={notes.length === 0}>导出 JSON</button>
          <button type="button" className="web-btn" onClick={() => fileInput.current?.click()}>导入 JSON</button>
          <input ref={fileInput} type="file" accept=".json,application/json" aria-label="选择笔记 JSON 备份" className="hidden" onChange={readBackupFile} />
        </div>
        {notes.length === 0
          ? <p className="web-muted">还没有笔记。点击「新建项目」或「新建知识笔记」开始。</p>
          : <TreeList notes={notes} selectedId={selectedId} onSelect={selectNote} />}
        {importMessage && <p role={importMessage.error ? 'alert' : 'status'} className={importMessage.error ? 'web-alert web-alert--error' : 'web-alert'}>{importMessage.text}</p>}
        {importState && importState.preview && (
          <div className="web-notes__import" role="dialog" aria-label="导入预览">
            <p><strong>导入预览</strong>：{importState.fileName}</p>
            <p>共 {importState.preview.total} 篇，缺失 {importState.preview.added} 篇，同编号 {importState.preview.existing} 篇。</p>
            <label className="web-check"><input type="radio" name="web-import-mode" checked={importState.mode === 'missing'} onChange={() => setImportState({ ...importState, mode: 'missing' })} />仅补回缺失笔记（推荐）</label>
            <label className="web-check"><input type="radio" name="web-import-mode" checked={importState.mode === 'replace'} onChange={() => setImportState({ ...importState, mode: 'replace' })} />同时用备份恢复同编号笔记</label>
            <div className="web-row">
              <button type="button" className="web-btn web-btn--primary" onClick={() => void runImportRestore()} disabled={importState.busy}>
                {importState.busy ? '正在恢复…' : `确认恢复 ${importState.preview.added + (importState.mode === 'replace' ? importState.preview.existing : 0)} 篇`}
              </button>
              <button type="button" className="web-btn" onClick={() => setImportState(null)} disabled={importState.busy}>取消</button>
            </div>
          </div>
        )}
      </aside>

      <div className="web-notes__editor">
        {!selected ? (
          <div className="web-panel"><p className="web-muted">从左侧选择一篇笔记，或新建笔记。</p></div>
        ) : (
          <>
            <div className="web-notes__meta">
              <span className="web-note-tree__badge">{selected.noteType === 'project' ? '项目' : '知识'}</span>
              <span className="web-muted">版本 v{selected.version}</span>
              <span className="web-muted">更新于 {selected.updatedAt}</span>
              {saving && <span role="status" className="web-muted">正在保存…</span>}
              {!saving && saveMessage && <span role={saveMessage.error ? 'alert' : 'status'} className={saveMessage.error ? 'web-alert web-alert--error' : 'web-muted'} data-testid="notes-save-status">{saveMessage.text}</span>}
              {pausedNoteIds.has(selected.id) && !conflict && <span role="alert" className="web-alert web-alert--error">自动保存已暂停</span>}
              {staleNotice && dirty && <span role="status" className="web-alert" data-testid="stale-notice">其他标签页已更新笔记；保存时将检查冲突，你的草稿仍保留。</span>}
            </div>
            <label className="web-textarea-label" htmlFor="web-note-title">标题</label>
            <input id="web-note-title" className="web-notes__title" type="text" value={draft.title}
              onChange={event => { setDraft(current => ({ ...current, title: event.target.value })); setDirty(true); setSaveMessage(null); }} />
            <label className="web-textarea-label" htmlFor="web-note-content">正文（Markdown）</label>
            <textarea id="web-note-content" className="web-notes__content" rows={16} value={draft.content}
              onChange={event => { setDraft(current => ({ ...current, content: event.target.value })); setDirty(true); setSaveMessage(null); }} />
            {pausedNoteIds.has(selected.id) && !conflict && (
              <div className="web-alert web-alert--error" role="alert" data-testid="paused-banner">
                <p>{deletedNoteIds.has(selected.id)
                  ? '笔记已在其他窗口被删除；本地草稿仍保留在编辑器中，可复制或另存为副本。'
                  : '保存冲突：笔记已被其他窗口更新，自动保存已暂停；本地草稿仍保留在编辑器中，可复制后重新加载、另存为副本或重试保存。'}</p>
                <div className="web-row">
                  {!deletedNoteIds.has(selected.id) && <button type="button" className="web-btn web-btn--primary" onClick={() => void resolveReload(selected.id)}>重新加载最新版本</button>}
                  <button type="button" className="web-btn" onClick={() => void resolveSaveCopy(selected.id, draftRef.current)}>另存为副本</button>
                  {!deletedNoteIds.has(selected.id) && <button type="button" className="web-btn" onClick={() => void retryPausedSave()}>重试保存</button>}
                  <button type="button" className="web-btn web-btn--danger" onClick={() => void discardDraft()}>放弃草稿</button>
                </div>
              </div>
            )}
            <div className="web-row">
              <button type="button" className="web-btn web-btn--primary" onClick={() => void flushSave()} disabled={saving || !dirty}>立即保存</button>
              <button type="button" className="web-btn web-btn--danger" onClick={() => void deleteSelected()} disabled={saving}>删除笔记</button>
            </div>

            <fieldset className="web-settings-fieldset" disabled={saving}>
              <legend>个人状态（仅自己可见）</legend>
              <label className="web-check"><input type="checkbox" checked={Boolean(selected.pinned)} onChange={event => void togglePersonal('pinned', event.target.checked)} />置顶</label>
              <label className="web-check"><input type="checkbox" checked={Boolean(selected.isFavorite)} onChange={event => void togglePersonal('isFavorite', event.target.checked)} />收藏</label>
              <div className="web-field-row">
                <label htmlFor="web-note-color" className="web-field-row__label">颜色标记</label>
                <input id="web-note-color" type="color" value={/^#[\da-f]{6}$/i.test(String(selected.color || '')) ? String(selected.color) : '#2f5743'} onChange={event => void setColor(event.target.value)} />
                <button type="button" className="web-btn" onClick={() => void setColor('')}>清除颜色</button>
              </div>
            </fieldset>

            {webAdapter.hasCapability('ai:study-task-generation') && (
              <fieldset className="web-settings-fieldset" data-testid="study-task-panel">
                <legend>学习任务生成（AI）</legend>
                {aiAvailable === false
                  ? <p className="web-muted">AI 功能当前不可用（服务端未配置模型）；笔记功能不受影响。</p>
                  : (
                    <>
                      <p className="web-muted">服务端读取当前已保存笔记（{selected.title}）并生成 3–7 条可执行任务；仅项目笔记推荐使用。</p>
                      <div className="web-row">
                        <button type="button" className="web-btn web-btn--primary" onClick={() => void generateStudyTasks()} disabled={taskState.running || saving}>{taskState.running ? '正在生成学习任务…' : '生成学习任务'}</button>
                        {taskState.running && <button type="button" className="web-btn web-btn--danger" onClick={() => taskAbortRef.current?.abort()}>取消</button>}
                      </div>
                      {taskState.notice && <p role="status" className="web-alert" data-testid="study-task-status">{taskState.notice}</p>}
                      {taskState.error && <p role="alert" className="web-alert web-alert--error" data-testid="study-task-error">{taskState.error}</p>}
                      {taskState.tasks.length > 0 && (
                        <div data-testid="study-task-result">
                          <ul>{taskState.tasks.map((task, index) => <li key={index}>{task}</li>)}</ul>
                          <button type="button" className="web-btn web-btn--primary" onClick={() => void appendGeneratedTasks()} disabled={saving}>将任务写入笔记</button>
                        </div>
                      )}
                      {taskState.usage && <p className="web-muted">本次用量：输入 {taskState.usage.inputTokens} / 输出 {taskState.usage.outputTokens} tokens{taskState.usage.estimated ? '（估算）' : ''}。</p>}
                    </>
                  )}
              </fieldset>
            )}
            {selected.noteType === 'project' && (
              <fieldset className="web-settings-fieldset">
                <legend>阅读位置（教材修订 {selected.textbook?.revisionId ? String(selected.textbook.revisionId) : '未关联'}）</legend>
                <p className="web-muted">
                  {selected.textbookReadingState
                    ? `当前进度：${selected.textbookReadingState.blockAnchor || '—'} / ${selected.textbookReadingState.scrollTop ?? 0}（${selected.textbookReadingState.lastReadAt}）`
                    : '尚未保存阅读位置。'}
                </p>
                <div className="web-field-row">
                  <label htmlFor="web-reading-anchor" className="web-field-row__label">段落锚点</label>
                  <input id="web-reading-anchor" type="text" value={readAnchor} onChange={event => setReadAnchor(event.target.value)} />
                </div>
                <div className="web-field-row">
                  <label htmlFor="web-reading-scroll" className="web-field-row__label">滚动位置</label>
                  <input id="web-reading-scroll" type="number" min={0} value={readScroll} onChange={event => setReadScroll(event.target.value)} />
                </div>
                <button type="button" className="web-btn web-btn--primary" onClick={() => void saveReadingPosition()} disabled={!selected.textbook?.revisionId}>保存阅读位置</button>
              </fieldset>
            )}
          </>
        )}
      </div>

      {pendingSwitchId && (
        <div className="web-conflict-backdrop" role="dialog" aria-modal="true" aria-labelledby="web-switch-title">
          <div className="web-conflict">
            <h2 id="web-switch-title">当前笔记有未保存的修改</h2>
            <p>切换到其他笔记前，请先保存当前草稿，或明确放弃这些修改。</p>
            <div className="web-row">
              <button type="button" className="web-btn web-btn--primary" onClick={() => void confirmSwitchSave()}>保存并切换</button>
              <button type="button" className="web-btn web-btn--danger" onClick={confirmSwitchDiscard}>放弃修改并切换</button>
              <button type="button" className="web-btn" onClick={() => setPendingSwitchId(null)}>取消</button>
            </div>
          </div>
        </div>
      )}
      {conflict && (
        <div className="web-conflict-backdrop" role="dialog" aria-modal="true" aria-labelledby="web-conflict-title">
          <div className="web-conflict">
            <h2 id="web-conflict-title">{conflict.deleted ? '笔记已被其他窗口删除' : '保存冲突：笔记已被其他窗口更新'}</h2>
            <p>{conflict.deleted
              ? `笔记《${conflict.localDraft.title || conflict.noteId}》已在桌面端或其他标签页被删除。自动保存已暂停；你的本地草稿仍保留在下方，可复制或另存为副本。`
              : `《${notesRef.current.find(note => note.id === conflict.noteId)?.title || conflict.title}》在桌面端或其他标签页被修改（${conflict.title}）。为避免覆盖最新内容，该笔记的自动保存已暂停；你的本地草稿仍保留在下方，可先复制。`}</p>
            <label className="web-textarea-label" htmlFor="web-conflict-draft">本地草稿（只读，供复制）</label>
            <textarea id="web-conflict-draft" rows={8} readOnly value={`${conflict.localDraft.title}\n\n${conflict.localDraft.content}`} />
            <div className="web-row">
              {!conflict.deleted && <button type="button" className="web-btn web-btn--primary" onClick={() => void resolveReload()}>重新加载最新版本</button>}
              <button type="button" className={`web-btn ${conflict.deleted ? 'web-btn--primary' : ''}`} onClick={() => void resolveSaveCopy()}>另存为副本</button>
              <button type="button" className="web-btn" onClick={resolveKeepDraft}>保留草稿稍后处理</button>
              {conflict.deleted && <button type="button" className="web-btn web-btn--danger" onClick={() => void discardDraft()}>放弃草稿</button>}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

export default WebNotesView;
