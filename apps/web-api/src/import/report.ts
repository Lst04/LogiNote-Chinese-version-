/** Dry-run / final import report shape (docs/web-platform/migration-dry-run.md §3). Exit codes 0/2/1. */

export type SkippedSensitiveEntry = { file: string; category: string; reason: string; providers?: string[]; models?: string[] };

export interface ImportReport {
  schemaVersion: 1;
  generatedAt: string;
  source: { root: string; label: string; fingerprint: string; appVersionHint?: string };
  target: { userId: string; workspaceId: string | null; mode: 'dry-run' | 'add' | 'replace' };
  blocking: Array<{ code: string; message: string; path?: string }>;
  warnings: Array<{ code: string; message: string; path?: string }>;
  summary: {
    notes: {
      total: number; byType: { project: number; knowledge: number }; orphanMarkdown: number; idCollisions: number;
      missingBody: number; corrupt: number; orphanStateRows: number;
    };
    noteUserStates: { total: number; unmappedFields: number; invalidRows: number; withPersonalState: number };
    userStateFiles: Array<{ file: string; action: 'import' | 'merge' | 'skip' | 'truncate' | 'interrupted' | 'missing'; reason?: string }>;
    documents: { count: number; totalBytes: number; hashMismatch: number; missingOriginal: number; unsupported: number; bindings: number };
    ragIndex: { rebuildable: number; preservedArtifacts: number; unknownFiles: number };
    packages: { sceneSkills: number; scenePacks: number; h5p: number; interactiveFigures: number; textbookJobs: number; progressiveCourses: number };
    jobs: { interrupted: number };
    skippedSensitive: SkippedSensitiveEntry[];
    /** Provider/model names from llm.json only (never keys or base URLs). */
    llmProviders?: string[];
    llmModels?: string[];
  };
  unknownFields: { note: string[]; userState: string[]; ragIndex: string[] };
  plannedRows: Record<string, number>;
  samples: { notes: string[]; documents: string[]; artifacts: string[] };
  reuse: { existingImportRunId: string | null; idempotent: boolean; forced?: boolean };
  /** Present only on a real (non-dry-run) import: row counts actually written. */
  applied?: Record<string, number>;
}

/** Exit code mapping: 0 importable with no blockers, 2 warnings only, 1 blockers. */
export function reportExitCode(report: ImportReport): 0 | 1 | 2 {
  if (report.blocking.length > 0) return 1;
  if (report.warnings.length > 0) return 2;
  return 0;
}

/** Human-readable summary printed to stdout (never contains secrets or file contents). */
export function describeReport(report: ImportReport): string[] {
  const lines: string[] = [];
  lines.push(`导入报告（${report.target.mode}）: 源 ${report.source.label} 指纹 ${report.source.fingerprint.slice(0, 12)}…`);
  lines.push(`笔记 ${report.summary.notes.total}（项目 ${report.summary.notes.byType.project} / 知识 ${report.summary.notes.byType.knowledge}），个人状态 ${report.summary.noteUserStates.total}`);
  lines.push(`资料 ${report.summary.documents.count} 个（${report.summary.documents.totalBytes} 字节），生成物 ${report.summary.ragIndex.preservedArtifacts}，可重建索引 ${report.summary.ragIndex.rebuildable}`);
  lines.push(`教材任务 ${report.summary.packages.textbookJobs}，渐进课程 ${report.summary.packages.progressiveCourses}，中断任务 ${report.summary.jobs.interrupted}`);
  if (report.summary.skippedSensitive.length) lines.push(`跳过敏感文件: ${report.summary.skippedSensitive.map(entry => entry.file).join(', ')}`);
  if (report.summary.llmProviders?.length) lines.push(`llm.json 供应商（仅名称）: ${report.summary.llmProviders.join(', ')}`);
  const planned = Object.entries(report.plannedRows).filter(([, count]) => count > 0).map(([table, count]) => `${table}=${count}`);
  if (planned.length) lines.push(`预计写入: ${planned.join('，')}`);
  if (report.reuse.idempotent) lines.push(`幂等复用: 已有成功导入 ${report.reuse.existingImportRunId ?? ''}`);
  for (const warning of report.warnings.slice(0, 20)) lines.push(`警告: ${warning.message}${warning.path ? ` (${warning.path})` : ''}`);
  for (const blocker of report.blocking.slice(0, 20)) lines.push(`阻断: ${blocker.message}${blocker.path ? ` (${blocker.path})` : ''}`);
  return lines;
}
