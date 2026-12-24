/**
 * Phase 10 synthetic desktop data root generator (drill/fixture default input).
 * Covers notes, personal state, user-state files, documents + rag artifacts,
 * published/interrupted textbook jobs, progressive courses, learning/cognition
 * records, unknown fields and sensitive files that must be skipped. The data is
 * entirely synthetic: no real user content and no real credentials.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface FixtureInfo {
  root: string;
  /** sha256 of the synthetic document original (verification sample). */
  documentSha256: string;
  noteBodies: Record<string, string>;
}

const NOW = '2026-01-01T00:00:00.000Z';

async function write(root: string, relative: string, content: string | Buffer): Promise<void> {
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

/**
 * Writes a synthetic desktop data root into `directory`.
 * `llmKey` must be supplied by the caller (drill generates it at runtime) so this
 * module never contains a secret-shaped literal.
 */
export async function createSyntheticDesktopFixture(directory: string, options: { llmKey: string }): Promise<FixtureInfo> {
  const metadata = {
    version: 1,
    notesMeta: {
      'note-alpha': {
        id: 'note-alpha', title: '项目一', noteType: 'project', createdAt: NOW, updatedAt: NOW,
        tags: ['alpha'], links: [], backlinks: [], dueDates: [], projectRole: 'root',
        unknownDesktopField: { keep: true },
        resources: [{ title: 'doc-1.txt', url: 'loginote-document://doc-1', documentId: 'doc-1', kind: 'local', platform: '本地资料库' }],
      },
      'note-beta': {
        id: 'note-beta', title: '知识点一', noteType: 'knowledge', parentId: 'note-alpha',
        createdAt: NOW, updatedAt: NOW, tags: [], links: [], backlinks: [], dueDates: [],
      },
      'note-corrupt': 'not-an-object',
    },
  };
  await write(directory, 'vault/metadata.json', JSON.stringify(metadata, null, 2));
  const bodies: Record<string, string> = {
    'note-alpha.md': '# 项目一\n\n合成项目正文。',
    'note-beta.md': '合成知识点正文。',
    'orphan.md': '孤立正文。',
  };
  for (const [name, body] of Object.entries(bodies)) await write(directory, `vault/notes/${name}`, body);
  await write(directory, 'vault/scene-skills/manifest.json', JSON.stringify({ skills: [] }));

  await write(directory, 'user-state/user-state.json', JSON.stringify({ version: 1, noteStates: {
    'note-alpha': { pinned: true, isFavorite: true, dsrState: { lastReviewedAt: NOW, difficulty: 1, stability: 2, reviewCount: 3 } },
    'note-beta': { pinned: false, questions: [{ id: 'q1', question: '？', answer: '！' }] },
  } }, null, 2));
  await write(directory, 'user-state/settings.json', JSON.stringify({ version: 1, appSettings: {
    theme: 'dark', accentColor: 'emerald', localOnly: true, enableEncryption: true, cloudSyncEnabled: true,
    autoAiSegment: true, dueNotification: false, fontSize: 17,
  } }, null, 2));
  await write(directory, 'user-state/profile.json', JSON.stringify({ version: 1, profile: { ability: '合成画像' }, conceptAliasMap: { a: 'b' } }));
  await write(directory, 'user-state/knowledge-lifecycle.json', JSON.stringify({ version: 1, entries: [] }));
  await write(directory, 'user-state/resource-state.json', JSON.stringify({ version: 1, feedback: {}, health: {}, discoveryPreferences: {} }));
  await write(directory, 'user-state/style-raw-analysis.json', JSON.stringify({ version: 1, analysisCount: 1 }));
  await write(directory, 'user-state/style-wordcloud.json', JSON.stringify({ items: [{ text: '合成', weight: 1 }] }));
  await write(directory, 'user-state/mastery-timeline.json', JSON.stringify({ version: 1, weeks: [{ week: '2026-01-01', mastery: 1 }] }));
  await write(directory, 'user-state/learning-episodes.json', JSON.stringify({ version: 2, episodes: [
    { id: 'ep-1', type: 'study', status: 'completed', title: '合成学习', startedAt: NOW, endedAt: NOW, createdAt: NOW, updatedAt: NOW },
  ] }));
  await write(directory, 'user-state/flow-review-statistics.json', JSON.stringify({ version: 1, events: [
    { episodeId: 'ep-1', observedAt: NOW, scores: { concept: 80, judgment: 70, reasoning: 60 } },
  ], snapshots: [] }));
  await write(directory, 'user-state/personal-cognition.json', JSON.stringify({ schemaVersion: 1, revision: 2, records: [
    { id: 'cog-1', docId: 'note-beta', revisions: [
      { id: 'r1', reason: '原因一', branches: [{ kind: 'primary', graph: { nodes: [{ id: 'n1', text: '合成认知' }] } }] },
      { id: 'r2', reason: '原因二', branches: [{ kind: 'primary', graph: { nodes: [{ id: 'n1', text: '合成认知二' }] } }] },
    ] },
  ] }));
  await write(directory, 'user-state/agent-sessions.json', JSON.stringify({ sessions: [{ id: 's1', status: 'running' }] }));
  await write(directory, 'user-state/scene-interaction-audit.json', JSON.stringify({ events: [] }));
  await write(directory, 'user-state/mystery-file.json', JSON.stringify({ synthetic: true }));
  await write(directory, 'user-state/llm.json', JSON.stringify({ version: 1, settings: { providers: [
    { id: 'synthetic', name: 'Synthetic', apiType: 'openai-compatible', baseUrl: 'https://example.invalid', apiKey: options.llmKey, models: ['synthetic-model'], enabled: true },
  ] } }, null, 2));
  await write(directory, 'user-state/community-device.json', JSON.stringify({ secret: 'synthetic-device-secret' }));
  await write(directory, 'user-state/vault-pending-snapshot.json', JSON.stringify({ pending: true }));
  await write(directory, 'user-state/pending-note-index-cleanup.json', JSON.stringify({ cleanup: true }));
  await write(directory, 'user-state/personal-cognition-vectors.json', JSON.stringify({ vectors: [] }));
  await write(directory, 'storage-config.json', JSON.stringify({ dataRoot: '/synthetic' }));
  await write(directory, 'user-state/.env', 'SYNTHETIC_SECRET=1\n');
  await write(directory, 'Cookies', 'synthetic-cookie-db');
  await write(directory, 'Local Storage/leveldb/000003.log', 'synthetic-local-storage');
  await write(directory, 'node_modules/synthetic/index.js', 'globalThis.__syntheticExecuted = true;\n');
  await write(directory, 'logs/synthetic.log', 'synthetic log line\n');

  const documentBuffer = Buffer.from('合成资料的正文：热力学平衡与熵增。\n', 'utf8');
  await write(directory, 'documents/doc-1.txt', documentBuffer);
  const secondDocument = Buffer.from('第二份合成资料，没有桌面结构化抽取。\n', 'utf8');
  await write(directory, 'documents/doc-2.txt', secondDocument);
  const documentSha256 = (await import('node:crypto')).createHash('sha256').update(documentBuffer).digest('hex');
  await write(directory, 'rag-index/manifest.json', JSON.stringify([
    { id: 'doc-1', fileName: 'doc-1.txt', category: 'synthetic', fileType: 'txt', extension: '.txt', indexable: true, size: documentBuffer.length, status: 'ready', parseStatus: 'ready', uploadAt: NOW },
    { id: 'doc-2', fileName: 'doc-2.txt', category: 'synthetic', fileType: 'txt', extension: '.txt', indexable: true, size: secondDocument.length, status: 'ready', parseStatus: 'pending', uploadAt: NOW },
  ], null, 2));
  await write(directory, 'rag-index/structured-doc-1.json', JSON.stringify({ schemaVersion: 1, docId: 'doc-1', normalizedText: '合成资料的正文：热力学平衡与熵增。', blocks: [] }));
  await write(directory, 'rag-index/knowledge-settings.json', JSON.stringify({ enabled: true, processingMode: 'local-only' }));
  await write(directory, 'rag-index/entity-catalog.json', JSON.stringify({ entities: [] }));
  await write(directory, 'rag-index/argument-graph-v5-doc-1.json', JSON.stringify({ docId: 'doc-1', edges: [] }));
  await write(directory, 'rag-index/chunks-doc-1.json', JSON.stringify([{ id: 'doc-1#0', content: 'stale chunk' }]));
  await write(directory, 'user-state/textbook-jobs/job-001.json', JSON.stringify({
    schemaVersion: 1, id: 'job-001', stage: 'published', createdAt: NOW, updatedAt: NOW,
    spec: { projectNoteId: 'note-alpha', projectTitle: '合成教材' },
    checkpoint: {
      blueprint: { title: '合成教材', objectives: [{ id: 'o1', text: '理解合成概念' }], chapters: [{ id: 'ch1', title: '第一章', sourceIds: [] }] },
      chapters: [{ id: 'ch1', title: '第一章', sections: { explanation: '合成教材正文', boundaries: '', workedExample: '', practice: '', answer: '', selfCheck: '', summary: '' } }],
      body: '# 合成教材\n\n## 第一章\n\n合成教材正文',
    },
  }));
  await write(directory, 'user-state/textbook-jobs/job-002.json', JSON.stringify({
    schemaVersion: 1, id: 'job-002', stage: 'chapters', createdAt: NOW, updatedAt: NOW,
    spec: { projectNoteId: 'note-alpha', projectTitle: '草稿' }, checkpoint: {},
  }));
  await write(directory, 'user-state/progressive-learning/project-synthetic/course.json', JSON.stringify({
    schemaVersion: 1, id: 'course-1', projectNoteId: 'note-beta', revision: 1, generation: { status: 'ready' }, progress: {},
  }));
  await write(directory, 'user-state/progressive-learning/project-synthetic/pages/main-1.json', JSON.stringify({
    id: 'main-1', kind: 'mainline', mainlineIndex: 0, title: '合成课程页', body: '合成课程页正文',
  }));
  await write(directory, 'user-state/progressive-derived/project-synthetic.json', JSON.stringify({ derived: true }));
  await write(directory, 'h5p/packages/synthetic.h5p', Buffer.from('PK\u0003\u0004synthetic-h5p'));
  await write(directory, 'scene-interaction-packs/p1/manifest.json', JSON.stringify({ id: 'p1' }));
  return { root: directory, documentSha256, noteBodies: bodies };
}

export const SYNTHETIC_FIXTURE_MARKER = 'loginote-synthetic-fixture';
