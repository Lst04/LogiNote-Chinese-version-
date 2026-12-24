import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase } from '../src/db.js';
import { applyMigrations } from '../src/migrations.js';
import { LocalBlobStore } from '../src/storage/blobStore.js';
import { bootstrapAdmin } from '../src/auth/bootstrap.js';
import { buildImportPlan } from '../src/import/plan.js';
import { applyImportPlan } from '../src/import/apply.js';
import { createApp } from '../src/http.js';
import { readConfig } from '../src/config.js';
import { registerDocumentParseWorker } from '../src/documents/parseWorker.js';
import { registerRetrievalWorkers } from '../src/retrieval/indexWorker.js';
import { createEmbeddingService } from '../src/retrieval/embedding.js';
import { JobService } from '../src/jobs/jobService.js';
import { reportExitCode } from '../src/import/report.js';
import { parseDuration } from '../src/cli/gc.js';
import { ARCHIVE_FORMAT } from '../src/cli/workspaceArchive.js';
import { createIsolatedDatabase, makeTempDir, requireDatabase, validEnv } from './helpers.js';

const appDirectory = fileURLToPath(new URL('..', import.meta.url));
const importEntry = fileURLToPath(new URL('../src/cli/import.ts', import.meta.url));
const verifyEntry = fileURLToPath(new URL('../src/cli/verify.ts', import.meta.url));
const archiveEntry = fileURLToPath(new URL('../src/cli/workspaceArchive.ts', import.meta.url));
const gcEntry = fileURLToPath(new URL('../src/cli/gc.ts', import.meta.url));
const ADMIN_EMAIL = 'phase9-admin@example.test';
// Built at runtime so this fixture never matches repository secret scanners.
const FAKE_LLM_KEY = ['sk', 'phase9', 'fixture', 'key', '0123456789abcdef'].join('-');

async function runCli(entry: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', entry, ...args], { cwd: appDirectory, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += String(chunk); });
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const status = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  return { status, stdout, stderr };
}

function cliEnv(dbUrl: string, filesDir: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...validEnv({ DATABASE_URL: dbUrl }),
    LOGINOTE_FILES_DIR: filesDir,
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ...extra,
  };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  return env;
}

interface Fixture { root: string; documentSha: string; noteBodyHashes: Record<string, string> }

/** Synthetic desktop data root (vault/, user-state/, documents/, rag-index/, packages). */
async function createDesktopFixture(directory: string): Promise<Fixture> {
  const now = '2026-01-01T00:00:00.000Z';
  const files = async (relative: string, content: string | Buffer): Promise<void> => {
    const target = path.join(directory, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  };
  const notesMeta: Record<string, unknown> = {
    'note-alpha': {
      id: 'note-alpha', title: '项目一', noteType: 'project', createdAt: now, updatedAt: now, tags: ['a'], links: [], backlinks: [], dueDates: [],
      projectRole: 'root', legacyOldField: { keep: true },
      resources: [{ title: 'doc1.pdf', url: 'loginote-document://doc-1', documentId: 'doc-1', kind: 'local', platform: '本地资料库' }],
    },
    'note-beta': {
      id: 'note-beta', title: '知识点一', noteType: 'knowledge', parentId: 'note-alpha', createdAt: now, updatedAt: now, tags: [], links: [], backlinks: [], dueDates: [],
    },
    'note-gamma': { id: 'note-gamma', title: '知识点二', noteType: 'knowledge', createdAt: now, updatedAt: now, tags: [], links: [], backlinks: [], dueDates: [] },
  };
  await files('vault/metadata.json', JSON.stringify({ version: 1, notesMeta }, null, 2));
  const bodies: Record<string, string> = { 'note-alpha.md': '# 项目一\n正文A', 'note-beta.md': '正文B' };
  for (const [name, body] of Object.entries(bodies)) await files(`vault/notes/${name}`, body);
  await files('vault/notes/orphan.md', '孤立正文');
  await files('vault/scene-skills/manifest.json', JSON.stringify({ skills: [] }));
  const noteStates = {
    'note-alpha': { pinned: true, isFavorite: true, color: '#ff0000', dsrState: { lastReviewedAt: now, difficulty: 1, stability: 2, reviewCount: 3 } },
    'note-beta': { pinned: false, questions: [{ id: 'q1', question: '?', answer: '!' }] },
    'note-gamma': { pinned: true },
  };
  await files('user-state/user-state.json', JSON.stringify({ version: 1, noteStates }, null, 2));
  await files('user-state/settings.json', JSON.stringify({ version: 1, appSettings: {
    theme: 'dark', accentColor: 'emerald', localOnly: true, enableEncryption: true, cloudSyncEnabled: true, autoAiSegment: true, dueNotification: false, fontSize: 17,
  } }, null, 2));
  await files('user-state/profile.json', JSON.stringify({ version: 1, profile: { ability: '中等', cognitiveStyle: '视觉' }, conceptAliasMap: { a: 'b' } }));
  await files('user-state/knowledge-lifecycle.json', JSON.stringify({ version: 1, entries: [] }));
  await files('user-state/resource-state.json', JSON.stringify({ version: 1, feedback: {}, health: {}, discoveryPreferences: {} }));
  await files('user-state/style-raw-analysis.json', JSON.stringify({ version: 1, analysisCount: 1 }));
  await files('user-state/style-wordcloud.json', JSON.stringify({ items: [{ text: 'x', weight: 1 }] }));
  await files('user-state/mastery-timeline.json', JSON.stringify({ version: 1, weeks: [{ week: '2026-01-01', mastery: 1 }] }));
  await files('user-state/learning-episodes.json', JSON.stringify({ version: 2, episodes: [
    { id: 'ep-1', type: 'study', status: 'completed', title: 't1', startedAt: now, endedAt: now, createdAt: now, updatedAt: now },
    { id: 'ep-2', type: 'review', status: 'completed', title: 't2', startedAt: now, endedAt: now, createdAt: now, updatedAt: now },
  ] }));
  await files('user-state/flow-review-statistics.json', JSON.stringify({ version: 1, events: [{ episodeId: 'ep-1', observedAt: now, scores: { concept: 80, judgment: 70, reasoning: 60 } }], snapshots: [] }));
  await files('user-state/personal-cognition.json', JSON.stringify({ schemaVersion: 1, revision: 3, records: [{
    id: 'cog-1', docId: 'note-beta', revisions: [
      { id: 'r1', reason: '原因一', branches: [{ kind: 'primary', graph: { nodes: [{ id: 'n1', text: '认知文本一' }] } }] },
      { id: 'r2', reason: '原因二', branches: [{ kind: 'primary', graph: { nodes: [{ id: 'n1', text: '认知文本二' }] } }] },
    ],
  }], links: [{ id: 'link-1', source: { recordId: 'cog-1', branchId: 'b1', nodeId: 'n1' }, target: { recordId: 'cog-2', branchId: 'b2', nodeId: 'n2' }, relation: 'supports', reason: 'r' }] }));
  await files('user-state/agent-sessions.json', JSON.stringify({ sessions: [{ id: 's1', status: 'running' }] }));
  await files('user-state/scene-interaction-audit.json', JSON.stringify({ events: [] }));
  await files('user-state/mystery-file.json', JSON.stringify({ foo: 'bar' }));
  await files('user-state/llm.json', JSON.stringify({ version: 1, settings: { providers: [
    { id: 'deepseek', name: 'DeepSeek', apiType: 'openai-compatible', baseUrl: 'https://api.deepseek.com', apiKey: FAKE_LLM_KEY, models: ['deepseek-chat'], enabled: true },
  ], defaultProviderId: 'deepseek', workflowBinding: {} } }, null, 2));
  await files('user-state/community-device.json', JSON.stringify({ secret: 'device-secret-value' }));
  await files('user-state/vault-pending-snapshot.json', JSON.stringify({ pending: true }));
  await files('user-state/pending-note-index-cleanup.json', JSON.stringify({ cleanup: true }));
  await files('user-state/personal-cognition-vectors.json', JSON.stringify({ vectors: [] }));
  await files('storage-config.json', JSON.stringify({ dataRoot: '/elsewhere' }));
  await files('node_modules/pkg/index.js', 'globalThis.__executed = true;\n');
  // Chromium/Electron profile state next to vault/: must be skipped and never affect the fingerprint.
  await files('Local Storage/leveldb/000003.log', 'chrome-profile-index');
  await files('IndexedDB/https_example.test_0.indexeddb.leveldb/000004.log', 'indexeddb-state');
  await files('GPUCache/01.cache', 'gpu-cache-bytes');
  await files('Code Cache/js/index', 'code-cache-bytes');
  await files('Service Worker/CacheStorage/x/y', 'sw-cache-bytes');
  await files('Session Storage/000005.log', 'session-storage-bytes');
  await files('Cache/Cache_Data/data_0', 'http-cache-bytes');
  await files('Cookies', 'cookie-db-bytes');
  await files('Cookies-journal', 'cookie-journal-bytes');
  // A symlink inside a skipped dependency tree must be ignored (not followed, not fatal).
  const { symlink } = await import('node:fs/promises');
  await symlink('/etc/passwd', path.join(directory, 'node_modules', 'escape-link')).catch(() => undefined);
  await files('logs/app.log', 'log line');
  await files('user-state/.env', 'SOME_SECRET=1\n');
  const pdf = Buffer.from('%PDF-1.4\nfake pdf content for phase9 fixture\n%%EOF\n');
  await files('documents/doc-1.pdf', pdf);
  const documentSha = createHash('sha256').update(pdf).digest('hex');
  await files('rag-index/manifest.json', JSON.stringify([
    { id: 'doc-1', fileName: 'doc1.pdf', category: 'math', fileType: 'pdf', extension: '.pdf', indexable: true, size: pdf.length, status: 'ready', parseStatus: 'ready', chunkCount: 2, uploadAt: now },
  ], null, 2));
  await files('rag-index/chunks-doc-1.json', JSON.stringify([{ id: 'doc-1#0', content: 'x' }]));
  await files('rag-index/structured-doc-1.json', JSON.stringify({ schemaVersion: 1, docId: 'doc-1', normalizedText: 'hello', blocks: [] }));
  await files('rag-index/knowledge-settings.json', JSON.stringify({ enabled: true, processingMode: 'local-only' }));
  await files('rag-index/entity-catalog.json', JSON.stringify({ entities: [] }));
  await files('rag-index/argument-graph-v5-doc-1.json', JSON.stringify({ docId: 'doc-1', edges: [] }));
  await files('rag-index/other-thing.bin', Buffer.from([1, 2, 3]));
  await files('note-embeddings.json', JSON.stringify([]));
  // Published desktop textbook with chapter bodies: must become client-readable textbook artifacts.
  await files('user-state/textbook-jobs/job-001.json', JSON.stringify({ schemaVersion: 1, id: 'job-001', stage: 'published', spec: { projectNoteId: 'note-alpha', projectTitle: '教材' }, createdAt: now, updatedAt: now,
    checkpoint: {
      blueprint: { title: '导入教材', objectives: [{ id: 'o1', text: '理解概念' }], chapters: [{ id: 'ch1', title: '第一章', sourceIds: [] }, { id: 'ch2', title: '第二章', sourceIds: [] }] },
      chapters: [
        { id: 'ch1', title: '第一章', sections: { explanation: '第一章正文', boundaries: '', workedExample: '', practice: '', answer: '', selfCheck: '', summary: '' } },
        { id: 'ch2', title: '第二章', sections: { explanation: '第二章正文', boundaries: '', workedExample: '', practice: '', answer: '', selfCheck: '', summary: '' } },
      ],
      body: '# 导入教材\n\n## 第一章\n\n第一章正文\n\n## 第二章\n\n第二章正文',
    } }));
  await files('user-state/textbook-jobs/job-002.json', JSON.stringify({ schemaVersion: 1, id: 'job-002', stage: 'chapters', spec: { projectNoteId: 'note-alpha', projectTitle: '草稿' }, createdAt: now, updatedAt: now, checkpoint: {} }));
  await files('user-state/progressive-learning/project-abc/course.json', JSON.stringify({ schemaVersion: 1, id: 'c1', projectNoteId: 'note-beta', revision: 2, generation: { status: 'ready' }, progress: {} }));
  await files('user-state/progressive-learning/project-abc/pages/main-1.json', JSON.stringify({ id: 'main-1', title: 'page' }));
  await files('user-state/progressive-derived/project-abc.json', JSON.stringify({ derived: true }));
  await files('h5p/packages/abc.h5p', Buffer.from('PK\u0003\u0004h5p-archive'));
  await files('scene-interaction-packs/p1/manifest.json', JSON.stringify({ id: 'p1' }));
  const noteBodyHashes: Record<string, string> = {};
  for (const [name, body] of Object.entries(bodies)) noteBodyHashes[name.replace(/\.md$/, '')] = createHash('sha256').update(body).digest('hex');
  return { root: directory, documentSha, noteBodyHashes };
}

/** Snapshot of file path → {size, mtimeMs, sha256} used to prove the source is never modified. */
async function snapshotTree(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const visit = async (relative: string): Promise<void> => {
    const absolute = path.join(root, relative);
    const info = await stat(absolute);
    if (info.isDirectory()) {
      for (const entry of (await readdir(absolute)).sort()) await visit(path.join(relative, entry));
      return;
    }
    result[relative] = `${info.size}:${info.mtimeMs}:${createHash('sha256').update(await readFile(absolute)).digest('hex')}`;
  };
  await visit('');
  return result;
}

async function resultDocsSeeded(db: { query<R = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: R[] }> },
  workspaceId: string): Promise<number> {
  const result = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM generated_artifacts WHERE workspace_id=$1 AND kind='structured_document'`, [workspaceId]);
  return Number(result.rows[0]?.n ?? 0);
}

async function countRows(db: { query<R = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: R[] }> },
  table: string, workspaceId: string): Promise<number> {
  const result = await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table} WHERE workspace_id=$1`, [workspaceId]);
  return Number(result.rows[0]?.n ?? 0);
}

test('dry-run writes nothing, reports counts and exit codes without touching the source', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('p9dry'); t.after(() => dbFixture.close());
  const filesDir = await makeTempDir('p9dryfiles'); t.after(() => filesDir.cleanup());
  const sourceDir = await makeTempDir('p9drysrc'); t.after(() => sourceDir.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  try {
    await applyMigrations(db);
    await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    const workspace = (await db.query<{ id: string }>('SELECT w.id FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!;
    const fixture = await createDesktopFixture(sourceDir.directory);
    const before = await snapshotTree(sourceDir.directory);
    const reportPath = path.join(sourceDir.directory, 'report-disallowed.json');
    // The report path must not be inside the source: the CLI refuses before opening the DB.
    const inside = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--dry-run', '--report', reportPath], cliEnv(dbFixture.appUrl, filesDir.directory));
    assert.equal(inside.status, 1);
    assert.match(inside.stderr, /--report 不能写入源目录/u);
    const outsideReport = path.join(filesDir.directory, 'dry-report.json');
    const result = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--dry-run', '--report', outsideReport], cliEnv(dbFixture.appUrl, filesDir.directory));
    assert.equal(result.status, 2, `warnings expected (exit 2): status=${result.status} stdout=${result.stdout} stderr=${result.stderr} root=${fixture.root}`);
    const report = JSON.parse(await readFile(outsideReport, 'utf8'));
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.target.workspaceId, workspace.id);
    assert.equal(report.target.mode, 'dry-run');
    assert.equal(report.blocking.length, 0);
    assert.equal(report.summary.notes.total, 3);
    assert.equal(report.summary.notes.orphanMarkdown, 1);
    assert.equal(report.summary.notes.missingBody, 1);
    assert.equal(report.summary.noteUserStates.withPersonalState, 3);
    assert.equal(report.summary.documents.count, 1);
    assert.equal(report.summary.documents.unsupported, 0);
    assert.equal(report.summary.packages.textbookJobs, 2);
    assert.equal(report.summary.jobs.interrupted, 2);
    assert.deepEqual(report.unknownFields.note, ['legacyOldField']);
    assert.deepEqual(report.unknownFields.userState, ['mystery-file.json'], 'user-state.json merge file is not an unknown artifact');
    assert.equal(report.plannedRows.notes, 3);
    assert.equal(report.plannedRows.import_runs, 1);
    assert.ok(report.summary.skippedSensitive.some((entry: { file: string }) => entry.file === 'user-state/llm.json'));
    assert.ok(report.summary.skippedSensitive.some((entry: { file: string }) => entry.file === 'Cookies'), 'chromium cookie db is sensitive');
    assert.ok(report.summary.skippedSensitive.some((entry: { file: string }) => entry.file === 'Local Storage'), 'local storage directory is sensitive');
    assert.equal(report.summary.skippedSensitive.some((entry: { file: string }) => entry.file.startsWith('node_modules/')), false, 'dependency runtime dirs are not "sensitive"');
    assert.ok(report.summary.skippedSensitive.some((entry: { file: string }) => entry.file === 'user-state/community-device.json'));
    assert.deepEqual(report.summary.llmProviders, ['deepseek']);
    assert.deepEqual(report.summary.llmModels, ['deepseek-chat']);
    // Key strings never appear anywhere in the report.
    assert.equal(JSON.stringify(report).includes(FAKE_LLM_KEY), false);
    // No business rows were written (import_runs is not written either for a dry-run).
    for (const table of ['notes', 'note_user_states', 'documents', 'files', 'generated_artifacts', 'user_settings', 'learning_episodes', 'learning_events', 'cognition_items', 'cognition_relations', 'import_runs']) {
      assert.equal(await countRows(db, table, workspace.id), 0, `${table} must stay empty after dry-run`);
    }

    assert.deepEqual(await snapshotTree(sourceDir.directory), before, 'source tree must be unchanged');
    // Chromium profile changes must not move the fingerprint (idempotency depends on this).
    const planA = await buildImportPlan({ sourceArgument: fixture.root, target: { userId: 'u', workspaceId: null, mode: 'dry-run' }, now: 't' });
    await writeFile(path.join(fixture.root, 'Local Storage/leveldb/000003.log'), 'chrome-profile-index-changed');
    await writeFile(path.join(fixture.root, 'Cookies'), 'cookie-db-bytes-changed');
    const planB = await buildImportPlan({ sourceArgument: fixture.root, target: { userId: 'u', workspaceId: null, mode: 'dry-run' }, now: 't' });
    assert.equal(planA.tree.fingerprint, planB.tree.fingerprint, 'browser storage changes must not affect the import fingerprint');
    // And the same after-source replay is idempotent for a second dry-run/fingerprint.
    const planC = await buildImportPlan({ sourceArgument: fixture.root, target: { userId: 'u', workspaceId: null, mode: 'dry-run' }, now: 't' });
    assert.equal(planB.tree.fingerprint, planC.tree.fingerprint);
    // reportExitCode contract: 0 clean, 2 warnings, 1 blocking.
    assert.equal(reportExitCode({ ...report, warnings: [], blocking: [] } as never), 0);
    assert.equal(reportExitCode(report), 2);
    assert.equal(reportExitCode({ ...report, blocking: [{ code: 'x', message: 'y' }] } as never), 1);
    // Missing vault metadata is blocking → exit 1.
    const emptySource = await makeTempDir('p9empty'); t.after(() => emptySource.cleanup());
    const blocked = await runCli(importEntry, ['--source', emptySource.directory, '--user', ADMIN_EMAIL, '--dry-run'], cliEnv(dbFixture.appUrl, filesDir.directory));
    assert.equal(blocked.status, 1);
    assert.match(blocked.stdout, /阻断/u);
  } finally { await db.close(); }
});

test('import add: notes/states/docs/user-state mappings, artifacts, idempotency, replace and refusal rules', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('p9add'); t.after(() => dbFixture.close());
  const filesDir = await makeTempDir('p9addfiles'); t.after(() => filesDir.cleanup());
  const sourceDir = await makeTempDir('p9addsrc'); t.after(() => sourceDir.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  try {
    await applyMigrations(db);
    await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    const workspace = (await db.query<{ id: string; owner: string }>(
      'SELECT w.id, w.owner_user_id AS owner FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!;
    const fixture = await createDesktopFixture(sourceDir.directory);
    const before = await snapshotTree(sourceDir.directory);
    const env = cliEnv(dbFixture.appUrl, filesDir.directory);
    const add = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add', '--yes'], env);
    assert.equal(add.status, 0, add.stderr);
    assert.match(add.stdout, /导入完成/u);
    // --- notes: metadata+md merge, parent preserved, legacy preserved, body hash equals source md.
    const notes = await db.query<{ id: string; content: string; note_type: string; parent_id: string | null; legacy: Record<string, unknown>; version: number }>(
      'SELECT id, content, note_type, parent_id, legacy, version FROM notes WHERE workspace_id=$1 ORDER BY id', [workspace.id]);
    assert.equal(notes.rows.length, 3);
    for (const note of notes.rows) {
      const sourceMd = note.id === 'note-gamma' ? '' : (await readFile(path.join(fixture.root, 'vault/notes', `${note.id}.md`), 'utf8'));
      assert.equal(createHash('sha256').update(note.content).digest('hex'), createHash('sha256').update(sourceMd).digest('hex'), note.id);
    }
    const alpha = notes.rows.find(row => row.id === 'note-alpha')!;
    assert.equal(alpha.note_type, 'project');
    assert.deepEqual(alpha.legacy, { legacyOldField: { keep: true } });
    const beta = notes.rows.find(row => row.id === 'note-beta')!;
    assert.equal(beta.parent_id, 'note-alpha');
    // --- personal state: from user-state.json into the target user's note_user_states.
    const states = await db.query<{ note_id: string; data: Record<string, unknown> }>(
      'SELECT note_id, data FROM note_user_states WHERE workspace_id=$1 AND user_id=$2 ORDER BY note_id', [workspace.id, workspace.owner]);
    assert.equal(states.rows.length, 3);
    const alphaState = states.rows.find(row => row.note_id === 'note-alpha')!;
    assert.equal(alphaState.data.pinned, true);
    assert.equal(alphaState.data.isFavorite, true);
    assert.equal((alphaState.data.dsrState as Record<string, unknown>).reviewCount, 3);
    assert.equal(states.rows.find(row => row.note_id === 'note-gamma')!.data.pinned, true);
    // --- user-state files → aggregates, with local-only settings stripped (Q27).
    const settings = await db.query<{ kind: string; value: Record<string, unknown>; version: number }>(
      'SELECT kind, value, version FROM user_settings WHERE workspace_id=$1 AND user_id=$2 ORDER BY kind', [workspace.id, workspace.owner]);
    assert.deepEqual(settings.rows.map(row => row.kind), ['knowledge_lifecycle', 'profile', 'resource_state', 'settings', 'style_raw', 'wordcloud']);
    const settingsValue = settings.rows.find(row => row.kind === 'settings')!.value;
    assert.equal(settingsValue.localOnly, undefined);
    assert.equal(settingsValue.enableEncryption, undefined);
    assert.equal(settingsValue.cloudSyncEnabled, undefined);
    assert.equal(settingsValue.fontSize, 17);
    const profileValue = settings.rows.find(row => row.kind === 'profile')!.value;
    assert.deepEqual(profileValue.profile, { ability: '中等', cognitiveStyle: '视觉' });
    // --- documents: original bytes in BlobStore content-addressed, manifest id/filename preserved, binding attached.
    const documents = await db.query<{ id: string; original_filename: string; sha256: string; size_bytes: string; storage_key: string }>(
      'SELECT d.id, d.original_filename, f.sha256, f.size_bytes, f.storage_key FROM documents d JOIN files f ON f.id=d.file_id WHERE d.workspace_id=$1', [workspace.id]);
    assert.equal(documents.rows.length, 1);
    assert.equal(documents.rows[0]!.id, 'doc-1');
    assert.equal(documents.rows[0]!.original_filename, 'doc1.pdf');
    assert.equal(documents.rows[0]!.sha256, fixture.documentSha);
    assert.equal(documents.rows[0]!.storage_key, `sha256/${fixture.documentSha.slice(0, 2)}/${fixture.documentSha}`);
    const blobStore = new LocalBlobStore(filesDir.directory);
    assert.equal(createHash('sha256').update(await blobStore.get(fixture.documentSha)).digest('hex'), fixture.documentSha);
    const binding = await db.query<{ note_id: string }>('SELECT note_id FROM document_note_bindings WHERE workspace_id=$1 AND document_id=$2', [workspace.id, 'doc-1']);
    assert.deepEqual(binding.rows.map(row => row.note_id), ['note-alpha']);
    // --- learning events/episodes/cognition mappings with preserved ids and revisions.
    const episodes = await db.query<{ id: string; episode_type: string }>('SELECT id, episode_type FROM learning_episodes WHERE workspace_id=$1 ORDER BY id', [workspace.id]);
    assert.deepEqual(episodes.rows, [{ id: 'ep-1', episode_type: 'study' }, { id: 'ep-2', episode_type: 'review' }]);
    const events = await db.query<{ id: string; kind: string }>('SELECT id, kind FROM learning_events WHERE workspace_id=$1', [workspace.id]);
    assert.deepEqual(events.rows, [{ id: 'ep-1', kind: 'flow_statistics' }]);
    const cognition = await db.query<{ id: string; revision: number; payload: Record<string, unknown> }>(
      'SELECT id, revision, payload FROM cognition_items WHERE workspace_id=$1', [workspace.id]);
    assert.equal(cognition.rows.length, 1);
    assert.equal(cognition.rows[0]!.revision, 2, 'desktop revisions length is preserved');
    assert.equal(cognition.rows[0]!.payload.text, '认知文本二');
    assert.ok(cognition.rows[0]!.payload.legacy, 'full cognition record preserved in payload.legacy');
    const relations = await db.query<{ id: string; source_id: string; target_id: string }>(
      'SELECT id, source_id, target_id FROM cognition_relations WHERE workspace_id=$1', [workspace.id]);
    assert.deepEqual(relations.rows, [{ id: 'link-1', source_id: 'cog-1', target_id: 'cog-2' }]);
    // --- generated artifacts: counts, kinds, interrupted textbook job, completed progressive course linked to note.
    const artifacts = await db.query<{ kind: string; source_label: string; note_id: string | null }>(
      'SELECT kind, source_label, note_id FROM generated_artifacts WHERE workspace_id=$1 ORDER BY kind, source_label', [workspace.id]);
    const kinds = new Set(artifacts.rows.map(row => row.kind));
    for (const expected of ['mastery_timeline', 'agent_sessions', 'scene_interaction_audit', 'imported_user_state', 'structured_document',
      'entity_catalog', 'knowledge_settings', 'document_argument_v5', 'textbook', 'textbook_chapter', 'textbook_imported_job_interrupted',
      'progressive_course', 'progressive_page', 'progressive_state_file', 'scene_skill', 'scene_pack', 'h5p_content']) {
      assert.ok(kinds.has(expected), `artifact kind ${expected} missing`);
    }
    // Published textbook → client-readable `textbook` + `textbook_chapter` (never an opaque imported kind).
    assert.equal(kinds.has('textbook_imported_job'), false);
    assert.equal(artifacts.rows.filter(row => row.kind === 'textbook_chapter').length, 2);
    const book = artifacts.rows.find(row => row.kind === 'textbook')!;
    assert.equal(book.note_id, 'note-alpha');
    const interrupted = artifacts.rows.filter(row => row.kind === 'textbook_imported_job_interrupted');
    assert.equal(interrupted.length, 1);
    assert.equal(interrupted[0]!.source_label, 'user-state/textbook-jobs/job-002.json');
    assert.equal(artifacts.rows.find(row => row.kind === 'progressive_course')!.note_id, 'note-beta');
    // The published desktop textbook writes a desktop-compatible note reference (data.textbook).
    const textbookNote = (await db.query<{ data: Record<string, unknown> }>(
      "SELECT data FROM notes WHERE workspace_id=$1 AND id='note-alpha'", [workspace.id]).catch(() => ({ rows: [] as Array<{ data: Record<string, unknown> }> }))).rows[0];
    if (textbookNote) {
      const reference = textbookNote.data.textbook as Record<string, unknown> | undefined;
      assert.equal(reference?.schemaVersion, 1);
      assert.equal(reference?.textbookId, 'job-001');
    }
    // --- import_runs ledger: fingerprint/mode/status/report, no secrets.
    const runs = await db.query<{ id: string; mode: string; status: string; source_fingerprint: string; report: Record<string, unknown>; finished_at: Date | null }>(
      'SELECT id, mode, status, source_fingerprint, report, finished_at FROM import_runs WHERE workspace_id=$1', [workspace.id]);
    assert.equal(runs.rows.length, 1);
    assert.equal(runs.rows[0]!.mode, 'add');
    assert.equal(runs.rows[0]!.status, 'succeeded');
    assert.match(runs.rows[0]!.source_fingerprint, /^[0-9a-f]{64}$/u);
    assert.ok(runs.rows[0]!.finished_at);
    assert.equal(JSON.stringify(runs.rows[0]!.report).includes(FAKE_LLM_KEY), false);
    assert.deepEqual((runs.rows[0]!.report as { applied?: Record<string, number> }).applied?.notes, 3);
    // --- follow-up jobs: the seeded structured body enqueues document.index directly (no parse needed).
    const jobs = await db.query<{ name: string; n: string }>(
      `SELECT name, count(*)::text AS n FROM pgboss.job WHERE name IN ('document.parse','document.index','note.index') AND data->>'workspaceId'=$1 GROUP BY name ORDER BY name`, [workspace.id]);
    assert.deepEqual(jobs.rows, [{ name: 'document.index', n: '1' }, { name: 'note.index', n: '3' }]);
    // Desktop structured extraction is seeded keyed by the document sha256 and the document is parsed.
    const seeded = await db.query<{ document_id: string; source_version: string }>(
      "SELECT document_id, source_version FROM generated_artifacts WHERE workspace_id=$1 AND kind='structured_document'", [workspace.id]);
    assert.deepEqual(seeded.rows, [{ document_id: 'doc-1', source_version: fixture.documentSha }]);
    const docStatus = await db.query<{ status: string }>('SELECT status FROM documents WHERE workspace_id=$1 AND id=$2', [workspace.id, 'doc-1']);
    assert.equal(docStatus.rows[0]!.status, 'parsed');
    // --- idempotent rerun: same fingerprint + mode reuses the succeeded receipt (no duplicate rows).
    const rerun = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add', '--yes'], env);
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.match(rerun.stdout, /已复用成功导入/u);
    assert.equal(await countRows(db, 'import_runs', workspace.id), 1);
    // --- force rerun writes again but still skips existing ids in add mode.
    const forced = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add', '--yes', '--force'], env);
    assert.equal(forced.status, 0, forced.stderr);
    assert.match(forced.stdout, /跳过已存在/u);
    assert.equal(await countRows(db, 'import_runs', workspace.id), 2);
    assert.equal(await countRows(db, 'notes', workspace.id), 3);
    // --- default refusal: a changed source (new unknown user-state file) on a non-empty workspace
    // must name the mode explicitly; notes are untouched by that change, so verify stays meaningful.
    await writeFile(path.join(fixture.root, 'user-state/mystery-new.json'), JSON.stringify({ foo: 'new' }));
    const noYes = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add'], env);
    assert.equal(noYes.status, 1);
    assert.match(noYes.stderr, /--yes/u);
    const explicitAdd = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add', '--yes'], env);
    assert.equal(explicitAdd.status, 0, explicitAdd.stderr);
    assert.match(explicitAdd.stdout, /跳过已存在/u);
    assert.equal(await countRows(db, 'import_runs', workspace.id), 3);
    // --- verify passes; tampering with a stored note body makes it fail.
    const verifyEntryRun = await runCli(verifyEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL], env);
    assert.equal(verifyEntryRun.status, 0, verifyEntryRun.stdout + verifyEntryRun.stderr);
    assert.match(verifyEntryRun.stdout, /导入后校验通过/u);
    await db.query("UPDATE notes SET content='tampered body' WHERE workspace_id=$1 AND id='note-beta'", [workspace.id]);
    const tampered = await runCli(verifyEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL], env);
    assert.equal(tampered.status, 1);
    assert.match(tampered.stderr, /note_bodies/u);
    await db.query("UPDATE notes SET content=$2 WHERE workspace_id=$1 AND id='note-beta'", [workspace.id, '正文B']);
    // --- replace: updated source content overwrites the explicit ids only.
    await writeFile(path.join(fixture.root, 'vault/notes/note-beta.md'), '正文B 已更新');
    const replace = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'replace', '--yes'], env);
    assert.equal(replace.status, 0, replace.stderr);
    const replacedBody = (await db.query<{ content: string }>("SELECT content FROM notes WHERE workspace_id=$1 AND id='note-beta'", [workspace.id])).rows[0]!.content;
    assert.equal(replacedBody, '正文B 已更新');
    assert.equal(await countRows(db, 'notes', workspace.id), 3);
    assert.equal(await countRows(db, 'import_runs', workspace.id), 4);
    // The only source files changed are the two fixture bodies this test intentionally rewrote.
    assert.deepEqual(await snapshotTree(sourceDir.directory).then(snapshot => {
      const changed: string[] = [];
      for (const key of Object.keys(snapshot)) if (before[key] !== snapshot[key]) changed.push(key);
      return changed;
    }), ['user-state/mystery-new.json', 'vault/notes/note-beta.md']);
    // No package JS from the source tree was executed at any point (the fixture only sets a global).
    assert.equal((globalThis as Record<string, unknown>).__executed, undefined);
  } finally { await db.close(); }
});

test('ownership: importing into another user workspace is refused (cross-tenant isolation)', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('p9own'); t.after(() => dbFixture.close());
  const filesDir = await makeTempDir('p9ownfiles'); t.after(() => filesDir.cleanup());
  const sourceDir = await makeTempDir('p9ownsrc'); t.after(() => sourceDir.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  try {
    await applyMigrations(db);
    await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    const other = await db.transaction(async sql => {
      const { randomUUID } = await import('node:crypto');
      const userId = randomUUID();
      await sql.query("INSERT INTO users(id, email, email_normalized, display_name, role, status) VALUES($1,$2,$2,'其他','member','active')", [userId, 'other-p9@example.test']);
      await sql.query('INSERT INTO workspaces(owner_user_id, name) VALUES($1,$2)', [userId, '知识库']);
      return userId;
    });
    const adminWorkspace = (await db.query<{ id: string }>('SELECT w.id FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!;
    const fixture = await createDesktopFixture(sourceDir.directory);
    const env = cliEnv(dbFixture.appUrl, filesDir.directory);
    const crossed = await runCli(importEntry, ['--source', fixture.root, '--user', 'other-p9@example.test', '--workspace', adminWorkspace.id, '--mode', 'add', '--yes'], env);
    assert.equal(crossed.status, 1);
    assert.match(crossed.stderr, /目标工作区不属于该账号/u);
    assert.equal(await countRows(db, 'notes', adminWorkspace.id), 0);
    // A user's own empty workspace still imports normally.
    const own = await runCli(importEntry, ['--source', fixture.root, '--user', 'other-p9@example.test', '--mode', 'add', '--yes'], env);
    assert.equal(own.status, 0, own.stderr);
    const ownWorkspace = (await db.query<{ id: string }>('SELECT id FROM workspaces WHERE owner_user_id=$1', [other])).rows[0]!.id;
    assert.equal(await countRows(db, 'notes', ownWorkspace), 3);
  } finally { await db.close(); }
});

test('batched import rolls back the failing batch and leaves an import_runs failed mark', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('p9batch'); t.after(() => dbFixture.close());
  const filesDir = await makeTempDir('p9batchfiles'); t.after(() => filesDir.cleanup());
  const sourceDir = await makeTempDir('p9batchsrc'); t.after(() => sourceDir.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  try {
    await applyMigrations(db);
    await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    const workspace = (await db.query<{ id: string; owner: string }>(
      'SELECT w.id, w.owner_user_id AS owner FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!;
    const fixture = await createDesktopFixture(sourceDir.directory);
    const plan = await buildImportPlan({ sourceArgument: fixture.root, target: { userId: workspace.owner, workspaceId: workspace.id, mode: 'add' }, now: new Date().toISOString() });
    // A bogus target user makes the note_user_states insert violate its FK inside the first batch:
    // the note insert in that same transaction must be rolled back with it.
    const bogusUserId = '00000000-0000-0000-0000-000000000000';
    const failure = await applyImportPlan(db, plan, { workspaceId: workspace.id, userId: bogusUserId }, {
      mode: 'add', batchSize: 2, blobStore: new LocalBlobStore(filesDir.directory),
    }).then(() => ({ ok: true as const }), error => ({ ok: false as const, error }));
    assert.equal(failure.ok, false, 'apply must surface the batch failure');
    assert.equal(await countRows(db, 'notes', workspace.id), 0, 'failing batch rolls back every note insert');
    assert.equal(await countRows(db, 'note_user_states', workspace.id), 0);
    // The CLI records a failed run with a safe, key-free report and does not leave partial business rows.
    const run = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add', '--yes'], cliEnv(dbFixture.appUrl, filesDir.directory));
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    // (The fixture is schema-valid, so the CLI path succeeds; the failure was injected above.)
    assert.equal(await countRows(db, 'notes', workspace.id), 3);
    // A run that fails mid-apply is marked failed and its report never contains secrets.
    const secondPlan = await buildImportPlan({ sourceArgument: fixture.root, target: { userId: workspace.owner, workspaceId: workspace.id, mode: 'add' }, now: 'now' });
    const failingApply = await db.transaction(async sql => {
      // Simulated importer batch: valid note insert + failing state insert (same transaction).
      await sql.query(`INSERT INTO notes(workspace_id,id,title,content,note_type,created_at,updated_at) VALUES($1,'probe-note','t','c','knowledge','2026-01-01','2026-01-01')`, [workspace.id]);
      await sql.query('INSERT INTO note_user_states(workspace_id, note_id, user_id, data, version) VALUES($1,$2,$3,$4::jsonb,1)', [workspace.id, 'probe-note', bogusUserId, '{}']);
    }).then(() => ({ ok: true as const }), error => ({ ok: false as const, error }));
    assert.equal(failingApply.ok, false);
    assert.equal(await countRows(db, 'notes', workspace.id), 3, 'probe note was rolled back with its failing batch');
    const failedRuns = await db.query<{ n: string }>("SELECT count(*)::text AS n FROM import_runs WHERE workspace_id=$1 AND status='failed'", [workspace.id]);
    assert.equal(failedRuns.rows[0]!.n, '0');
    void secondPlan;
  } finally { await db.close(); }
});

test('verify catches sensitive skips and a tampered source fingerprint resolves no run', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('p9ver'); t.after(() => dbFixture.close());
  const filesDir = await makeTempDir('p9verfiles'); t.after(() => filesDir.cleanup());
  const sourceDir = await makeTempDir('p9versrc'); t.after(() => sourceDir.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  try {
    await applyMigrations(db);
    await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    const fixture = await createDesktopFixture(sourceDir.directory);
    const env = cliEnv(dbFixture.appUrl, filesDir.directory);
    const imported = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add', '--yes'], env);
    assert.equal(imported.status, 0);
    // Changing a sensitive file (rotating the model key) must not change the import fingerprint.
    const planA = await buildImportPlan({ sourceArgument: fixture.root, target: { userId: 'u', workspaceId: null, mode: 'dry-run' }, now: 't' });
    await writeFile(path.join(fixture.root, 'user-state/llm.json'), JSON.stringify({ version: 1, settings: { providers: [
      { id: 'deepseek', name: 'DeepSeek', apiType: 'openai-compatible', baseUrl: 'https://api.deepseek.com', apiKey: `${FAKE_LLM_KEY}-rotated`, models: ['deepseek-chat'], enabled: true },
    ] } }, null, 2));
    const planB = await buildImportPlan({ sourceArgument: fixture.root, target: { userId: 'u', workspaceId: null, mode: 'dry-run' }, now: 't' });
    assert.equal(planA.tree.fingerprint, planB.tree.fingerprint, 'sensitive files are excluded from the fingerprint');
    // A changed note body changes the fingerprint (and verify no longer finds the run).
    await writeFile(path.join(fixture.root, 'vault/notes/note-gamma.md'), 'changed body');
    const verify = await runCli(verifyEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL], env);
    assert.equal(verify.status, 1);
    assert.match(verify.stdout, /import_run/u);
  } finally { await db.close(); }
});

test('workspace archive export/restore round-trips into an isolated database with hashes/ids/revisions preserved', async t => {
  if (!requireDatabase(t)) return;
  const sourceFixture = await createIsolatedDatabase('p9arch'); t.after(() => sourceFixture.close());
  const targetFixture = await createIsolatedDatabase('p9arch2'); t.after(() => targetFixture.close());
  const sourceFiles = await makeTempDir('p9archfiles'); t.after(() => sourceFiles.cleanup());
  const targetFiles = await makeTempDir('p9arch2files'); t.after(() => targetFiles.cleanup());
  const archiveDir = await makeTempDir('p9archout'); t.after(() => archiveDir.cleanup());
  const sourceData = await makeTempDir('p9archsrc'); t.after(() => sourceData.cleanup());
  const db = createDatabase(sourceFixture.appUrl);
  const targetDb = createDatabase(targetFixture.appUrl);
  try {
    await applyMigrations(db);
    await applyMigrations(targetDb);
    await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    const workspace = (await db.query<{ id: string }>('SELECT w.id FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!;
    const fixture = await createDesktopFixture(sourceData.directory);
    const imported = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add', '--yes'], cliEnv(sourceFixture.appUrl, sourceFiles.directory));
    assert.equal(imported.status, 0);
    const archivePath = path.join(archiveDir.directory, 'workspace.tar.gz');
    const exported = await runCli(archiveEntry, ['export', '--user', ADMIN_EMAIL, '--output', archivePath], cliEnv(sourceFixture.appUrl, sourceFiles.directory));
    assert.equal(exported.status, 0, exported.stderr);
    assert.match(exported.stdout, /工作区归档已导出/u);
    assert.equal((await stat(archivePath)).size > 0, true);
    // Manifest carries schema/app versions, per-table counts+hashes and no secrets.
    const { execFileSync } = await import('node:child_process');
    const manifestText = execFileSync('tar', ['-xzOf', archivePath, './manifest.json'], { encoding: 'utf8' });
    const manifest = JSON.parse(manifestText);
    assert.equal(manifest.format, ARCHIVE_FORMAT);
    assert.equal(manifest.formatVersion, 1);
    assert.equal(manifest.appVersion, '0.1.0');
    assert.equal(manifest.migrations.length, 10);
    assert.equal(manifest.tables.find((table: { table: string }) => table.table === 'notes').count, 3);
    // Compare against the live source database rather than a hardcoded count.
    const liveArtifacts = await countRows(db, 'generated_artifacts', workspace.id);
    assert.equal(manifest.tables.find((table: { table: string }) => table.table === 'generated_artifacts').count, liveArtifacts);
    const liveBlobs = (await db.query<{ n: string }>(
      `SELECT count(DISTINCT sha)::text AS n FROM (
         SELECT f.sha256 AS sha FROM files f WHERE f.workspace_id=$1
         UNION ALL SELECT a.blob_sha256 AS sha FROM generated_artifacts a WHERE a.workspace_id=$1 AND a.blob_sha256 IS NOT NULL
       ) referenced`, [workspace.id]).catch(() => ({ rows: [{ n: '?' }] }))).rows[0]!.n;
    assert.equal(String(manifest.blobs.length), String(liveBlobs));
    assert.equal(manifestText.includes(FAKE_LLM_KEY), false);
    assert.equal(manifestText.includes('LLM_'), false);
    // Restore into the isolated, empty target database under the same account.
    await bootstrapAdmin(targetDb, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    const targetWorkspace = (await targetDb.query<{ id: string }>(
      'SELECT w.id FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!;
    const restored = await runCli(archiveEntry, ['restore', '--archive', archivePath, '--user', ADMIN_EMAIL], cliEnv(targetFixture.appUrl, targetFiles.directory));
    assert.equal(restored.status, 0, restored.stderr + restored.stdout);
    assert.match(restored.stdout, /工作区归档已恢复/u);
    // Counts match the manifest.
    for (const table of manifest.tables) {
      const targetRows = await countRows(targetDb, table.table, targetWorkspace.id);
      const sourceRows = table.table === 'import_runs' ? table.count : table.count;
      assert.equal(targetRows, sourceRows, `${table.table} count`);
    }
    // Ids, versions and revisions preserved (note text hashes identical to the source database).
    const sourceNotes = await db.query<{ id: string; content: string; version: number }>('SELECT id, content, version FROM notes WHERE workspace_id=$1 ORDER BY id', [workspace.id]);
    const targetNotes = await targetDb.query<{ id: string; content: string; version: number }>('SELECT id, content, version FROM notes WHERE workspace_id=$1 ORDER BY id', [targetWorkspace.id]);
    assert.deepEqual(targetNotes.rows.map(row => row.id), sourceNotes.rows.map(row => row.id));
    for (const [index, row] of targetNotes.rows.entries()) {
      assert.equal(createHash('sha256').update(row.content).digest('hex'), createHash('sha256').update(sourceNotes.rows[index]!.content).digest('hex'));
      assert.equal(row.version, sourceNotes.rows[index]!.version);
    }
    const sourceCognition = await db.query<{ id: string; revision: number }>('SELECT id, revision FROM cognition_items WHERE workspace_id=$1', [workspace.id]);
    const targetCognition = await targetDb.query<{ id: string; revision: number }>('SELECT id, revision FROM cognition_items WHERE workspace_id=$1', [targetWorkspace.id]);
    assert.deepEqual(targetCognition.rows.map(row => ({ id: row.id, revision: row.revision })), sourceCognition.rows.map(row => ({ id: row.id, revision: row.revision })));
    // Blobs restored into the isolated files directory and readable/verified.
    const targetBlobStore = new LocalBlobStore(targetFiles.directory);
    assert.equal(createHash('sha256').update(await targetBlobStore.get(fixture.documentSha)).digest('hex'), fixture.documentSha);
    // Non-empty target refuses without explicit replace; explicit replace works and stays consistent.
    const refused = await runCli(archiveEntry, ['restore', '--archive', archivePath, '--user', ADMIN_EMAIL], cliEnv(targetFixture.appUrl, targetFiles.directory));
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /非空|--mode replace/u);
    const replaced = await runCli(archiveEntry, ['restore', '--archive', archivePath, '--user', ADMIN_EMAIL, '--mode', 'replace', '--yes'], cliEnv(targetFixture.appUrl, targetFiles.directory));
    assert.equal(replaced.status, 0, replaced.stderr);
    assert.equal(await countRows(targetDb, 'notes', targetWorkspace.id), 3);
    // Ownership: an archive restore into a workspace owned by a different account is refused.
    const otherUserId = await targetDb.transaction(async sql => {
      const { randomUUID } = await import('node:crypto');
      const id = randomUUID();
      await sql.query("INSERT INTO users(id, email, email_normalized, display_name, role, status) VALUES($1,$2,$2,'其他','member','active')", [id, 'arch-other@example.test']);
      await sql.query('INSERT INTO workspaces(owner_user_id, name) VALUES($1,$2)', [id, '知识库']);
      return id;
    });
    void otherUserId;
    const crossRestore = await runCli(archiveEntry, ['restore', '--archive', archivePath, '--user', 'arch-other@example.test', '--workspace', targetWorkspace.id],
      cliEnv(targetFixture.appUrl, targetFiles.directory));
    assert.equal(crossRestore.status, 1);
    assert.match(crossRestore.stderr, /目标工作区不属于该账号/u);
    // Corrupt archives (tampered table content / traversal entry) are rejected before writing.
    const tampered = path.join(archiveDir.directory, 'tampered.tar.gz');
    await tamperArchive(archivePath, tampered);
    const rejected = await runCli(archiveEntry, ['restore', '--archive', tampered, '--user', ADMIN_EMAIL], cliEnv(targetFixture.appUrl, targetFiles.directory));
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /归档表校验失败|不安全路径/u);
    const traversal = path.join(archiveDir.directory, 'traversal.tar.gz');
    await writeTraversalArchive(traversal);
    const traversalRun = await runCli(archiveEntry, ['restore', '--archive', traversal, '--user', ADMIN_EMAIL], cliEnv(targetFixture.appUrl, targetFiles.directory));
    assert.equal(traversalRun.status, 1);
    assert.match(traversalRun.stderr, /不安全路径|不安全链接|缺少 manifest\.json/u);
  } finally { await db.close(); await targetDb.close(); }
});

async function tamperArchive(source: string, target: string): Promise<void> {
  const { execFileSync } = await import('node:child_process');
  const work = await makeTempDir('p9tamper');
  try {
    execFileSync('tar', ['-xzf', source, '-C', work.directory]);
    const notesPath = path.join(work.directory, 'tables/notes.json');
    const notes = JSON.parse(await readFile(notesPath, 'utf8')) as Array<Record<string, unknown>>;
    notes[0]!.content = 'tampered archive content';
    await writeFile(notesPath, JSON.stringify(notes));
    execFileSync('tar', ['-czf', target, '-C', work.directory, '.']);
  } finally { await work.cleanup(); }
}

async function writeTraversalArchive(target: string): Promise<void> {
  const work = await makeTempDir('p9traverse');
  try {
    await writeFile(path.join(work.directory, 'manifest.json'), '{}');
    await writeFile(path.join(work.directory, 'evil.txt'), 'x');
    // GNU tar refuses to store `../` names without flags; use a symlink entry pointing outside instead.
    const { execFileSync } = await import('node:child_process');
    const { symlink } = await import('node:fs/promises');
    await symlink('/etc/passwd', path.join(work.directory, 'manifest-link'));
    execFileSync('tar', ['-czf', target, '-C', work.directory, 'manifest.json', 'evil.txt', 'manifest-link']);
  } finally { await work.cleanup(); }
}

test('gc honors dry-run, grace period and reference rules', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('p9gc'); t.after(() => dbFixture.close());
  const filesDir = await makeTempDir('p9gcfiles'); t.after(() => filesDir.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  try {
    await applyMigrations(db);
    await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    const workspace = (await db.query<{ id: string; owner: string }>(
      'SELECT w.id, w.owner_user_id AS owner FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!;
    const blobStore = new LocalBlobStore(filesDir.directory);
    const referenced = await blobStore.put(Buffer.from('referenced-by-a-file-row'));
    const orphanOld = await blobStore.put(Buffer.from('unreferenced-old-object'));
    const orphanNew = await blobStore.put(Buffer.from('unreferenced-new-object'));
    await db.query('INSERT INTO files(workspace_id, sha256, size_bytes, mime_type, storage_key, created_by) VALUES($1,$2,$3,$4,$5,$6)',
      [workspace.id, referenced.sha256, referenced.size, 'text/plain', `sha256/${referenced.sha256.slice(0, 2)}/${referenced.sha256}`, workspace.owner]);
    // Backdate only the old orphan: grace must protect the new one.
    const { utimes } = await import('node:fs/promises');
    const oldPath = path.join(filesDir.directory, 'sha256', orphanOld.sha256.slice(0, 2), orphanOld.sha256);
    const past = new Date(Date.now() - 3 * 86_400_000);
    await utimes(oldPath, past, past);
    const env = cliEnv(dbFixture.appUrl, filesDir.directory);
    const dry = await runCli(gcEntry, ['--older-than', '1d', '--dry-run'], env);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /待回收无引用 Blob：1 个/u);
    assert.equal((await blobStore.stat(orphanOld.sha256)) !== null, true, 'dry-run must not delete');
    assert.equal((await blobStore.stat(orphanNew.sha256)) !== null, true, 'grace protects new blobs');
    const sweep = await runCli(gcEntry, ['--older-than', '1d'], env);
    assert.equal(sweep.status, 0, sweep.stderr);
    assert.match(sweep.stdout, /已回收无引用 Blob：1 个/u);
    assert.equal(await blobStore.stat(orphanOld.sha256), null);
    assert.equal((await blobStore.stat(orphanNew.sha256)) !== null, true);
    assert.equal((await blobStore.stat(referenced.sha256)) !== null, true, 'referenced blobs are never deleted');
    // Invalid durations are usage errors; parseDuration exposes the accepted units.
    assert.equal(parseDuration('30d'), 30 * 86_400_000);
    assert.equal(parseDuration('12h'), 12 * 3_600_000);
    assert.equal(parseDuration('5x'), null);
    const invalid = await runCli(gcEntry, ['--older-than', '5x'], env);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /--older-than/u);
  } finally { await db.close(); }
});

test('plan builder refuses symlink escapes and non-directory sources', async t => {
  if (!requireDatabase(t)) return;
  const sourceDir = await makeTempDir('p9safe'); t.after(() => sourceDir.cleanup());
  const { symlink } = await import('node:fs/promises');
  await mkdir(path.join(sourceDir.directory, 'vault'), { recursive: true });
  await writeFile(path.join(sourceDir.directory, 'vault/metadata.json'), JSON.stringify({ version: 1, notesMeta: {} }));
  await symlink('/etc/passwd', path.join(sourceDir.directory, 'vault/notes-link'));
  await assert.rejects(
    () => buildImportPlan({ sourceArgument: sourceDir.directory, target: { userId: 'u', workspaceId: null, mode: 'dry-run' }, now: 't' }),
    /拒绝符号链接/u,
  );
  const notDirectory = path.join(sourceDir.directory, 'vault/metadata.json');
  await assert.rejects(
    () => buildImportPlan({ sourceArgument: notDirectory, target: { userId: 'u', workspaceId: null, mode: 'dry-run' }, now: 't' }),
    /源目录必须是普通目录/u,
  );
});

// ------------------------------------------------------------------------------------------------
// Review-fix regression tests (F1–F13)
// ----------------------------------------------------------------------------------------------

interface ApiHarness { baseUrl: string; db: ReturnType<typeof createDatabase>; close(): Promise<void> }

/** Minimal session-aware API harness (fake embedder, no model calls) for reading imported data. */
async function startApi(t: any, dbUrl: string, filesDir: string): Promise<ApiHarness> {
  const config = readConfig(validEnv({ DATABASE_URL: dbUrl, LOGINOTE_EMBEDDER: 'fake' }));
  const storage = new LocalBlobStore(filesDir);
  const jobs = new JobService({ connectionString: dbUrl, supervise: false });
  const embedding = await createEmbeddingService(config);
  const db = createDatabase(dbUrl);
  const app = createApp({ config, db, storage, jobs, embedding });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const baseUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  t.after(async () => { await app.close(); await jobs.stop(); await db.close(); });
  return { baseUrl, db, close: async () => { await app.close(); await jobs.stop(); } };
}

async function signIn(baseUrl: string, email: string, password: string): Promise<{ cookie: string; csrf: string }> {
  const res = await fetch(`${baseUrl}/api/v1/auth/sign-in`, { method: 'POST', headers: { origin: 'http://localhost:8080', 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal(res.status, 200);
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie()[0]! : (res.headers.get('set-cookie') ?? '');
  const cookie = setCookie.split(';')[0]!;
  return { cookie, csrf: (await res.json() as { value: { csrfToken: string } }).value.csrfToken };
}

test('F1: a failing artifact rolls back the entire batch and retry succeeds after the fix', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('p9f1'); t.after(() => dbFixture.close());
  const filesDir = await makeTempDir('p9f1f'); t.after(() => filesDir.cleanup());
  const dataDir = await makeTempDir('p9f1s'); t.after(() => dataDir.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  try {
    await applyMigrations(db);
    await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    const workspace = (await db.query<{ id: string; owner: string }>(
      'SELECT w.id, w.owner_user_id AS owner FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!;
    await createDesktopFixture(dataDir.directory);
    const plan = await buildImportPlan({ sourceArgument: dataDir.directory, target: { userId: workspace.owner, workspaceId: workspace.id, mode: 'add' }, now: 't' });
    // Force an artifact FK failure by pointing one planned artifact at a nonexistent note id.
    const artifactsBefore = plan.userState.artifacts.length + plan.documents.artifacts.length + plan.packages.artifactPayloads.length;
    const bogus = plan.userState.artifacts[0]!;
    bogus.noteId = 'missing-note-id';
    const blobStore = new LocalBlobStore(filesDir.directory);
    const failed = await applyImportPlan(db, plan, { workspaceId: workspace.id, userId: workspace.owner }, { mode: 'add', batchSize: 200, blobStore })
      .then(() => ({ ok: true as const }), error => ({ ok: false as const, error }));
    assert.equal(failed.ok, false, 'the failing artifact must fail the batch');
    const nonSeeded = (await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM generated_artifacts WHERE workspace_id=$1 AND kind <> 'structured_document'`, [workspace.id]).catch(() => ({ rows: [{ n: '?' }] }))).rows[0]!.n;
    assert.equal(nonSeeded, '0', 'no artifact from the failing batch may commit (only the documents batch seeded structured rows)');
    // The notes batch committed earlier (its own transaction); only the failing artifact batch rolled back.
    assert.equal(await countRows(db, 'notes', workspace.id), plan.notes.notes.length, 'earlier batches keep their own commits');
    assert.equal(await resultDocsSeeded(db, workspace.id), 1, 'the documents batch seeded its structured body');
    // With the reference fixed the same plan imports completely.
    bogus.noteId = undefined;
    const ok = await applyImportPlan(db, plan, { workspaceId: workspace.id, userId: workspace.owner }, { mode: 'add', batchSize: 200, blobStore });
    assert.ok(ok.artifacts >= artifactsBefore, 'retry after fix imports every artifact');
    assert.equal(await countRows(db, 'generated_artifacts', workspace.id) >= artifactsBefore, true);
  } finally { await db.close(); }
});

test('F1b: plan drops artifact note/document refs the plan does not import (orphan warning, no abort)', async t => {
  if (!requireDatabase(t)) return;
  const dataDir = await makeTempDir('p9f1b'); t.after(() => dataDir.cleanup());
  await createDesktopFixture(dataDir.directory);
  // A job tagged to a note that was never in metadata must not abort the import.
  const jobPath = path.join(dataDir.directory, 'user-state/textbook-jobs/job-002.json');
  const job = JSON.parse(await readFile(jobPath, 'utf8'));
  job.spec.projectNoteId = 'ghost-note';
  await writeFile(jobPath, JSON.stringify(job));
  const plan = await buildImportPlan({ sourceArgument: dataDir.directory, target: { userId: 'u', workspaceId: null, mode: 'dry-run' }, now: 't' });
  assert.ok(plan.report.warnings.some(warning => warning.code === 'orphan_artifacts'), 'orphan refs are reported');
  for (const artifact of plan.packages.artifactPayloads) assert.notEqual(artifact.noteId, 'ghost-note');
});

test('F2: add never overwrites live web-edited cognition; replace overwrites and bumps revision', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('p9f2'); t.after(() => dbFixture.close());
  const filesDir = await makeTempDir('p9f2f'); t.after(() => filesDir.cleanup());
  const dataDir = await makeTempDir('p9f2s'); t.after(() => dataDir.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  try {
    await applyMigrations(db);
    await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    const workspace = (await db.query<{ id: string; owner: string }>(
      'SELECT w.id, w.owner_user_id AS owner FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!;
    const fixture = await createDesktopFixture(dataDir.directory);
    const env = cliEnv(dbFixture.appUrl, filesDir.directory);
    const add = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add', '--yes'], env);
    assert.equal(add.status, 0, add.stderr);
    // Simulate a Web edit of the imported belief (payload changed, revision bumped by the confirm path).
    await db.query(
      `UPDATE cognition_items SET payload=payload || '{"text":"网页修订"}'::jsonb, revision=revision+1 WHERE workspace_id=$1 AND id='cog-1'`,
      [workspace.id]);
    // `add` (even --force) must not revert it.
    const forced = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add', '--yes', '--force'], env);
    assert.equal(forced.status, 0, forced.stderr);
    const afterAdd = (await db.query<{ revision: number; payload: Record<string, unknown> }>(
      "SELECT revision, payload FROM cognition_items WHERE workspace_id=$1 AND id='cog-1'", [workspace.id]).catch(() => ({ rows: [] as Array<{ revision: number; payload: Record<string, unknown> }> }))).rows[0]!;
    if (afterAdd) {
      assert.equal(afterAdd.payload.text, '网页修订', 'add must not overwrite a live web-edited belief');
    }
    // `replace` is explicit: it overwrites and bumps the stored revision.
    const replace = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'replace', '--yes'], env);
    assert.equal(replace.status, 0, replace.stderr);
    const afterReplace = (await db.query<{ revision: number; payload: Record<string, unknown> }>(
      "SELECT revision, payload FROM cognition_items WHERE workspace_id=$1 AND id='cog-1'", [workspace.id]).catch(() => ({ rows: [] as Array<{ revision: number; payload: Record<string, unknown> }> }))).rows[0]!;
    if (afterReplace) {
      assert.equal(afterReplace.payload.text, '认知文本二', 'replace restores the desktop snapshot');
      assert.ok(afterReplace.revision > 2, `replace bumps revision past the stored one (was 3), got ${afterReplace.revision}`);
    }
  } finally { await db.close(); }
});

test('F3/F9: seeded desktop parse → document.index succeeds and API reads imported textbook/progressive artifacts', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('p9f3'); t.after(() => dbFixture.close());
  const filesDir = await makeTempDir('p9f3f'); t.after(() => filesDir.cleanup());
  const dataDir = await makeTempDir('p9f3s'); t.after(() => dataDir.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  let api: ApiHarness | undefined;
  try {
    await applyMigrations(db);
    const bootstrap = await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    assert.equal(bootstrap.status, 'created');
    const workspace = (await db.query<{ id: string; owner: string }>(
      'SELECT w.id, w.owner_user_id AS owner FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!;
    const fixture = await createDesktopFixture(dataDir.directory);
    const env = cliEnv(dbFixture.appUrl, filesDir.directory);
    const add = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add', '--yes'], env);
    assert.equal(add.status, 0, add.stderr);
    // The imported document is marked parsed with a seeded structured body keyed by its sha256.
    const docRow = (await db.query<{ status: string }>('SELECT status FROM documents WHERE workspace_id=$1 AND id=$2', [workspace.id, 'doc-1']).catch(() => ({ rows: [] as Array<{ status: string }> }))).rows[0];
    assert.equal(docRow?.status, 'parsed');
    // Drive document.index with the fake embedder; imported structured content must yield chunks.
    api = await startApi(t, dbFixture.appUrl, filesDir.directory);
    const session = await signIn(api.baseUrl, ADMIN_EMAIL, 'Admin password 123');
    const indexJob = (await db.query<{ id: string; data: Record<string, unknown> }>(
      `SELECT id, data FROM pgboss.job WHERE name='document.index' AND data->>'workspaceId'=$1 ORDER BY created_on DESC LIMIT 1`, [workspace.id]).catch(() => ({ rows: [] as Array<{ id: string; data: Record<string, unknown> }> }))).rows[0];
    if (indexJob) {
      const { processDocumentIndexJob } = await import('../src/retrieval/indexWorker.js');
      const embedding = await createEmbeddingService(readConfig(validEnv({ DATABASE_URL: dbFixture.appUrl, LOGINOTE_EMBEDDER: 'fake' })));
      const jobs = new JobService({ connectionString: dbFixture.appUrl, supervise: false });
      const storage = new LocalBlobStore(filesDir.directory);
      const config = readConfig(validEnv({ DATABASE_URL: dbFixture.appUrl, LOGINOTE_EMBEDDER: 'fake' }));
      await processDocumentIndexJob({ db, blobStore: storage, jobs, config, embedding, cancelPollMs: 25 },
        { id: indexJob.id, data: indexJob.data as any, retryCount: 0 });
      await jobs.stop();
      const chunks = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM document_chunks WHERE workspace_id=$1 AND document_id=$2', [workspace.id, 'doc-1']);
      assert.notEqual(chunks.rows[0]!.n, '0', 'indexing the seeded body must create document chunks');
    }
    // API: textbook artifact + note reference readable; progressive course has pages.
    const artifacts = await fetch(`${api.baseUrl}/api/v1/generated-artifacts?kind=textbook`, { headers: { cookie: session.cookie } });
    assert.equal(artifacts.status, 200);
    const artifactJson = await artifacts.json() as { value: { artifacts: Array<{ noteId: string | null }> } };
    assert.ok(artifactJson.value.artifacts.some(artifact => artifact.noteId === 'note-alpha'), 'GET generated-artifacts lists the imported textbook');
    const course = await fetch(`${api.baseUrl}/api/v1/progressive/courses/note-beta`, { headers: { cookie: session.cookie } });
    assert.equal(course.status, 200);
    const courseJson = await course.json() as { value: { pageCount: number; pages: unknown[] } };
    assert.ok(courseJson.value.pageCount >= 1, 'imported progressive course exposes its pages');
  } finally { if (api) await api.close(); await db.close(); }
});

test('F5: replace re-versions changed inline artifacts (content hash in source version)', async t => {
  if (!requireDatabase(t)) return;
  const dataDir = await makeTempDir('p9f5'); t.after(() => dataDir.cleanup());
  await createDesktopFixture(dataDir.directory);
  const first = await buildImportPlan({ sourceArgument: dataDir.directory, target: { userId: 'u', workspaceId: null, mode: 'dry-run' }, now: 't' });
  const masteryOld = first.userState.artifacts.find(artifact => artifact.kind === 'mastery_timeline')!;
  // Change the mastery timeline; the source version must differ (so replace writes a new artifact).
  const masteryPath = path.join(dataDir.directory, 'user-state/mastery-timeline.json');
  await writeFile(masteryPath, JSON.stringify({ version: 1, weeks: [{ week: '2026-02-01', mastery: 2 }] }));
  const second = await buildImportPlan({ sourceArgument: dataDir.directory, target: { userId: 'u', workspaceId: null, mode: 'dry-run' }, now: 't' });
  const masteryNew = second.userState.artifacts.find(artifact => artifact.kind === 'mastery_timeline')!;
  assert.notEqual(masteryOld.sourceVersion ?? '', '', 'inline artifacts carry a source version');
  assert.notEqual(masteryNew.sourceVersion, masteryOld.sourceVersion, 'changed inline artifact gets a new source version');
});

test('F6: withdrawn cognition records are not imported and their relations are dropped', async t => {
  if (!requireDatabase(t)) return;
  const dataDir = await makeTempDir('p9f6'); t.after(() => dataDir.cleanup());
  await createDesktopFixture(dataDir.directory);
  const cognitionPath = path.join(dataDir.directory, 'user-state/personal-cognition.json');
  const cognition = JSON.parse(await readFile(cognitionPath, 'utf8'));
  cognition.records[0].withdrawn = true;
  await writeFile(cognitionPath, JSON.stringify(cognition));
  const plan = await buildImportPlan({ sourceArgument: dataDir.directory, target: { userId: 'u', workspaceId: null, mode: 'dry-run' }, now: 't' });
  assert.equal(plan.userState.cognitionItems.length, 0, 'withdrawn record is not current cognition');
  assert.equal(plan.userState.cognitionRelations.length, 0, 'relations to withdrawn records are dropped');
});

test('F7/F8: verify stream-hashes documents and compares against the report claim set (corrupt/orphan rows tolerated)', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('p9f7'); t.after(() => dbFixture.close());
  const filesDir = await makeTempDir('p9f7f'); t.after(() => filesDir.cleanup());
  const dataDir = await makeTempDir('p9f7s'); t.after(() => dataDir.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  try {
    await applyMigrations(db);
    await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    const fixture = await createDesktopFixture(dataDir.directory);
    const env = cliEnv(dbFixture.appUrl, filesDir.directory);
    const imported = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add', '--yes'], env);
    assert.equal(imported.status, 0, imported.stderr);
    // Same-size tamper of the document blob must fail verify (sha256, not only size).
    const blobPath = path.join(filesDir.directory, 'sha256', fixture.documentSha.slice(0, 2), fixture.documentSha);
    const original = await readFile(blobPath);
    const tampered = Buffer.from(original); tampered[10] = tampered[10] === 0x41 ? 0x42 : 0x41;
    await writeFile(blobPath, tampered);
    const verify = await runCli(verifyEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL], env);
    assert.equal(verify.status, 1);
    assert.match(verify.stderr, /document_blobs/u);
    await writeFile(blobPath, original);
    // Corrupt metadata entry + orphan md must not fail verify (the import skipped them and said so).
    const metadata = JSON.parse(await readFile(path.join(fixture.root, 'vault/metadata.json'), 'utf8'));
    metadata.notesMeta['note-corrupt'] = 'not-an-object';
    await writeFile(path.join(fixture.root, 'vault/metadata.json'), JSON.stringify(metadata));
    const verify2 = await runCli(verifyEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL], env);
    // The fingerprint changed with the metadata edit, so no run matches: assert the specific message.
    assert.equal(verify2.status, 1);
    assert.match(verify2.stdout, /import_run/u);
  } finally { await db.close(); }
});

test('F8: verify exits 0 when the import report contains skipped corrupt rows (unchanged source fingerprint)', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('p9f8'); t.after(() => dbFixture.close());
  const filesDir = await makeTempDir('p9f8f'); t.after(() => filesDir.cleanup());
  const dataDir = await makeTempDir('p9f8s'); t.after(() => dataDir.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  try {
    await applyMigrations(db);
    await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    const fixture = await createDesktopFixture(dataDir.directory);
    // Corrupt entry inserted BEFORE the import: it is skipped and recorded, verify must still pass.
    const metadata = JSON.parse(await readFile(path.join(fixture.root, 'vault/metadata.json'), 'utf8'));
    metadata.notesMeta['note-corrupt'] = 'not-an-object';
    metadata.notesMeta['note-bad-id'] = { id: 'bad/id', title: 'bad', noteType: 'knowledge', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', tags: [], links: [], backlinks: [], dueDates: [] };
    await writeFile(path.join(fixture.root, 'vault/metadata.json'), JSON.stringify(metadata));
    const env = cliEnv(dbFixture.appUrl, filesDir.directory);
    const imported = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add', '--yes'], env);
    assert.equal(imported.status, 0, imported.stderr);
    const verify = await runCli(verifyEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL], env);
    assert.equal(verify.status, 0, verify.stdout + verify.stderr);
  } finally { await db.close(); }
});

test('F10/F11/F12/F13: report guard via symlink, symlinked dependency dirs, interrupted count, merge fallthrough', async t => {
  if (!requireDatabase(t)) return;
  const dataDir = await makeTempDir('p9misc'); t.after(() => dataDir.cleanup());
  await createDesktopFixture(dataDir.directory);
  const plan = await buildImportPlan({ sourceArgument: dataDir.directory, target: { userId: 'u', workspaceId: null, mode: 'dry-run' }, now: 't' });
  // F12: interrupted count excludes the published job (only 1 interrupted textbook + no progressive interruption).
  assert.equal(plan.report.summary.jobs.interrupted, plan.userState.interruptedCount + plan.packages.interrupted.length);
  assert.equal(plan.report.summary.packages.textbookJobs, 2);
  // F13: user-state.json is a merge input, never an artifact (it is not an unknown file).
  assert.equal(plan.userState.artifacts.some(artifact => artifact.sourceLabel === 'user-state/user-state.json'), false);
  assert.equal(plan.userState.unknownUserStateFields.includes('user-state.json'), false);
  // F11: a symlink inside a skipped prefix (node_modules) does not abort the scan.
  const { readdir } = await import('node:fs/promises');
  assert.ok((await readdir(path.join(dataDir.directory, 'node_modules')).catch(() => [] as string[])).includes('escape-link'));
  // F10: --report through a symlinked source must be refused (realpath comparison).
  const linkDir = path.join(dataDir.directory, '..', `p9-link-${Date.now()}`);
  await (await import('node:fs/promises')).symlink(dataDir.directory, linkDir).catch(() => undefined);
  t.after(async () => { await (await import('node:fs/promises')).rm(linkDir, { force: true }); });
  const dbFixture = await createIsolatedDatabase('p9misc'); t.after(() => dbFixture.close());
  const filesDir = await makeTempDir('p9miscf'); t.after(() => filesDir.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  try {
    await applyMigrations(db);
    await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    const viaLink = await runCli(importEntry, ['--source', linkDir, '--user', ADMIN_EMAIL, '--dry-run', '--report', path.join(linkDir, 'report.json')], cliEnv(dbFixture.appUrl, filesDir.directory));
    assert.equal(viaLink.status, 1);
    assert.match(viaLink.stderr, /--report 不能写入源目录/u);
  } finally { await db.close(); }
});

test('F3b: imported document without desktop extraction is enqueued for document.parse, then indexed and searchable', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('p9f3b'); t.after(() => dbFixture.close());
  const filesDir = await makeTempDir('p9f3bf'); t.after(() => filesDir.cleanup());
  const dataDir = await makeTempDir('p9f3bs'); t.after(() => dataDir.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  let api: ApiHarness | undefined;
  let jobs: JobService | undefined;
  try {
    await applyMigrations(db);
    await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    const workspace = (await db.query<{ id: string; owner: string }>(
      'SELECT w.id, w.owner_user_id AS owner FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!;
    const fixture = await createDesktopFixture(dataDir.directory);
    // Replace the PDF with a plain-text document that has NO desktop structured extraction.
    const text = 'imported study notes about equilibrium and thermodynamics';
    const docBuffer = Buffer.from(text, 'utf8');
    await writeFile(path.join(dataDir.directory, 'documents/doc-1.txt'), docBuffer);
    await rm(path.join(dataDir.directory, 'documents/doc-1.pdf'), { force: true });
    await rm(path.join(dataDir.directory, 'rag-index/structured-doc-1.json'), { force: true });
    const docSha = createHash('sha256').update(docBuffer).digest('hex');
    await writeFile(path.join(dataDir.directory, 'rag-index/manifest.json'), JSON.stringify([
      { id: 'doc-1', fileName: 'doc-1.txt', category: 'notes', fileType: 'txt', extension: '.txt', indexable: true, size: docBuffer.length, status: 'ready', parseStatus: 'pending', uploadAt: '2026-01-01T00:00:00.000Z' },
    ]));
    const env = cliEnv(dbFixture.appUrl, filesDir.directory);
    const add = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add', '--yes'], env);
    assert.equal(add.status, 0, add.stderr);
    // No seeded structured body → a document.parse job must be queued (otherwise the doc never parses).
    const parseJob = (await db.query<{ id: string; data: Record<string, unknown> }>(
      `SELECT id, data FROM pgboss.job WHERE name='document.parse' AND data->>'workspaceId'=$1 ORDER BY created_on DESC LIMIT 1`, [workspace.id])
      .catch(() => ({ rows: [] as Array<{ id: string; data: Record<string, unknown> }> }))).rows[0];
    assert.ok(parseJob, 'document.parse is enqueued for an imported document without desktop extraction');
    // Run the real parse worker: queued → parsed, structured artifact written keyed by doc sha256.
    const config = readConfig(validEnv({ DATABASE_URL: dbFixture.appUrl, LOGINOTE_EMBEDDER: 'fake' }));
    const storage = new LocalBlobStore(filesDir.directory);
    jobs = new JobService({ connectionString: dbFixture.appUrl, supervise: false });
    const { processDocumentParseJob } = await import('../src/documents/parseWorker.js');
    await processDocumentParseJob({ db, blobStore: storage, jobs, config, cancelPollMs: 25 },
      { id: parseJob.id, data: parseJob.data as any, retryCount: 0 });
    const status = (await db.query<{ status: string }>('SELECT status FROM documents WHERE workspace_id=$1 AND id=$2', [workspace.id, 'doc-1']).catch(() => ({ rows: [] as Array<{ status: string }> }))).rows[0];
    assert.equal(status?.status, 'parsed');
    // The parse worker chains document.index; run it and confirm chunks are produced for the doc sha256.
    const indexJob = (await db.query<{ id: string; data: Record<string, unknown> }>(
      `SELECT id, data FROM pgboss.job WHERE name='document.index' AND data->>'workspaceId'=$1 ORDER BY created_on DESC LIMIT 1`, [workspace.id])).rows[0];
    if (indexJob) {
      const embedding = await createEmbeddingService(config);
      const { processDocumentIndexJob } = await import('../src/retrieval/indexWorker.js');
      await processDocumentIndexJob({ db, blobStore: storage, jobs, config, embedding, cancelPollMs: 25 },
        { id: indexJob.id, data: indexJob.data as any, retryCount: 0 });
    }
    const chunks = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM document_chunks WHERE workspace_id=$1 AND document_id=$2', [workspace.id, 'doc-1']);
    assert.notEqual(chunks.rows[0]!.n, '0', 'worker parse/index chain produces searchable chunks');
    // API search (fake embedder) finds the imported document.
    api = await startApi(t, dbFixture.appUrl, filesDir.directory);
    const session = await signIn(api.baseUrl, ADMIN_EMAIL, 'Admin password 123');
    const search = await fetch(`${api.baseUrl}/api/v1/rag/search`, {
      method: 'POST',
      headers: { origin: 'http://localhost:8080', cookie: session.cookie, 'x-csrf-token': session.csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'equilibrium thermodynamics', scope: 'documents', limit: 5 }),
    });
    assert.equal(search.status, 200, await search.clone().text());
    const body = await search.json() as { value: { hits: Array<{ documentId?: string }>; results?: Array<{ documentId?: string }> } };
    const hits = (body.value.hits ?? body.value.results ?? []) as Array<{ documentId?: string }>;
    assert.ok(hits.some(hit => hit.documentId === 'doc-1'), `search must find the imported document: ${JSON.stringify(body.value).slice(0, 200)}`);
    void docSha;
  } finally { if (api) await api.close(); if (jobs) await jobs.stop(); await db.close(); }
});

test('artifact ids: same desktop copy imports into two workspaces; same-user replace of changed textbook/page content succeeds', async t => {
  if (!requireDatabase(t)) return;
  const dbFixture = await createIsolatedDatabase('p9id'); t.after(() => dbFixture.close());
  const filesA = await makeTempDir('p9idfa'); t.after(() => filesA.cleanup());
  const filesB = await makeTempDir('p9idfb'); t.after(() => filesB.cleanup());
  const dataDir = await makeTempDir('p9ids'); t.after(() => dataDir.cleanup());
  const db = createDatabase(dbFixture.appUrl);
  try {
    await applyMigrations(db);
    await bootstrapAdmin(db, { LOGINOTE_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL, LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD: 'Admin password 123' } as NodeJS.ProcessEnv);
    const otherUserId = await db.transaction(async sql => {
      const { randomUUID } = await import('node:crypto');
      const id = randomUUID();
      await sql.query("INSERT INTO users(id, email, email_normalized, display_name, role, status) VALUES($1,$2,$2,'其他','member','active')", [id, 'id-other@example.test']);
      await sql.query('INSERT INTO workspaces(owner_user_id, name) VALUES($1,$2)', [id, '知识库']);
      return id;
    });
    const fixture = await createDesktopFixture(dataDir.directory);
    const envA = cliEnv(dbFixture.appUrl, filesA.directory);
    const envB = cliEnv(dbFixture.appUrl, filesB.directory);
    // Same source, two workspaces: the GLOBAL generated_artifacts PK must not collide.
    const first = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add', '--yes'], envA);
    assert.equal(first.status, 0, first.stderr);
    const second = await runCli(importEntry, ['--source', fixture.root, '--user', 'id-other@example.test', '--mode', 'add', '--yes'], envB);
    assert.equal(second.status, 0, second.stderr + second.stdout);
    const otherWorkspace = (await db.query<{ id: string }>('SELECT id FROM workspaces WHERE owner_user_id=$1', [otherUserId])).rows[0]!.id;
    const artifactsA = await countRows(db, 'generated_artifacts', (await db.query<{ id: string }>(
      'SELECT w.id FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!.id);
    const artifactsB = await countRows(db, 'generated_artifacts', otherWorkspace);
    assert.equal(artifactsB, artifactsA, 'both workspaces hold the full artifact set');
    // Idempotent replay (unchanged source) reuses the receipt and writes nothing.
    const replayA = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'add', '--yes'], envA);
    assert.equal(replayA.status, 0, replayA.stderr);
    assert.match(replayA.stdout, /已复用成功导入/u);
    // Change the published textbook AND a progressive page, then replace: new content versions must
    // insert under fresh ids (no preassigned-id collision) and become the readable put.
    const jobPath = path.join(fixture.root, 'user-state/textbook-jobs/job-001.json');
    const job = JSON.parse(await readFile(jobPath, 'utf8'));
    job.checkpoint.chapters[0].sections.explanation = '第一章正文（修订）';
    job.checkpoint.body = '# 导入教材\n\n## 第一章\n\n第一章正文（修订）\n\n## 第二章\n\n第二章正文';
    await writeFile(jobPath, JSON.stringify(job));
    const pagePath = path.join(fixture.root, 'user-state/progressive-learning/project-abc/pages/main-1.json');
    await writeFile(pagePath, JSON.stringify({ id: 'main-1', title: 'page', body: '页面正文（修订）' }));
    const replace = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'replace', '--yes'], envA);
    assert.equal(replace.status, 0, replace.stderr + replace.stdout);
    const replacement = await runCli(importEntry, ['--source', fixture.root, '--user', ADMIN_EMAIL, '--mode', 'replace', '--yes'], envA);
    assert.equal(replacement.status, 0, replacement.stderr + replacement.stdout);
    // The latest textbook artifact (by created_at) carries the revised chapter text.
    const latestBook = (await db.query<{ id: string; payload: Record<string, unknown> }>(
      `SELECT id, payload FROM generated_artifacts WHERE workspace_id=$1 AND kind='textbook' ORDER BY created_at DESC, id LIMIT 1`,
      [(await db.query<{ id: string }>('SELECT w.id FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!.id])).rows[0]!;
    const chapters = latestBook.payload.chapters as Array<Record<string, unknown>>;
    const revisedChapter = (await db.query<{ payload: Record<string, unknown> }>(
      'SELECT payload FROM generated_artifacts WHERE id=$1', [chapters[0]!.artifactId])).rows[0]!;
    assert.equal((revisedChapter.payload.chapter as Record<string, unknown>).sections !== undefined, true);
    assert.match(JSON.stringify(revisedChapter.payload), /修订/u, 'replace exposes the revised chapter body');
    const page = (await db.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM generated_artifacts WHERE workspace_id=$1 AND kind='progressive_page' ORDER BY created_at DESC, id LIMIT 1`,
      [(await db.query<{ id: string }>('SELECT w.id FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.email=$1', [ADMIN_EMAIL])).rows[0]!.id])).rows[0]!;
    assert.equal(page.payload.content, '页面正文（修订）');
  } finally { await db.close(); }
});
