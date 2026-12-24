import { isCapabilityEnabled, type Capability } from '../capabilities';
import type { HostAdapter } from '../types';

/**
 * Electron host adapter: thin delegation to the existing preload bridge
 * (`window.electronAPI`). Desktop keeps local-first behavior and skips the Web
 * auth gate; this adapter is only imported by the desktop build.
 */
type ElectronBridge = { isElectron?: boolean };

export function createElectronHostAdapter(): HostAdapter {
  const bridge = (): ElectronBridge | undefined =>
    (typeof window === 'undefined' ? undefined : (window as unknown as { electronAPI?: ElectronBridge }).electronAPI);
  return {
    target: 'electron',
    hasCapability: (capability: Capability) => isCapabilityEnabled(capability, 'electron'),
    platform: {
      async status() {
        return { alive: true, ready: Boolean(bridge()?.isElectron) };
      },
    },
    auth: {
      async session() { return { kind: 'guest' as const }; },
      async signIn() { return { kind: 'guest' as const }; },
      async activate() { return { kind: 'guest' as const }; },
      async signOut() {},
      clearSession() {},
    },
    userState: {
      async load() { return { kind: 'not_implemented', value: {}, version: 0 }; },
      async save() { return { version: 0 }; },
    },
    vault: {
      // Desktop App keeps using direct window.electronAPI.vault IPC; this adapter is a compatibility delegate.
      async load() {
        const api = (globalThis as { window?: { electronAPI?: { vault?: { loadVault?: () => Promise<unknown[]>; knowledgeLifecycle?: () => Promise<unknown> } } } }).window?.electronAPI?.vault;
        if (!api?.loadVault) return { notes: [], knowledgeLifecycle: { version: 1, entries: [] } };
        const notes = await api.loadVault() as Array<Record<string, unknown>>;
        const lifecycle = api.knowledgeLifecycle ? await api.knowledgeLifecycle() : { version: 1, entries: [] };
        return { notes, knowledgeLifecycle: lifecycle };
      },
      async saveDelta(delta) {
        const api = (globalThis as { window?: { electronAPI?: { vault?: { saveNotesDelta?: (value: unknown) => Promise<void> } } } }).window?.electronAPI?.vault;
        if (!api?.saveNotesDelta) throw new Error('桌面笔记保存接口不可用');
        await api.saveNotesDelta(delta);
        const applied: { upserts: Array<{ id: string; version: number }>; removed: Array<{ id: string; version: number }>; derivedLinks: Array<{ id: string; version: number }> } = { upserts: [], removed: [], derivedLinks: [] };
        for (const entry of delta.upserts) applied.upserts.push({ id: String((entry.note as { id: string }).id), version: 0 });
        for (const entry of delta.removed) applied.removed.push({ id: entry.id, version: 0 });
        for (const entry of delta.derivedLinks || []) applied.derivedLinks.push({ id: entry.id, version: 0 });
        return { applied };
      },
      async savePersonalState(patches) {
        const api = (globalThis as { window?: { electronAPI?: { vault?: { savePersonalState?: (value: unknown) => Promise<void> } } } }).window?.electronAPI?.vault;
        if (!api?.savePersonalState) throw new Error('桌面个人状态保存接口不可用');
        await api.savePersonalState(patches);
        return { versions: patches.map(patch => ({ noteId: patch.noteId, version: 0 })) };
      },
      async saveReadingPositions(updates) {
        const api = (globalThis as { window?: { electronAPI?: { vault?: { saveReadingPositions?: (value: unknown) => Promise<void> } } } }).window?.electronAPI?.vault;
        if (!api?.saveReadingPositions) throw new Error('桌面阅读进度保存接口不可用');
        await api.saveReadingPositions(updates);
        return { versions: updates.map(update => ({ noteId: update.noteId, version: 0 })) };
      },
      async importPreview() { throw new Error('桌面端使用本地备份恢复流程'); },
      async importRestore() { throw new Error('桌面端使用本地备份恢复流程'); },
      versions() { return {}; },
      setVersions() {},
    },
    // Desktop documents continue through direct window.electronAPI.ragDocs IPC in documentRagClient.
    documents: {
      async upload() { throw new Error('桌面端使用本机资料上传流程。'); },
      async list() { return []; },
      async get() { throw new Error('桌面端使用本机资料库。'); },
      async update() { throw new Error('桌面端使用本机资料库。'); },
      async remove() { throw new Error('桌面端使用本机资料库。'); },
      async parse() { throw new Error('桌面端使用本机资料解析流程。'); },
      async cancelJob() { throw new Error('桌面端使用本机任务。'); },
      async job() { throw new Error('桌面端使用本机任务。'); },
      async content() { throw new Error('桌面端通过本机文件打开资料。'); },
      async search() { throw new Error('桌面端使用本机资料检索。'); },
      async structure() { throw new Error('桌面端使用本机资料内容。'); },
      async indexStatus() { throw new Error('桌面端使用本机索引状态。'); },
      async reindex() { throw new Error('桌面端使用本机索引重建。'); },
    },
    textbook: {
      async createJob() { throw new Error('桌面端使用本机教材生成流程。'); },
      async listJobs() { return []; },
      async referenceState() { return { artifactReady: false, hasPendingReference: false, writeBackPending: false }; },
      async mergeReference() { throw new Error('桌面端使用本机教材存储。'); },
      async stopJob() { throw new Error('桌面端使用本机教材任务。'); },
      async listArtifacts() { return []; },
      async getArtifact() { throw new Error('桌面端使用本机教材存储。'); },
      async job() { throw new Error('桌面端使用本机任务。'); },
      async course() { throw new Error('桌面端使用本机渐进课程。'); },
      async createCourse() { throw new Error('桌面端使用本机渐进课程。'); },
    },
    // Desktop learning loop continues through its existing local stores/IPC; these Web-only methods stay unavailable here.
    learning: {
      async appendEpisodes() { throw new Error('桌面端使用本机学习事件存储。'); },
      async appendEvents() { throw new Error('桌面端使用本机学习事件存储。'); },
      async appendReviewRecords() { throw new Error('桌面端使用本机复习记录存储。'); },
      async listReviewRecords() { return []; },
      async listEpisodes() { return []; },
      async profileReadModel() { throw new Error('桌面端使用本机画像数据。'); },
      async masteryReadModel() { throw new Error('桌面端使用本机掌握度数据。'); },
      async saveMasteryTimeline() { throw new Error('桌面端使用本机掌握度数据。'); },
      async loadStyleState() { throw new Error('桌面端使用本机风格数据。'); },
      async saveStyleState() { throw new Error('桌面端使用本机风格数据。'); },
    },
    cognition: {
      async state() { throw new Error('桌面端使用本机认知库。'); },
      async preview() { throw new Error('桌面端使用本机认知库。'); },
      async confirm() { throw new Error('桌面端使用本机认知库。'); },
    },
    // Desktop keeps its existing window.electronAPI.llm IPC path; Web-only callers never use this adapter.
    llm: {
      async config() {
        return { available: false, defaultProvider: null, providers: [], workflows: [], defaultModelWhitelist: [], missingReason: '桌面端使用本机模型设置。' };
      },
      async preference() { return { provider: null, model: null, version: 0 }; },
      async savePreference() { return { version: 0 }; },
      async runWorkflow() { throw new Error('桌面端使用本机模型调用。'); },
    },
  };
}
