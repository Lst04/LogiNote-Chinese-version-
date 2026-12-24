import type {
  NoteItem,
  UserNoteState,
  UserStateFile,
  ProfileStateFile,
  SettingsStateFile,
  LlmStateFile,
  UserProfile,
  LlmSettings,
  VaultSettings,
  RawAnalysisFile,
  StyleSnapshotFile,
  StyleTrendFile,
  WordCloudFile,
} from '../types';
import type { MasteryTimelineFile } from './learningAbility/types';
import type { LearningEpisodeFile } from './memory/types';
import { normalizeLearningEpisodeFile } from './memory/types';
import { normalizeMasteryTimeline } from './learningAbility/timelineCompatibility.ts';
import {
  SHARABLE_NOTE_FIELDS as CORE_SHARABLE_NOTE_FIELDS,
  USER_STATE_FIELDS as CORE_USER_STATE_FIELDS,
  splitSharableFields as splitCoreSharableFields,
  splitUserStateFields as splitCoreUserStateFields,
  hasAnyUserState as hasCoreAnyUserState,
  mergeNote as mergeCoreNote,
  mergeLegacyNoteState as mergeCoreLegacyNoteState,
} from '../../packages/core/src/noteFields';

/**
 * 存储重构核心：把 NoteItem 在磁盘层拆分为「可分享内容」与「个人状态」。
 * 纯领域字段/拆分/合并实现位于 packages/core（无 DOM / Electron 依赖）；
 * 本文件保留桌面端既有导出名称与 user-state 文件序列化辅助，供主进程与前端共用。
 */

// Re-exported for compatibility with existing desktop imports (values live in packages/core).
export const SHARABLE_NOTE_FIELDS = CORE_SHARABLE_NOTE_FIELDS;
export const USER_STATE_FIELDS = CORE_USER_STATE_FIELDS;
export const splitSharableFields = (note: NoteItem): NoteItem => splitCoreSharableFields(note);
export const splitUserStateFields = (note: NoteItem): UserNoteState => splitCoreUserStateFields(note) as UserNoteState;
export const hasAnyUserState = (state?: UserNoteState): boolean => hasCoreAnyUserState(state as unknown as Record<string, unknown> | undefined);
export const mergeNote = (contentNote: NoteItem, state?: UserNoteState): NoteItem => mergeCoreNote<NoteItem, UserNoteState>(contentNote, state);
export const mergeLegacyNoteState = (legacy: UserNoteState, current?: UserNoteState): UserNoteState => mergeCoreLegacyNoteState(legacy, current) as UserNoteState;

/** user-state 目录下的子文件名（主进程与前端约定一致） */
export const USER_STATE_FILES = {
  noteStates: 'user-state.json',
  profile: 'profile.json',
  settings: 'settings.json',
  llm: 'llm.json',
  masteryTimeline: 'mastery-timeline.json',
  styleRaw: 'style-raw-analysis.json',
  styleSnapshot: 'style-snapshot.json',
  styleTrend: 'style-trend.json',
  wordCloud: 'style-wordcloud.json',
  learningEpisodes: 'learning-episodes.json',
  flowStatistics: 'flow-review-statistics.json',
  cognition: 'personal-cognition.json',
  resourceState: 'resource-state.json',
  agentAudit: 'agent-audit.json',
  agentCheckpoints: 'agent-checkpoints.json',
  agentWorkflowDrafts: 'agent-workflow-drafts.json',
  agentSessions: 'agent-sessions.json',
  agentOperations: 'agent-operations.json',
  knowledgeLifecycle: 'knowledge-lifecycle.json',
  agentTasks: 'agent-tasks.json',
  sceneInteractionAudit: 'scene-interaction-audit.json',
  sceneAssemblyAudit: 'scene-assembly-audit.json',
} as const;

/* ===== user-state 各子文件序列化 ===== */

function stringify(file: unknown): string {
  return JSON.stringify(file, null, 2);
}

export function serializeUserStateFile(noteStates: Record<string, UserNoteState>): string {
  const file: UserStateFile = { version: 1, noteStates };
  return stringify(file);
}

export function deserializeUserStateFile(text: string): Record<string, UserNoteState> {
  try {
    const parsed = JSON.parse(text) as UserStateFile;
    return parsed?.noteStates ?? {};
  } catch {
    return {};
  }
}

export function serializeProfileState(profile: UserProfile, conceptAliasMap: Record<string, string>): string {
  const file: ProfileStateFile = { version: 1, profile, conceptAliasMap };
  return stringify(file);
}

export function deserializeProfileState(text: string): ProfileStateFile | null {
  try {
    return JSON.parse(text) as ProfileStateFile;
  } catch {
    return null;
  }
}

export function serializeSettingsState(appSettings: VaultSettings): string {
  const file: SettingsStateFile = { version: 1, appSettings };
  return stringify(file);
}

export function deserializeSettingsState(text: string): VaultSettings | null {
  try {
    return (JSON.parse(text) as SettingsStateFile)?.appSettings ?? null;
  } catch {
    return null;
  }
}

export function serializeLlmState(settings: LlmSettings): string {
  const file: LlmStateFile = { version: 1, settings };
  return stringify(file);
}

export function deserializeLlmState(text: string): LlmSettings | null {
  try {
    return (JSON.parse(text) as LlmStateFile)?.settings ?? null;
  } catch {
    return null;
  }
}

export function serializeMasteryTimelineState(file: MasteryTimelineFile): string {
  return stringify(file);
}

export function deserializeMasteryTimelineState(text: string): MasteryTimelineFile | null {
  try {
    return normalizeMasteryTimeline(JSON.parse(text));
  } catch {
    return null;
  }
}

export function serializeLearningEpisodeState(file: LearningEpisodeFile): string {
  return stringify(normalizeLearningEpisodeFile(file));
}

export function deserializeLearningEpisodeState(text: string, strict = false): LearningEpisodeFile | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (strict && parsed === null) return null;
    return normalizeLearningEpisodeFile(parsed, strict);
  } catch {
    return null;
  }
}

/* ===== 表达风格 / 词云文件（style-raw-analysis / style-snapshot / style-trend / style-wordcloud） ===== */

export function serializeStyleRawState(file: RawAnalysisFile): string {
  return stringify(file);
}

export function deserializeStyleRawState(text: string): RawAnalysisFile | null {
  try {
    return JSON.parse(text) as RawAnalysisFile;
  } catch {
    return null;
  }
}

export function serializeStyleSnapshotState(file: StyleSnapshotFile): string {
  return stringify(file);
}

export function deserializeStyleSnapshotState(text: string): StyleSnapshotFile | null {
  try {
    return JSON.parse(text) as StyleSnapshotFile;
  } catch {
    return null;
  }
}

export function serializeStyleTrendState(file: StyleTrendFile): string {
  return stringify(file);
}

export function deserializeStyleTrendState(text: string): StyleTrendFile | null {
  try {
    return JSON.parse(text) as StyleTrendFile;
  } catch {
    return null;
  }
}

export function serializeWordCloudState(file: WordCloudFile): string {
  return stringify(file);
}

export function deserializeWordCloudState(text: string): WordCloudFile | null {
  try {
    return JSON.parse(text) as WordCloudFile;
  } catch {
    return null;
  }
}
