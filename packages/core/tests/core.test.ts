import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NoteLike } from '../src/index.js';
import {
  ERROR_CODES,
  ERROR_CODE_STATUS,
  apiFailureEnvelopeSchema,
  apiSuccessEnvelopeSchema,
  healthAliveSchema,
  healthReadySchema,
  noteBackupRestoreRequestSchema,
  SHARABLE_NOTE_FIELDS,
  USER_STATE_FIELDS,
  hasAnyUserState,
  mergeLegacyNoteState,
  mergeNote,
  noteBackupPreview,
  parseNoteJsonBackup,
  prepareNoteBackupRestore,
  readFlowStructure,
  splitSharableFields,
  splitUserStateFields,
  validatePlanResearch,
  planResearchSubject,
  isValidProgressiveProgress,
  calculateRetrievability,
  updateStability,
  applyReviewOutcome,
  isReviewDue,
  calendarDate,
  localDayWindow,
  timeZoneOffsetMinutes,
  buildReviewSchedule,
  isValidIanaTimezone,
  TEXTBOOK_BLUEPRINT_PROMPT,
  textbookBlueprintInputSchema,
  progressivePlanInputSchema,
} from '../src/index.js';

const note = (overrides: Record<string, unknown> = {}): NoteLike => ({
  id: 'n1',
  title: '标题',
  content: '正文',
  noteType: 'knowledge' as const,
  tags: ['a'],
  links: [],
  backlinks: [],
  dueDates: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
} as NoteLike);

const validFlow = {
  version: 1,
  nodes: [
    { id: 'n1', role: 'premise', text: '前提一', rawQuote: '原文' },
    { id: 'n2', role: 'claim', text: '结论', rawQuote: '原文二' },
  ],
  arguments: [{ id: 'a1', claim: 'n2', support: ['n1'], oppose: [], status: 'argued' }],
  relations: [],
  unresolved: [],
};

test('field whitelists split sharable content and personal state', () => {
  assert.ok(SHARABLE_NOTE_FIELDS.includes('title'));
  assert.ok(!(SHARABLE_NOTE_FIELDS as readonly string[]).includes('pinned'));
  assert.ok(USER_STATE_FIELDS.includes('pinned'));
  assert.ok(USER_STATE_FIELDS.includes('progressiveProgress'));
  assert.equal((SHARABLE_NOTE_FIELDS as readonly string[]).includes('progressiveProgress'), false);
  const doc = { doc_id: 'd1', nodes: [], edges: [], flowStructure: validFlow };
  const input = note({ pinned: true, color: '#fff', unknownField: 1, argumentDocs: [doc] });
  const shared = splitSharableFields(input);
  assert.equal('pinned' in shared, false);
  assert.equal('unknownField' in shared, false);
  assert.equal('flowStructure' in (shared as any).argumentDocs[0], false);
  assert.equal('flowStructure' in doc, true, 'input note is not mutated');
  assert.equal((input as any).pinned, true);
  const progressNote = note({ progressiveProgress: { version: 1, pageId: 'C1', completedPageIds: ['C1'], updatedAt: '2026-01-01T00:00:00.000Z' } });
  assert.equal('progressiveProgress' in splitSharableFields(progressNote), false);
  assert.deepEqual((splitUserStateFields(progressNote) as Record<string, unknown>).progressiveProgress, { version: 1, pageId: 'C1', completedPageIds: ['C1'], updatedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(isValidProgressiveProgress({ version: 1, pageId: 'C1', completedPageIds: ['C1'], updatedAt: '2026-01-01T00:00:00.000Z' }), true);
  for (const bad of [null, {}, { version: 2, pageId: 'C1', completedPageIds: [], updatedAt: '2026-01-01T00:00:00.000Z' }, { version: 1, pageId: '', completedPageIds: [], updatedAt: '2026-01-01T00:00:00.000Z' }, { version: 1, pageId: 'C1', completedPageIds: [1], updatedAt: '2026-01-01T00:00:00.000Z' }, { version: 1, pageId: 'C1', completedPageIds: [], updatedAt: 'not-a-date' }, { version: 1, pageId: 'C1', completedPageIds: [], updatedAt: '2026-01-01T00:00:00.000Z', extra: 1 }]) assert.equal(isValidProgressiveProgress(bad), false);
  const state = splitUserStateFields(input);
  assert.equal(state.pinned, true);
  assert.equal(state.color, '#fff');
  assert.deepEqual(Object.keys(state.argumentFlowStructures!), ['d1']);
  assert.equal(hasAnyUserState(state), true);
  assert.equal(hasAnyUserState({}), false);
  assert.equal(hasAnyUserState(undefined), false);
});

test('mergeNote restores personal fields and private flow structures', () => {
  const base = note({ title: 'x', pinned: false });
  const state = { pinned: true, isFavorite: true, argumentFlowStructures: { d1: validFlow } };
  const content = { ...base, argumentDocs: [{ doc_id: 'd1', nodes: [], edges: [], title: '图' }] };
  const merged = mergeNote(content, state);
  assert.equal((merged as any).pinned, true);
  assert.equal((merged as any).isFavorite, true);
  assert.deepEqual((merged as any).argumentDocs[0].flowStructure, validFlow);
  const mergedWithoutDocs = mergeNote(base, state);
  assert.equal((mergedWithoutDocs as any).pinned, true);
  assert.equal('argumentDocs' in mergedWithoutDocs, false);
  assert.throws(() => { mergeNote(base, { argumentFlowStructures: [] as any }); }, /私人复盘结构格式错误/);
  assert.deepEqual(mergeLegacyNoteState({ pinned: true, color: 'red' }, { color: 'blue' }), { pinned: true, color: 'blue' });
});

test('readFlowStructure validates and returns allowlisted extraction only', () => {
  assert.equal(readFlowStructure(undefined), undefined);
  const parsed = readFlowStructure(validFlow);
  assert.equal(parsed?.arguments[0].support[0], 'n1');
  assert.throws(() => readFlowStructure({ ...validFlow, version: 2 }));
  assert.throws(() => readFlowStructure({ ...validFlow, arguments: [{ id: 'a1', claim: 'n2', support: ['missing'], oppose: [], status: 'argued' }] }));
  assert.throws(() => readFlowStructure({ ...validFlow, nodes: [] }));
});

test('parseNoteJsonBackup accepts exported note arrays and rejects invalid input', () => {
  const input = note({
    dueDates: [{ id: 't1', taskText: '复习', dueDate: '2026-02-01', completed: false, priority: 'high', extra: 'kept' }],
    unknownLegacyField: { keep: true },
  });
  const parsed = parseNoteJsonBackup(JSON.stringify([input]));
  assert.equal(parsed.length, 1);
  assert.equal((parsed[0].dueDates![0] as any).noteId, 'n1');
  assert.equal((parsed[0].dueDates![0] as any).noteTitle, '标题');
  assert.deepEqual(parsed[0].tags, ['a']);
  assert.deepEqual(parsed[0].links, []);
  assert.deepEqual(parsed[0].backlinks, []);
  assert.deepEqual((parsed[0] as any).unknownLegacyField, { keep: true });
  assert.equal(parseNoteJsonBackup('\uFEFF' + JSON.stringify([input])).length, 1);

  assert.throws(() => parseNoteJsonBackup('{}'), /请选择/);
  assert.throws(() => parseNoteJsonBackup('[]'), /1 至 10,000/);
  assert.throws(() => parseNoteJsonBackup(JSON.stringify([input, input])), /重复编号/);
  assert.throws(() => parseNoteJsonBackup(JSON.stringify([note({ id: 'X' }), note({ id: 'x' })])), /重复编号/);
  assert.throws(() => parseNoteJsonBackup(JSON.stringify([note({ id: '../evil' })])), /编号无效/);
  assert.throws(() => parseNoteJsonBackup(JSON.stringify([note({ dueDates: [{ id: 't', taskText: 'x', dueDate: '2026-13-99', completed: false, priority: 'high' }] })])), /计划任务字段无效/);
  assert.throws(() => parseNoteJsonBackup(JSON.stringify([{ ...note(), createdAt: 'nope' }])), /时间无效/);
  assert.throws(() => parseNoteJsonBackup(JSON.stringify([note({ textbook: { schemaVersion: 2 } })])), /教材清单格式不正确/);
  assert.throws(() => parseNoteJsonBackup('[' + '{"__proto__":{"x":1}}' + ']'), /不支持/);
  assert.throws(() => parseNoteJsonBackup('not json'), /无法读取 JSON/);
});

test('preview and restore planning preserve current notes unless replace is explicit', () => {
  const current = [note({ id: 'a', title: 'A' }), note({ id: 'b', title: 'B' })];
  const incoming = [note({ id: 'b', title: 'B2' }), note({ id: 'c', title: 'C' })];
  assert.deepEqual(noteBackupPreview(current, incoming), { added: 1, existing: 1 });
  const missing = prepareNoteBackupRestore(current, { notes: incoming, mode: 'missing', expected: current });
  assert.equal(missing.added, 1);
  assert.equal(missing.replaced, 0);
  assert.equal(missing.skipped, 1);
  assert.equal(missing.notes.find(n => n.id === 'b')!.title, 'B');
  const replaced = prepareNoteBackupRestore(current, { notes: incoming, mode: 'replace', expected: current });
  assert.equal(replaced.replaced, 1);
  assert.equal(replaced.notes.find(n => n.id === 'b')!.title, 'B2');
  assert.throws(() => prepareNoteBackupRestore(
    [note({ id: 'b', title: 'changed' })],
    { notes: incoming, mode: 'replace', expected: current },
  ), /预览后有笔记发生变化/);
  assert.throws(() => prepareNoteBackupRestore(current, {
    notes: [note({ id: 'p', parentId: 'q' }), note({ id: 'q', parentId: 'p' })],
    mode: 'missing',
    expected: current,
  }), /循环父项目/);
  assert.throws(() => prepareNoteBackupRestore([note({ id: 'ABC' })], {
    notes: [note({ id: 'abc' })],
    mode: 'missing',
    expected: [],
  }), /大小写冲突/);
});

test('validatePlanResearch enforces source bundle rules', () => {
  assert.equal(planResearchSubject(' 线性代数 '), '线性代数');
  assert.throws(() => planResearchSubject('a\nb'));
  const bundle = {
    subject: '线性代数',
    retrievedAt: '2026-01-01T00:00:00.000Z',
    queries: ['线性代数 课程'],
    sources: [{ id: 'P1', title: '课程大纲', url: 'https://example.test/syllabus', excerpt: 'x'.repeat(120), coverage: 'page-excerpt' as const }],
    warnings: [],
  };
  assert.equal(validatePlanResearch(bundle, '线性代数').sources[0].id, 'P1');
  assert.throws(() => validatePlanResearch({ ...bundle, sources: [{ ...bundle.sources[0], url: 'https://user:pass@example.test/' }] }, '线性代数'));
  assert.throws(() => validatePlanResearch(bundle, '其他主题'));
});

test('contracts expose stable error codes with HTTP status', () => {
  assert.equal(ERROR_CODES.notFound, 'not_found');
  assert.equal(ERROR_CODE_STATUS[ERROR_CODES.notFound], 404);
  assert.equal(ERROR_CODE_STATUS[ERROR_CODES.payloadTooLarge], 413);
  assert.equal(ERROR_CODE_STATUS[ERROR_CODES.serviceUnavailable], 503);
  assert.equal(ERROR_CODE_STATUS[ERROR_CODES.internalError], 500);
});

test('shared zod schemas validate envelopes, health and restore requests', () => {
  assert.equal(apiSuccessEnvelopeSchema(healthAliveSchema).parse({ ok: true, value: { status: 'alive' }, requestId: 'r1' }).value.status, 'alive');
  assert.equal(apiFailureEnvelopeSchema.parse({
    ok: false, error: { code: 'service_unavailable', message: '未就绪', retryable: true, retryAfterSeconds: 5, details: { failed: ['storage'] } },
    requestId: 'r2',
  }).error.code, 'service_unavailable');
  assert.equal(healthReadySchema.parse({ status: 'ready', migrationVersion: '001_baseline.sql', storage: 'writable' }).migrationVersion, '001_baseline.sql');
  assert.throws(() => apiSuccessEnvelopeSchema(healthAliveSchema).parse({ ok: true, value: { status: 'ready' }, requestId: 'r' }));
  assert.throws(() => apiFailureEnvelopeSchema.parse({ ok: false, error: { code: 'x', message: 'm', retryable: false }, requestId: '' }));
  const request = noteBackupRestoreRequestSchema.parse({
    notes: [note()], mode: 'missing', expected: [],
  });
  assert.equal(request.mode, 'missing');
  assert.throws(() => noteBackupRestoreRequestSchema.parse({ notes: [note()], mode: 'missing', unexpected: 1 }));
  assert.throws(() => noteBackupRestoreRequestSchema.parse({ notes: [], mode: 'missing' }));
});

test('core source has no DOM, Electron or Node-runtime imports', async () => {
  const directory = fileURLToPath(new URL('../src/', import.meta.url));
  const files = (await readdir(directory)).filter(file => file.endsWith('.ts'));
  for (const file of files) {
    const source = await readFile(path.join(directory, file), 'utf8');
    assert.equal(/from ['"](?:node:|electron|react|react-dom)/.test(source), false, `${file} imports a runtime-specific module`);
    assert.equal(/window\.|document\.|localStorage|indexedDB|require\(/.test(source), false, `${file} uses DOM/Node globals`);
    assert.equal(/import\.meta\.env/.test(source), false, `${file} reads build-time env`);
  }
});

test('user-state kinds whitelist, defaults, stripping and validation', async () => {
  const kinds = await import('../src/userStateKinds.js');
  assert.deepEqual([...kinds.USER_STATE_KINDS], ['settings', 'profile', 'knowledge_lifecycle', 'llm_preference', 'resource_state', 'style_raw', 'style_snapshot', 'style_trend', 'wordcloud']);
  assert.equal(kinds.isUserStateKind('settings'), true);
  assert.equal(kinds.isUserStateKind('llm_preference'), true);
  assert.equal(kinds.isUserStateKind('__proto__'), false);
  assert.deepEqual(kinds.defaultUserStateValue('llm_preference'), { provider: null, model: null });
  assert.equal(kinds.validateUserStateValue('llm_preference', { provider: 'p', model: 'm' }).ok, true);
  assert.equal(kinds.validateUserStateValue('llm_preference', { provider: 'p', model: null }).ok, false);
  assert.equal(kinds.validateUserStateValue('llm_preference', { provider: 'p', model: 'm', apiKey: 'x' }).ok, false);
  assert.equal(kinds.isUserStateKind('resource_state'), true);
  assert.deepEqual(kinds.defaultUserStateValue('resource_state'), {});
  assert.equal(kinds.validateUserStateValue('resource_state', {}).ok, true);
  assert.equal(kinds.validateUserStateValue('resource_state', { version: 1, feedback: {}, health: {}, discoveryPreferences: {} }).ok, true);
  assert.equal(kinds.validateUserStateValue('resource_state', { version: 2 }).ok, false);
  assert.equal(kinds.validateUserStateValue('resource_state', { feedback: 'bad' }).ok, false);
  assert.equal(kinds.validateUserStateValue('resource_state', { unknownKey: true }).ok, false);
  assert.equal(kinds.validateUserStateValue('resource_state', { version: 1, extra: {} }).ok, false);
  const settings = kinds.validateUserStateValue('settings', {
    theme: 'dark', fontSize: 18, localOnly: true, enableEncryption: true, encryptionPassword: 'x', cloudSyncEnabled: true, nested: { localOnly: 'kept' },
  });
  assert.equal(settings.ok, true);
  if (settings.ok) {
    assert.equal(settings.value.theme, 'dark');
    assert.equal('localOnly' in settings.value, false);
    assert.equal('enableEncryption' in settings.value, false);
    assert.equal('encryptionPassword' in settings.value, false);
    assert.equal('cloudSyncEnabled' in settings.value, false);
    assert.deepEqual(settings.value.nested, { localOnly: 'kept' });
  }
  assert.equal(kinds.validateUserStateValue('settings', [] as any).ok, false);
  assert.equal(kinds.validateUserStateValue('settings', 'text' as any).ok, false);
  const polluted = JSON.parse('{"a":{"__proto__":{"x":1}}}');
  const unsafe = kinds.validateUserStateValue('settings', polluted);
  assert.equal(unsafe.ok, false);
  if (!unsafe.ok) assert.match(unsafe.issues[0].path, /__proto__/);
  assert.equal(kinds.validateUserStateValue('profile', { profile: null, conceptAliasMap: {} }).ok, true);
  assert.equal(kinds.validateUserStateValue('profile', { profile: 'bad' }).ok, false);
  assert.equal(kinds.validateUserStateValue('profile', { conceptAliasMap: { a: 1 } }).ok, false);
  assert.equal(kinds.validateUserStateValue('knowledge_lifecycle', { version: 1, entries: [] }).ok, true);
  assert.equal(kinds.validateUserStateValue('knowledge_lifecycle', { version: 1, entries: [{ id: 'a', title: 'A', aliases: [], at: '2026-01-01T00:00:00.000Z' }] }).ok, true);
  assert.equal(kinds.validateUserStateValue('knowledge_lifecycle', { version: 2, entries: [] }).ok, false);
  assert.equal(kinds.validateUserStateValue('knowledge_lifecycle', { version: 1, entries: [{ id: 'a', title: 'A', aliases: [], at: 'x', targetId: 'a' }] }).ok, false);
  assert.equal((kinds.DEFAULT_USER_STATE.settings as any).theme, 'system');
  assert.deepEqual(kinds.defaultUserStateValue('knowledge_lifecycle'), { version: 1, entries: [] });
  const cloned = kinds.defaultUserStateValue('settings'); (cloned as any).theme = 'dark';
  assert.equal(kinds.DEFAULT_USER_STATE.settings.theme, 'system');
  assert.equal(ERROR_CODES.emailExists, 'email_exists');
  assert.equal(ERROR_CODE_STATUS[ERROR_CODES.emailExists], 409);
  assert.equal(ERROR_CODE_STATUS[ERROR_CODES.lastAdminProtected], 400);
  assert.equal(ERROR_CODES.invalidAccountState, 'invalid_account_state');
  assert.equal(ERROR_CODE_STATUS[ERROR_CODES.invalidAccountState], 409);
  assert.equal(ERROR_CODES.importBaselineChanged, 'import_baseline_changed');
  assert.equal(ERROR_CODE_STATUS[ERROR_CODES.importBaselineChanged], 409);
});

test('vault delta validation covers structure, case-insensitive ids, knowledge merge scope and baseVersions', async () => {
  const { validateVaultNotesDelta, deltaInvolvedIds, isValidDeltaNoteId } = await import('../src/vaultDelta.js');
  const a = note({ id: 'a' }), b = note({ id: 'b' });
  const valid = { upserts: [{ note: a, before: null }], removed: [] };
  assert.deepEqual(validateVaultNotesDelta(valid).upserts.length, 1);
  assert.deepEqual(deltaInvolvedIds(validateVaultNotesDelta(valid)), ['a']);
  assert.throws(() => validateVaultNotesDelta({ upserts: [{ note: a, before: null }], removed: [], extra: 1 }));
  assert.throws(() => validateVaultNotesDelta({ upserts: [{ note: a, before: null }, { note: note({ id: 'A' }), before: null }], removed: [] }), /重复/);
  assert.throws(() => validateVaultNotesDelta({ upserts: [{ note: note({ id: '../bad' }), before: null }], removed: [] }));
  assert.throws(() => validateVaultNotesDelta({ upserts: [{ note: a, before: note({ id: 'b' }) }], removed: [] }));
  assert.throws(() => validateVaultNotesDelta({ upserts: [], removed: [], derivedLinks: [{ id: 'x', links: 'bad', expectedTitle: 't', expectedUpdatedAt: 'u' }] }));
  assert.throws(() => validateVaultNotesDelta({ upserts: [], removed: [], knowledgeMerges: [{ sourceId: 'a', targetId: 'b' }] }));
  const mergeDelta = {
    upserts: [{ note: note({ id: 't', noteType: 'knowledge' }), before: note({ id: 't', noteType: 'knowledge' }) }],
    removed: [{ id: 's', before: note({ id: 's', noteType: 'knowledge' }) }],
    knowledgeMerges: [{ sourceId: 's', targetId: 't' }],
    baseVersions: { s: 1, t: 1 },
  };
  const parsed = validateVaultNotesDelta(mergeDelta);
  assert.deepEqual(deltaInvolvedIds(parsed), ['s', 't']);
  assert.throws(() => validateVaultNotesDelta({ ...mergeDelta, baseVersions: { s: -1 } }), /基版本/);
  assert.throws(() => validateVaultNotesDelta({ ...mergeDelta, baseVersions: { s: 1.5 } }), /基版本/);
  assert.equal(isValidDeltaNoteId('note_1'), true);
  assert.equal(isValidDeltaNoteId('..'), false);
  assert.equal(isValidDeltaNoteId(''), false);
});

test('knowledge lifecycle helpers: validate, disposition, destination, nextKnowledgeLifecycle merge', async () => {
  const kl = await import('../src/knowledgeLifecycle.js');
  assert.deepEqual(kl.validateKnowledgeLifecycle(null), { version: 1, entries: [] });
  assert.throws(() => kl.validateKnowledgeLifecycle({ version: 2, entries: [] }));
  assert.throws(() => kl.validateKnowledgeLifecycle({ version: 1, entries: [{ id: 'a', title: 'A', aliases: [], at: 'x', targetId: 'a' }] }));
  const file = { version: 1 as const, entries: [{ id: 'a', title: '甲', aliases: ['alias'], targetId: 'b', at: '2026-01-01T00:00:00.000Z' }, { id: 'b', title: '乙', aliases: [], at: '2026-01-01T00:00:00.000Z' }] };
  assert.equal(kl.knowledgeDisposition(file, 'a')?.title, '甲');
  assert.equal(kl.knowledgeDisposition(file, undefined, 'ALIAS')?.id, 'a');
  // Desktop parity: a row without targetId resolves to undefined; a dangling target id returns the dangling id.
  assert.equal(kl.knowledgeDestination(file, 'a'), undefined);
  assert.equal(kl.knowledgeDestination(file, 'b'), undefined);
  const dangling = { version: 1 as const, entries: [{ id: 'a', title: '甲', aliases: ['alias'], targetId: 'zz', at: '2026-01-01T00:00:00.000Z' }] };
  assert.equal(kl.knowledgeDestination(dangling, 'a'), 'zz');
  assert.equal(kl.migratedKnowledge(dangling, 'alias', [{ id: 'zz', title: '目标', aliases: [] }])?.id, 'zz');
  const next = kl.nextKnowledgeLifecycle({ version: 1, entries: [] }, {
    upserts: [{ note: { id: 't', noteType: 'knowledge' }, before: null }], removed: [],
  });
  assert.deepEqual(next.entries, []);
  const merged = kl.nextKnowledgeLifecycle({ version: 1, entries: [] }, {
    upserts: [{ note: { id: 't', noteType: 'knowledge', title: '目标' }, before: { id: 't' } }],
    removed: [{ id: 's', before: { noteType: 'knowledge', title: '源', aliases: ['源别名'] } }],
    knowledgeMerges: [{ sourceId: 's', targetId: 't' }],
  }, '2026-02-01T00:00:00.000Z');
  assert.deepEqual(merged, { version: 1, entries: [{ id: 's', title: '源', aliases: ['源别名'], targetId: 't', at: '2026-02-01T00:00:00.000Z' }] });
});

test('backup validation exports: validateNoteBackupNotes/Note and revision ignore links/backlinks', async () => {
  const b = await import('../src/noteJsonBackup.js');
  const notes = b.validateNoteBackupNotes([note()]);
  assert.equal(notes.length, 1);
  assert.equal(b.validateNoteBackupNote(note({ id: 'x' })).id, 'x');
  assert.throws(() => b.validateNoteBackupNotes([]), /1 至 10,000/);
  assert.throws(() => b.validateNoteBackupNotes([note({ id: 'X' }), note({ id: 'x' })]), /重复编号/);
  const left = note({ links: ['a'], backlinks: ['b'] }), right = note({ links: ['c'], backlinks: [] });
  assert.equal(b.noteBackupRevision(left), b.noteBackupRevision(right));
  assert.notEqual(b.noteBackupRevision(left), b.noteBackupRevision(note({ title: 'changed' })));
  // Key order and `version` are irrelevant to the baseline revision (server DTO round-trips match).
  assert.equal(b.noteBackupRevision({ b: 1, a: { y: 2, x: 1 }, links: [] }), b.noteBackupRevision({ a: { x: 1, y: 2 }, b: 1, version: 5, backlinks: ['z'] }));
});

test('retrieval chunking/snippet: structured chunking preserves locators, model constants, snippet hit', async () => {
  const retrieval = await import('../src/retrieval/index.js');
  assert.equal(retrieval.EMBEDDING_DIM, 384);
  assert.equal(retrieval.EMBEDDING_MODEL, 'Xenova/paraphrase-multilingual-MiniLM-L12-v2');
  assert.equal(retrieval.DOCUMENT_SEMANTIC_CHUNKING_VERSION, 4);
  const chunks = retrieval.chunkSemanticText('# 标题\n\n第一段内容。\n\n## 小节\n\n第二段内容。');
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((chunk: { content: string; textStart: number }) => chunk.content.length > 0 && chunk.textStart >= 0));
  const snippet = retrieval.buildSearchSnippet('关于量子力学与波函数的资料片段，用于验证命中位置。', '波函数', 30);
  assert.match(snippet.text, /波函数/);
  assert.equal(typeof snippet.hitStart, 'number');
});

test('learning scheduler: DSR pure functions, timezone calendar semantics (DST/negative offsets), review queue', async () => {
  assert.equal(calculateRetrievability(2, null), 0.1);
  assert.equal(calculateRetrievability(2, '2026-01-01T00:00:00Z', Date.parse('2026-01-01T00:00:00Z')), 1);
  const halfLife = calculateRetrievability(2, '2026-01-01T00:00:00Z', Date.parse('2026-01-01T00:00:00Z') + 2 * 86_400_000);
  assert.ok(Math.abs(halfLife - Math.exp(-1)) < 1e-9);
  assert.ok(updateStability(2, 1, 0.5, 30) === Math.max(0.5, 2 * 0.9));
  assert.equal(updateStability(2, 1, 0.5, 50), 2);
  assert.deepEqual(applyReviewOutcome(undefined, { rating: 'good', reviewedAt: '2026-01-01T00:00:00Z' }).reviewCount, 1);
  assert.equal(applyReviewOutcome({ difficulty: 5, stability: 2, lastReviewedAt: null, reviewCount: 0, consecutiveCorrect: 0, consecutiveWrong: 0 }, { rating: 'again', reviewedAt: '2026-01-01T00:00:00Z' }).consecutiveWrong, 1);
  assert.equal(isReviewDue({ stability: 2, lastReviewedAt: null, reviewCount: 0, consecutiveCorrect: 0, consecutiveWrong: 0 }, Date.now()), true);
  assert.equal(isReviewDue({ stability: 2, lastReviewedAt: '2026-01-01T00:00:00Z', reviewCount: 1, consecutiveCorrect: 0, consecutiveWrong: 0 }, Date.parse('2026-01-01T00:00:00Z')), false);
  assert.equal(isReviewDue({ stability: 2, lastReviewedAt: '2026-01-01T00:00:00Z', reviewCount: 1, consecutiveCorrect: 0, consecutiveWrong: 2 }, Date.parse('2026-01-01T00:00:00Z')), true);
  assert.equal(isReviewDue({ stability: 2, lastReviewedAt: '2026-01-01T00:00:00Z', reviewCount: 1, consecutiveCorrect: 0, consecutiveWrong: 0, conceptMastery: 40, conceptMasterySamples: 2 }, Date.parse('2026-01-01T00:00:00Z')), false);
  // Trusted weak mastery makes a note due once retrievability drops below 0.8 (0.5 day later: exp(-0.25)≈0.779).
  assert.equal(isReviewDue({ stability: 2, lastReviewedAt: '2026-01-01T00:00:00Z', reviewCount: 1, consecutiveCorrect: 0, consecutiveWrong: 0, conceptMastery: 40, conceptMasterySamples: 2 }, Date.parse('2026-01-01T12:00:00Z')), true);

  // Calendar date semantics: 23:30Z is "tomorrow" in Shanghai, still "today" in Los Angeles; invalid zone falls back to UTC.
  assert.equal(calendarDate(new Date('2026-01-01T23:30:00Z'), 'Asia/Shanghai'), '2026-01-02');
  assert.equal(calendarDate(new Date('2026-01-01T23:30:00Z'), 'America/Los_Angeles'), '2026-01-01');
  assert.equal(calendarDate(new Date('2026-01-01T23:30:00Z'), 'Not/AZone'), '2026-01-01');
  assert.equal(calendarDate(new Date('2026-01-01T23:30:00Z'), undefined), '2026-01-01');
  // DST offsets: New York is -5h in winter and -4h in summer; local day window starts at the correct UTC instant.
  assert.equal(timeZoneOffsetMinutes(new Date('2026-01-15T12:00:00Z'), 'America/New_York'), -300);
  assert.equal(timeZoneOffsetMinutes(new Date('2026-07-01T12:00:00Z'), 'America/New_York'), -240);
  assert.equal(timeZoneOffsetMinutes(new Date('2026-01-15T12:00:00Z'), 'Asia/Shanghai'), 480);
  assert.equal(timeZoneOffsetMinutes(new Date('2026-01-15T12:00:00Z'), 'UTC'), 0);
  const summer = localDayWindow(new Date('2026-07-01T12:00:00Z'), 'America/New_York');
  assert.equal(summer.date, '2026-07-01');
  assert.equal(summer.start.toISOString(), '2026-07-01T04:00:00.000Z');
  assert.equal(summer.end.toISOString(), '2026-07-02T04:00:00.000Z');
  const winter = localDayWindow(new Date('2026-01-15T12:00:00Z'), 'America/New_York');
  assert.equal(winter.start.toISOString(), '2026-01-15T05:00:00.000Z');
  // Queue: due first by risk, capped at the limit.
  const schedule = buildReviewSchedule([
    { noteId: 'a', noteTitle: 'A', dsrState: { stability: 0.5, lastReviewedAt: '2025-12-01T00:00:00Z', reviewCount: 3, consecutiveWrong: 0, consecutiveCorrect: 0 } },
    { noteId: 'b', noteTitle: 'B', dsrState: { stability: 20, lastReviewedAt: '2026-01-15T00:00:00Z', reviewCount: 4, consecutiveWrong: 0, consecutiveCorrect: 4 } },
    { noteId: 'c', noteTitle: 'C', dsrState: null },
  ], { now: Date.parse('2026-01-15T00:00:00Z'), limit: 1 });
  assert.equal(schedule.dueCount, 2);
  assert.equal(schedule.queue.length, 1);
  assert.ok(['a', 'c'].includes(schedule.queue[0].noteId));
  // Timezone validation mirrors API settings validation.
  assert.equal(isValidIanaTimezone('Asia/Shanghai'), true);
  assert.equal(isValidIanaTimezone('America/New_York'), true);
  assert.equal(isValidIanaTimezone('UTC'), true);
  assert.equal(isValidIanaTimezone('Mars/Olympus'), false);
  assert.equal(isValidIanaTimezone(''), false);
});
