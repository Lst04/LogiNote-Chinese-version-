import { createHash } from 'node:crypto';
import { readSourceText, sourceFile, sourceFileHash, type SourceTree } from '../source.js';
import { skipRuleFor, sanitizedLlmSummary } from '../safety.js';
import type { ImportReport } from '../report.js';
import { stripForbiddenSettingsFields, validateUserStateValue } from '../../userState/kinds.js';

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_ROWS = 50_000;
const USER_STATE_DIR = 'user-state';

export interface PlannedUserSetting { kind: string; value: Record<string, unknown>; sourceFile: string }
export interface PlannedEpisode { id: string; type: string; occurredAt: string; payload: Record<string, unknown> }
export interface PlannedLearningEvent { id: string; kind: string; occurredAt: string; payload: Record<string, unknown> }
export interface PlannedCognitionItem { id: string; revision: number; payload: Record<string, unknown> }
export interface PlannedArtifact {
  kind: string; schemaVersion: number; sourceLabel: string; payload?: unknown; blob?: { sha256: string; size: number };
  noteId?: string; documentId?: string; sourceVersion?: string;
}

export interface UserStatePlan {
  settings: PlannedUserSetting[];
  episodes: PlannedEpisode[];
  events: PlannedLearningEvent[];
  cognitionItems: PlannedCognitionItem[];
  cognitionRelations: PlannedCognitionItem[];
  artifacts: PlannedArtifact[];
  files: ImportReport['summary']['userStateFiles'];
  skippedSensitive: ImportReport['summary']['skippedSensitive'];
  unknownUserStateFields: string[];
  interruptedCount: number;
  rebuildable: number;
  /** Parsed llm.json provider/model names (never keys/baseURLs). */
  llmSummary: { providers: string[]; models: string[] } | null;
}

type KnownAction = 'import' | 'merge' | 'skip' | 'interrupted';
interface KnownFile { action: KnownAction; reason?: string; kind?: string }

const KNOWN_FILES: Record<string, KnownFile> = {
  'profile.json': { action: 'import', kind: 'profile' },
  'settings.json': { action: 'import', kind: 'settings' },
  'knowledge-lifecycle.json': { action: 'import', kind: 'knowledge_lifecycle' },
  'resource-state.json': { action: 'import', kind: 'resource_state' },
  'style-raw-analysis.json': { action: 'import', kind: 'style_raw' },
  'style-snapshot.json': { action: 'import', kind: 'style_snapshot' },
  'style-trend.json': { action: 'import', kind: 'style_trend' },
  'style-wordcloud.json': { action: 'import', kind: 'wordcloud' },
  'mastery-timeline.json': { action: 'import', reason: 'artifact' },
  'learning-episodes.json': { action: 'import', reason: 'episodes' },
  'flow-review-statistics.json': { action: 'import', reason: 'events' },
  'personal-cognition.json': { action: 'import', reason: 'cognition' },
  'agent-sessions.json': { action: 'interrupted', reason: 'Agent 能力尚未迁移，保留为原文件 artifact' },
  'agent-tasks.json': { action: 'interrupted', reason: 'Agent 能力尚未迁移，保留为原文件 artifact' },
  'agent-audit.json': { action: 'interrupted', reason: '保留为原文件 artifact' },
  'agent-checkpoints.json': { action: 'interrupted', reason: '保留为原文件 artifact' },
  'agent-operations.json': { action: 'interrupted', reason: '保留为原文件 artifact' },
  'agent-workflow-drafts.json': { action: 'interrupted', reason: '保留为原文件 artifact' },
  'scene-interaction-audit.json': { action: 'import', reason: 'artifact' },
  'scene-assembly-audit.json': { action: 'import', reason: 'artifact' },
  'user-state.json': { action: 'merge', reason: 'notes' },
};

function safeJson(text: string, maxBytes: number): unknown | undefined {
  if (Buffer.byteLength(text, 'utf8') > maxBytes) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function isoOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : fallback;
}
function stableId(prefix: string, value: unknown, index: number, salt: string): string {
  if (typeof value === 'string' && value.length > 0 && value.length <= 300) return value;
  return `${prefix}-${createHash('sha256').update(`${salt}:${index}`).digest('hex').slice(0, 24)}`;
}
function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}
function strings(value: unknown, max = 40, length = 300): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === 'string' && item.length <= length).slice(0, max);
  return out.length ? out : undefined;
}

/**
 * Maps `user-state/` top-level files to server aggregates: settings/profile/lifecycle/resource/style kinds,
 * learning episodes/events, cognition rows, and preserved artifacts (mastery timeline, agent data, scene
 * audits). Sensitive files are skipped with a value-free report entry (llm.json lists only provider/model
 * names). Sub-directories are handled by the packages/documents mappers; unknown top-level files are
 * preserved as `imported_user_state` artifacts and listed in the report.
 */
export async function planUserState(tree: SourceTree, options: { now: string }): Promise<UserStatePlan> {
  const plan: UserStatePlan = {
    settings: [], episodes: [], events: [], cognitionItems: [], cognitionRelations: [], artifacts: [],
    files: [], skippedSensitive: [], unknownUserStateFields: [], interruptedCount: 0, rebuildable: 0, llmSummary: null,
  };
  for (const file of tree.files) {
    if (!file.relative.startsWith(`${USER_STATE_DIR}/`)) continue;
    const rel = file.relative;
    if (rel.slice(USER_STATE_DIR.length + 1).includes('/')) continue; // subdirectories: packages / documents mappers
    const name = rel.slice(USER_STATE_DIR.length + 1);
    const rule = skipRuleFor(rel);
    if (rule) {
      plan.files.push({ file: name, action: 'skip', reason: rule.reason });
      const entry: ImportReport['summary']['skippedSensitive'][number] = { file: name, category: rule.category, reason: rule.reason };
      if (rel === 'user-state/llm.json' && file.size <= MAX_FILE_BYTES) {
        const summary = sanitizedLlmSummary(safeJson(await readSourceText(tree, rel), MAX_FILE_BYTES));
        if (summary.providers.length) entry.providers = summary.providers;
        if (summary.models.length) entry.models = summary.models;
        plan.llmSummary = summary;
      }
      // Secret/device/transaction-log skips are always reported; runtime/cache noise only when import-relevant.
      if (rule.category !== 'cache') plan.skippedSensitive.push(entry);
      continue;
    }
    if (file.size > MAX_FILE_BYTES) { plan.files.push({ file: name, action: 'skip', reason: '文件过大' }); continue; }
    const mapping = KNOWN_FILES[name];
    const parsed = safeJson(await readSourceText(tree, rel), MAX_FILE_BYTES);
    if (parsed === undefined) {
      plan.files.push({ file: name, action: mapping ? mapping.action : 'skip', reason: 'JSON 损坏，未导入' });
      if (!mapping) plan.unknownUserStateFields.push(name);
      continue;
    }
    if (!mapping) {
      // Unknown file: preserve the original document as a versioned artifact instead of discarding it.
      plan.files.push({ file: name, action: 'skip', reason: '未识别文件，原样保留为 artifact' });
      plan.unknownUserStateFields.push(name);
      plan.artifacts.push({ kind: 'imported_user_state', schemaVersion: 1, sourceLabel: rel, payload: parsed, sourceVersion: await versionFor(tree, rel) });
      continue;
    }
    plan.files.push({ file: name, action: mapping.action, reason: mapping.reason });
    if (mapping.kind) {
      const value = settingValueFor(mapping.kind, parsed);
      if (!value) { plan.files[plan.files.length - 1].reason = '结构不受支持，原样保留为 artifact'; plan.artifacts.push({ kind: 'imported_user_state', schemaVersion: 1, sourceLabel: rel, payload: parsed, sourceVersion: await versionFor(tree, rel) }); continue; }
      const validation = validateUserStateValue(mapping.kind as never, value.value);
      const stored = validation.ok ? validation.value : value.value;
      if (!validation.ok) plan.files[plan.files.length - 1].reason = `字段校验失败（${validation.issues[0]?.message ?? '未知原因'}），原样保留`;
      plan.settings.push({ kind: mapping.kind, value: stored, sourceFile: name });
      continue;
    }
    if (name === 'mastery-timeline.json') {
      plan.artifacts.push({ kind: 'mastery_timeline', schemaVersion: 1, sourceLabel: rel, payload: parsed, sourceVersion: await versionFor(tree, rel) });
      continue;
    }
    if (name === 'learning-episodes.json') {
      const episodes = Array.isArray((record(parsed) ?? {}).episodes) ? (record(parsed) as { episodes: unknown[] }).episodes : [];
      episodes.slice(0, MAX_ROWS).forEach((value, index) => {
        const row = record(value);
        if (!row) return;
        const id = stableId('episode', row.id, index, `${name}:${tree.fingerprint}`);
        plan.episodes.push({
          id,
          type: text(row.type, 120) || 'unknown',
          occurredAt: isoOr(row.startedAt, isoOr(row.endedAt, options.now)),
          payload: row,
        });
      });
      continue;
    }
    if (name === 'flow-review-statistics.json') {
      const events = Array.isArray((record(parsed) ?? {}).events) ? (record(parsed) as { events: unknown[] }).events : [];
      events.slice(0, MAX_ROWS).forEach((value, index) => {
        const row = record(value);
        if (!row) return;
        const id = stableId('flow', row.id ?? row.episodeId, index, `${name}:${tree.fingerprint}`);
        plan.events.push({ id, kind: 'flow_statistics', occurredAt: isoOr(row.observedAt, isoOr(row.at, options.now)), payload: row });
      });
      // Snapshots are a recomputable style history; keep the whole original file so nothing is lost.
      const snapshots = Array.isArray((record(parsed) ?? {}).snapshots) ? (record(parsed) as { snapshots: unknown[] }).snapshots : [];
      if (snapshots.length) plan.artifacts.push({ kind: 'flow_review_statistics', schemaVersion: 1, sourceLabel: rel, payload: parsed, sourceVersion: await versionFor(tree, rel) });
      continue;
    }
    if (name === 'personal-cognition.json') {
      planCognition(parsed, plan, `${name}:${tree.fingerprint}`);
      continue;
    }
    if (mapping.action === 'merge') continue; // user-state.json is merged into note_user_states by the notes mapper
    // Agent/scene files: preserve the original document as a versioned artifact (never executed, never auto-resumed).
    if (mapping.action === 'interrupted') plan.interruptedCount += 1;
    plan.artifacts.push({ kind: artifactKindFor(name), schemaVersion: 1, sourceLabel: rel, payload: parsed, sourceVersion: await versionFor(tree, rel) });
  }
  // Ensure every known file appears even if missing from the tree (report action 'missing').
  for (const [name, mapping] of Object.entries(KNOWN_FILES)) {
    if (tree.files.some(file => file.relative === `${USER_STATE_DIR}/${name}`)) continue;
    if (skipRuleFor(`${USER_STATE_DIR}/${name}`)) continue;
    plan.files.push({ file: name, action: 'missing', reason: mapping.reason ?? '文件不存在' });
  }
  plan.unknownUserStateFields = [...new Set(plan.unknownUserStateFields)].slice(0, 100);
  const vectors = tree.files.filter(file => file.relative === 'user-state/personal-cognition-vectors.json');
  plan.rebuildable = vectors.reduce((sum, file) => sum + Math.max(1, file.size), 0) > 0 ? vectors.length : 0;
  return plan;
}

/** Extracts the server aggregate value from desktop wrapper files (settings/profile nest their payload). */
function settingValueFor(kind: string, parsed: unknown): { value: Record<string, unknown> } | null {
  const row = record(parsed);
  if (!row) return null;
  if (kind === 'settings') {
    const appSettings = record(row.appSettings) ?? row;
    // Q27: local-only/encryption/cloud-sync settings are never persisted on the server.
    return { value: stripForbiddenSettingsFields(appSettings) };
  }
  if (kind === 'profile') {
    if (!Object.hasOwn(row, 'profile') && !Object.hasOwn(row, 'conceptAliasMap')) return null;
    return { value: { profile: row.profile ?? null, conceptAliasMap: record(row.conceptAliasMap) ?? {} } };
  }
  return { value: row };
}

/** Maps desktop cognition records/links to canonical item/relation payloads with preserved revisions. */
function planCognition(parsed: unknown, plan: UserStatePlan, salt: string): void {
  const file = record(parsed) ?? {};
  const records = Array.isArray(file.records) ? file.records as Array<Record<string, unknown>> : [];
  // Desktop `withdrawn` records are cleared restatements: history-only, never current cognition.
  const withdrawn = new Set<string>();
  for (const item of records) if (item && typeof item === 'object' && item.withdrawn === true && typeof item.id === 'string') withdrawn.add(item.id);
  for (const [index, item] of records.slice(0, 5_000).entries()) {
    if (!item || typeof item !== 'object') continue;
    const id = stableId('cognition', item.id, index, salt);
    if (item.withdrawn === true || withdrawn.has(id)) continue;
    const revisions = Array.isArray(item.revisions) ? item.revisions as Array<Record<string, unknown>> : [];
    const latest = revisions[revisions.length - 1];
    const title = text(latest?.reason, 500) || text(item.docId, 500) || id;
    const textBody = extractCognitionText(latest) || `（导入认知记录 ${id}，完整历史在 payload.legacy）`;
    const tags = strings(latest?.tags, 20, 100);
    plan.cognitionItems.push({
      id,
      revision: Math.max(1, revisions.length),
      payload: {
        id, title, text: textBody.slice(0, 8000), kind: 'imported',
        ...(tags ? { tags } : {}),
        // Full record (all revisions, doc id, withdrawal flag) stays queryable for lossless review.
        legacy: item,
      },
    });
  }
  const links = Array.isArray(file.links) ? file.links as Array<Record<string, unknown>> : [];
  for (const [index, link] of links.slice(0, 5_000).entries()) {
    if (!link || typeof link !== 'object') continue;
    const id = stableId('relation', link.id, index, salt);
    const source = record(link.source), target = record(link.target);
    const sourceId = typeof source?.recordId === 'string' ? source.recordId : '';
    const targetId = typeof target?.recordId === 'string' ? target.recordId : '';
    // Relations must have both endpoints, and neither may point at a withdrawn (cleared) record.
    if (!sourceId || !targetId || withdrawn.has(sourceId) || withdrawn.has(targetId)) continue;
    plan.cognitionRelations.push({
      id,
      revision: 1,
      payload: {
        id, sourceId, targetId,
        relation: text(link.relation, 60) || 'related',
        ...(typeof link.reason === 'string' ? { reason: link.reason.slice(0, 2000) } : {}),
        legacy: link,
      },
    });
  }
}

function artifactKindFor(name: string): string {
  if (name.startsWith('agent-sessions')) return 'agent_sessions';
  if (name.startsWith('agent-tasks')) return 'agent_tasks';
  if (name.startsWith('agent-audit')) return 'agent_audit';
  if (name.startsWith('agent-checkpoints')) return 'agent_checkpoints';
  if (name.startsWith('agent-operations')) return 'agent_operations';
  if (name.startsWith('agent-workflow-drafts')) return 'agent_workflow_drafts';
  if (name.startsWith('scene-interaction-audit')) return 'scene_interaction_audit';
  if (name.startsWith('scene-assembly-audit')) return 'scene_assembly_audit';
  return 'imported_user_state';
}

function extractCognitionText(revision: Record<string, unknown> | undefined): string {
  if (!revision) return '';
  const branches = Array.isArray(revision.branches) ? revision.branches as Array<Record<string, unknown>> : [];
  const primary = branches.find(branch => branch?.kind === 'primary') ?? branches[0];
  const nodes = record(primary?.graph)?.nodes;
  if (!Array.isArray(nodes)) return '';
  return nodes.map(node => (record(node)?.text)).filter((value): value is string => typeof value === 'string').join('；').slice(0, 8000);
}

/** Content-addressed source version for inline artifacts (file path + sha256). */
function versionFor(tree: SourceTree, relative: string): Promise<string> {
  return sourceFileHash(tree, relative).then(hash => `import:${relative}:${hash}`.slice(0, 300));
}

export { record, text, strings };
