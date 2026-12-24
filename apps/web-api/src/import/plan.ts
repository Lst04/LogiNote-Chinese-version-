import path from 'node:path';
import type { SourceTree } from './source.js';
import { scanSourceTree } from './source.js';
import { skipRuleFor, isSensitiveSkip, sanitizedLlmSummary } from './safety.js';
import { planNotes, type NotesPlan } from './mappers/notes.js';
import { planUserState, type UserStatePlan } from './mappers/userState.js';
import { planDocuments, type DocumentsPlan } from './mappers/documents.js';
import { planPackages, type PackagesPlan } from './mappers/packages.js';
import type { ImportReport, SkippedSensitiveEntry } from './report.js';
import type { LocalBlobStore } from '../storage/blobStore.js';

export interface ImportPlan {
  tree: SourceTree;
  notes: NotesPlan;
  userState: UserStatePlan;
  documents: DocumentsPlan;
  packages: PackagesPlan;
  report: ImportReport;
  skipped: SkippedSensitiveEntry[];
}

/**
 * Builds the complete import plan + report without writing anything (dry-run and
 * pre-apply planning share this). Reads the source tree read-only exactly once;
 * every content hash is reused from that scan.
 */
export async function buildImportPlan(input: {
  sourceArgument: string;
  target: { userId: string; workspaceId: string | null; mode: 'dry-run' | 'add' | 'replace' };
  now: string;
  blobStore?: LocalBlobStore;
}): Promise<ImportPlan> {
  const tree = await scanSourceTree(input.sourceArgument);
  const skipped = collectSensitiveSkips(tree);
  const notes = await planNotes(tree, { now: input.now });
  const userState = await planUserState(tree, { now: input.now });
  const documents = await planDocuments(tree, { now: input.now }, input.blobStore);
  const packages = await planPackages(tree, { workspaceId: input.target.workspaceId });
  // Bindings from project resources (loginote-document://<docId>) where notes reference documents.
  const documentBindings = mergeBindings(documents.bindings, notesDocumentBindings(notes, documents));
  const orphanArtifactRefs: string[] = [];
  sanitizeArtifactRefs({ tree, notes, userState, documents, packages, skipped }, orphanArtifactRefs);
  const report = buildReport({ tree, target: input.target, now: input.now, notes, userState, documents, packages, skipped, orphanArtifactRefs });
  return { tree, notes, userState, documents: { ...documents, bindings: documentBindings }, packages, report, skipped };
}

function collectSensitiveSkips(tree: SourceTree): SkippedSensitiveEntry[] {
  const skipped: SkippedSensitiveEntry[] = [];
  for (const file of tree.files) {
    const rule = skipRuleFor(file.relative);
    if (!rule || !isSensitiveSkip(rule)) continue;
    skipped.push({ file: file.relative, category: rule.category, reason: rule.reason });
  }
  // Pruned Chromium profile directories are reported once as a directory entry (their children were never walked).
  for (const directory of tree.prunedDirectories) {
    const rule = skipRuleFor(`${directory}/probe`);
    if (!rule || !isSensitiveSkip(rule)) continue;
    skipped.push({ file: directory, category: rule.category, reason: `${rule.reason}（整目录跳过）` });
  }
  return skipped;
}

function mergeBindings(
  declared: Array<{ documentId: string; noteIds: string[] }>,
  fromNotes: Array<{ documentId: string; noteIds: string[] }>,
): Array<{ documentId: string; noteIds: string[] }> {
  const byDocument = new Map<string, Set<string>>();
  for (const binding of [...declared, ...fromNotes]) {
    if (!byDocument.has(binding.documentId)) byDocument.set(binding.documentId, new Set());
    for (const noteId of binding.noteIds) byDocument.get(binding.documentId)!.add(noteId);
  }
  return [...byDocument.entries()].map(([documentId, noteIds]) => ({ documentId, noteIds: [...noteIds] }));
}

function notesDocumentBindings(notes: NotesPlan, documents: DocumentsPlan): Array<{ documentId: string; noteIds: string[] }> {
  const byDocument = new Map<string, Set<string>>();
  for (const note of notes.notes) {
    if (note.split.noteType !== 'project') continue;
    const resources = note.split.data?.resources;
    if (!Array.isArray(resources)) continue;
    for (const resource of resources) {
      if (!resource || typeof resource !== 'object') continue;
      const documentId = (resource as Record<string, unknown>).documentId;
      if (typeof documentId !== 'string' || !documents.documents.some(document => document.id === documentId)) continue;
      if (!byDocument.has(documentId)) byDocument.set(documentId, new Set());
      byDocument.get(documentId)!.add(note.id);
    }
  }
  return [...byDocument.entries()].map(([documentId, noteIds]) => ({ documentId, noteIds: [...noteIds] }));
}

/**
 * Drops artifact references to notes/documents that this plan will not import: a stale desktop
 * artifact must never abort the whole import through a foreign-key violation. The dropped
 * references are reported so operators know what was not attached.
 */
function sanitizeArtifactRefs(plan: Omit<ImportPlan, 'report'>, skippedNotes: string[]): void {
  const noteIds = new Set(plan.notes.notes.map(note => note.id));
  const documentIds = new Set(plan.documents.documents.map(document => document.id));
  const strip = (artifact: { noteId?: string; documentId?: string }, label: string): void => {
    if (artifact.noteId !== undefined && !noteIds.has(artifact.noteId)) {
      skippedNotes.push(`${label} (note ${artifact.noteId})`);
      artifact.noteId = undefined;
    }
    if (artifact.documentId !== undefined && !documentIds.has(artifact.documentId)) artifact.documentId = undefined;
  };
  for (const artifact of [...plan.userState.artifacts, ...plan.documents.artifacts, ...plan.packages.artifactPayloads]) strip(artifact, artifact.sourceLabel);
}

function buildReport(input: {
  tree: SourceTree;
  target: ImportReport['target'];
  now: string;
  notes: NotesPlan;
  userState: UserStatePlan;
  documents: DocumentsPlan;
  packages: PackagesPlan;
  skipped: SkippedSensitiveEntry[];
  orphanArtifactRefs: string[];
}): ImportReport {
  const { tree, target, now, notes, userState, documents, packages, skipped, orphanArtifactRefs } = input;
  const warnings: ImportReport['warnings'] = [];
  const blocking: ImportReport['blocking'] = [];
  if (!tree.files.some(file => file.relative === 'vault/metadata.json')) {
    blocking.push({ code: 'source_invalid', message: '源目录缺少 vault/metadata.json，无法导入笔记。' });
  }
  if (notes.counts.corrupt) warnings.push({ code: 'corrupt_notes', message: `${notes.counts.corrupt} 篇笔记 JSON 损坏或字段无效，已跳过。` });
  if (notes.counts.idCollisions) warnings.push({ code: 'note_id_collisions', message: `${notes.counts.idCollisions} 个笔记 id 大小写冲突，仅保留首个。` });
  if (notes.counts.orphanMarkdown) warnings.push({ code: 'orphan_markdown', message: `${notes.counts.orphanMarkdown} 个孤立 Markdown 文件没有元数据。` });
  if (notes.orphanStateIds.length) warnings.push({ code: 'orphan_note_states', message: `${notes.orphanStateIds.length} 条个人状态没有对应笔记，未导入。` });
  if (notes.counts.missingBody) warnings.push({ code: 'missing_bodies', message: `${notes.counts.missingBody} 篇笔记缺少正文文件，按空正文导入。` });
  if (notes.stateIssues.length) warnings.push({ code: 'invalid_note_states', message: `${notes.stateIssues.length} 条个人状态字段校验失败，已原样保留在 legacy。` });
  if (notes.unknownNoteFields.length) warnings.push({ code: 'unknown_note_fields', message: `未知笔记字段保留在 legacy：${notes.unknownNoteFields.slice(0, 20).join(', ')}` });
  if (documents.counts.hashMismatch) warnings.push({ code: 'document_hash_mismatch', message: `${documents.counts.hashMismatch} 个资料原件读取校验失败，已跳过。` });
  if (documents.counts.missingOriginal) warnings.push({ code: 'document_missing_original', message: `${documents.counts.missingOriginal} 个资料清单缺少原件。` });
  if (documents.unsupportedOriginals.length) warnings.push({ code: 'document_unsupported_type', message: `${documents.unsupportedOriginals.length} 个桌面资料格式在 Web 端无解析器，原件按 artifact 保留但未建立资料条目。` });

  if (documents.rag.unknownFiles) warnings.push({ code: 'unknown_rag_files', message: `${documents.rag.unknownFiles} 个未识别 rag-index 文件按原文件 artifact 保留。` });
  if (userState.unknownUserStateFields.length) warnings.push({ code: 'unknown_user_state', message: `未识别 user-state 文件已按 artifact 保留：${userState.unknownUserStateFields.slice(0, 10).join(', ')}` });
  if (packages.unknownFiles.length) warnings.push({ code: 'unknown_packages', message: `${packages.unknownFiles.length} 个包文件无法读取或过大。` });
  if (packages.interrupted.length) warnings.push({ code: 'interrupted_jobs', message: `${packages.interrupted.length} 个进行中的教材/渐进任务导入为已中断/待确认，不会自动续跑。` });
  if (skipped.length) warnings.push({ code: 'skipped_sensitive', message: `已跳过 ${skipped.length} 个敏感/运行环境文件（不写入数据库）。` });
  if (orphanArtifactRefs.length) warnings.push({ code: 'orphan_artifacts', message: `${orphanArtifactRefs.length} 个生成物的笔记/资料引用在本次导入中不存在，已作为独立生成物保留。` });
  if (userState.llmSummary?.providers.length) {
    warnings.push({ code: 'llm_key_not_imported', message: `llm.json 含明文 Key，未导入；供应商: ${userState.llmSummary.providers.join(', ')}，请在 .env 配置并轮换 Key。` });
  }
  const noteStateRows = notes.noteStates.filter(state => Object.keys(state.state).length > 0);
  const plannedRows: Record<string, number> = {
    notes: notes.notes.length,
    note_user_states: noteStateRows.length,
    files: documents.documents.length,
    documents: documents.documents.length,
    document_note_bindings: documents.bindings.reduce((sum, binding) => sum + binding.noteIds.length, 0),
    generated_artifacts: userState.artifacts.length + documents.artifacts.length + packages.artifactPayloads.length,
    user_settings: userState.settings.length,
    learning_episodes: userState.episodes.length,
    learning_events: userState.events.length,
    cognition_items: userState.cognitionItems.length,
    cognition_relations: userState.cognitionRelations.length,
    import_runs: 1,
  };
  return {
    schemaVersion: 1,
    generatedAt: now,
    source: { root: path.basename(tree.root), label: tree.label, fingerprint: tree.fingerprint },
    target,
    blocking,
    warnings,
    summary: {
      notes: { ...notes.counts, orphanStateRows: notes.orphanStateIds.length },
      noteUserStates: { total: notes.noteStates.length, unmappedFields: notes.unmappedStateFields.length, invalidRows: notes.stateIssues.length, withPersonalState: noteStateRows.length },
      userStateFiles: [...userState.files].slice(0, 200),
      documents: { ...documents.counts, unsupported: documents.unsupportedOriginals.length, bindings: plannedRows.document_note_bindings },
      ragIndex: {
        rebuildable: documents.rag.rebuildable + userState.rebuildable,
        preservedArtifacts: documents.rag.preservedArtifacts + userState.artifacts.length + packages.artifactPayloads.length,
        unknownFiles: documents.rag.unknownFiles,
      },
      packages: packages.packages,
      // Only genuinely interrupted drafts (never published books/courses).
      jobs: { interrupted: userState.interruptedCount + packages.interrupted.length },
      skippedSensitive: skipped,
      ...(userState.llmSummary?.providers.length ? { llmProviders: userState.llmSummary.providers } : {}),
      ...(userState.llmSummary?.models.length ? { llmModels: userState.llmSummary.models } : {}),
    },
    unknownFields: { note: notes.unknownNoteFields, userState: userState.unknownUserStateFields, ragIndex: documents.unknownRagFiles.slice(0, 100) },
    plannedRows,
    samples: {
      notes: notes.notes.slice(0, 10).map(note => note.id),
      documents: documents.documents.slice(0, 10).map(document => document.id),
      artifacts: [...userState.artifacts.map(artifact => artifact.kind), ...documents.artifacts.map(artifact => artifact.kind),
        ...packages.artifactPayloads.map(artifact => artifact.kind), ...packages.files.map(file => file.kind)].slice(0, 10),
    },
    reuse: { existingImportRunId: null, idempotent: false },
  };
}

export { sanitizedLlmSummary };
