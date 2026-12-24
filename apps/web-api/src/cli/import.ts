/** Phase 9 import CLI: dry-run report + batched transactional import. See docs/web-platform/migration-dry-run.md. */
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { allowOptions, boolOption, CliExit, CliUsageError, fail, integerOption, invokedDirectly, parseArgs, requireString, stringOption } from './index.js';
import { openCliContext, closeCliContext, resolveTarget, queueRebuilds, type CliContext } from './context.js';
import { buildImportPlan } from '../import/plan.js';
import { applyImportPlan } from '../import/apply.js';
import { describeReport, reportExitCode } from '../import/report.js';
import type { ImportReport } from '../import/report.js';
import { findReusableRun, insertRun, finishRun, workspaceHasData } from '../import/repository.js';
import { ImportSourceError } from '../import/source.js';
import { ApiError } from '../errors.js';

const DEFAULT_BATCH_SIZE = 250;

async function main(): Promise<void> {
  const { command, options } = parseArgs(process.argv.slice(2), 'import');
  if (command !== 'import') throw new CliUsageError('入口仅支持 import；请使用 cli/import.js。');
  allowOptions(options, ['source', 'user', 'workspace', 'dry-run', 'report', 'mode', 'yes', 'force', 'batch-size']);
  const source = requireString(options, 'source');
  const userArgument = requireString(options, 'user');
  const dryRun = boolOption(options, 'dry-run');
  const modeOption = stringOption(options, 'mode');
  if (!dryRun && modeOption !== 'add' && modeOption !== 'replace') throw new CliUsageError('正式导入必须显式 --mode add 或 --mode replace。');
  if (dryRun && modeOption !== undefined && modeOption !== 'add' && modeOption !== 'replace') throw new CliUsageError('--mode 仅支持 add 或 replace。');
  const mode = (modeOption === 'add' || modeOption === 'replace') ? modeOption : 'add';
  const batchSize = integerOption(options, 'batch-size', DEFAULT_BATCH_SIZE, 1, 2000);
  const force = boolOption(options, 'force');
  const reportPath = stringOption(options, 'report');
  if (reportPath) {
    // Reports are written to an operator-supplied path; never inside the read-only source.
    // Compare real paths so a symlinked --source (or report dir) cannot bypass the guard.
    const { realpath } = await import('node:fs/promises');
    const output = await realpath(path.resolve(reportPath)).catch(() => path.resolve(reportPath));
    const resolvedSource = await realpath(path.resolve(source)).catch(() => path.resolve(source));
    const reportDir = path.dirname(output);
    if (output === resolvedSource || output.startsWith(`${resolvedSource}${path.sep}`)
      || await (async () => {
        const dir = await realpath(reportDir).catch(() => reportDir);
        return dir === resolvedSource || dir.startsWith(`${resolvedSource}${path.sep}`);
      })()) {
      throw new CliUsageError('--report 不能写入源目录。');
    }
  }
  const context = await openCliContext();
  try {
    const result = await runImport(context, {
      source, user: userArgument, workspace: stringOption(options, 'workspace'),
      mode, dryRun, force, batchSize, yes: boolOption(options, 'yes'), reportPath,
    });
    if (!result.ok) fail('源目录不可导入（存在阻断错误）。', 1);
  } finally {
    await closeCliContext(context);
  }
}

export interface ImportRunOptions {
  source: string; user: string; workspace?: string;
  /** Dry-run plans only (no business writes, no ledger row). Defaults to false (real import). */
  dryRun?: boolean;
  mode: 'add' | 'replace';
  force?: boolean;
  yes?: boolean;
  batchSize?: number;
  reportPath?: string;
  /** Suppress stdout summary lines (drill collects the report itself). */
  quiet?: boolean;
}
export interface ImportRunResult {
  ok: boolean;
  dryRun: boolean;
  exitCode: 0 | 1 | 2;
  report: ImportReport;
  applied?: Record<string, number>;
  idempotent: boolean;
  target: { userId: string; workspaceId: string };
}

/**
 * Reusable import orchestration (CLI + Phase 10 drill): dry-run report, idempotent replay,
 * ownership/mode guards, batched apply, ledger, rebuild enqueue. Throws CliUsageError for
 * operator errors and ImportSourceError/ApiError for source/target problems.
 */
export async function runImport(context: CliContext, input: ImportRunOptions): Promise<ImportRunResult> {
  const { source, user: userArgument, dryRun = false, mode, force = false, yes = false, batchSize = DEFAULT_BATCH_SIZE, reportPath, quiet = false } = input;
  const target = await resolveTarget(context.db, userArgument, input.workspace);
  const plan = await buildImportPlan({ sourceArgument: source, target: { userId: target.userId, workspaceId: target.workspaceId, mode: dryRun ? 'dry-run' : mode }, now: new Date().toISOString(), blobStore: context.blobStore });
  const existing = await findReusableRun(context.db, target.workspaceId, plan.tree.fingerprint, dryRun ? 'dry-run' : mode);
  plan.report.reuse = { existingImportRunId: existing?.id ?? null, idempotent: Boolean(existing) };
  const hasData = await workspaceHasData(context.db, target.workspaceId);
  if (dryRun) {
    if (existing) plan.report.warnings.push({ code: 'idempotent_rerun', message: '相同来源与模式的导入已完成（run 已存在）；正式导入将直接返回回执。' });
    if (hasData) plan.report.warnings.push({ code: 'workspace_has_data', message: '目标工作区已有数据：正式导入必须显式 --mode add 或 --mode replace。' });
    await emit(plan.report, reportPath, quiet);
    const code = reportExitCode(plan.report);
    if (!quiet) {
      process.stdout.write(`dry-run 退出码：${code}（${code === 0 ? '可导入' : code === 2 ? '有警告' : '不可导入'}）。\n`);
      // Only the CLI process adopts the report exit code; library callers (drill/tests) inspect
      // `result.exitCode` instead of mutating their own process state.
      if (code !== 0) process.exitCode = code;
    }
    return { ok: code !== 1, dryRun: true, exitCode: code, report: plan.report, idempotent: Boolean(existing), target: { userId: target.userId, workspaceId: target.workspaceId } };
  }
  if (existing && !force) {
    // Idempotent replay: return the stored receipt without writing business rows.
    plan.report.reuse = { existingImportRunId: existing.id, idempotent: true };
    plan.report.applied = storedApplied(existing.report);
    plan.report.generatedAt = new Date().toISOString();
    await emit(plan.report, reportPath, quiet);
    if (!quiet) process.stdout.write(`已复用成功导入（run ${existing.id.slice(0, 8)}…），未重复写入。\n`);
    return { ok: true, dryRun: false, exitCode: 0, report: plan.report, applied: plan.report.applied, idempotent: true, target: { userId: target.userId, workspaceId: target.workspaceId } };
  }
  if (force && existing) plan.report.reuse.forced = true;
  if (plan.report.blocking.length > 0) {
    await emit(plan.report, reportPath, quiet);
    return { ok: false, dryRun: false, exitCode: 1, report: plan.report, idempotent: false, target: { userId: target.userId, workspaceId: target.workspaceId } };
  }
  if (hasData && !force && mode === 'add' && !yes) {
    throw new CliUsageError('目标工作区已有数据；仅追加请确认传入 --yes，或使用 --mode replace。');
  }
  if (hasData && !force && mode === 'replace' && !yes) {
    throw new CliUsageError('覆盖导入已有数据的工作区需同时传入 --yes。');
  }
  const runId = await insertRun(context.db, {
    workspaceId: target.workspaceId, userId: target.userId, fingerprint: plan.tree.fingerprint, mode, status: 'running',
    report: { ...plan.report, target: { ...plan.report.target, workspaceId: target.workspaceId } } as unknown as Record<string, unknown>,
  });
  try {
    let queued = { documentJobs: 0, parseJobs: 0, noteJobs: 0, failed: 0 };
    const applied = await applyImportPlan(context.db, plan, { workspaceId: target.workspaceId, userId: target.userId }, {
      mode, batchSize, blobStore: context.blobStore,
      enqueueRebuilds: ids => queueRebuilds(context, target.workspaceId, target.userId, ids).then(value => { queued = value; }),
    });
    const appliedRows: Record<string, number> = {
      notes: applied.notes, note_user_states: applied.noteStates, files: applied.documents, documents: applied.documents,
      generated_artifacts: applied.artifacts, user_settings: applied.settings, learning_episodes: applied.episodes,
      learning_events: applied.events, cognition_items: applied.cognitionItems, cognition_relations: applied.cognitionRelations,
      skipped_existing: applied.skippedExisting, seeded_structured: applied.seededStructured,
      textbook_linked: applied.textbookLinked, parse_jobs: queued.parseJobs, index_jobs: queued.documentJobs, note_index_jobs: queued.noteJobs,
      queue_failures: queued.failed, batches: applied.batches,
    };
    const finished: ImportReport = { ...plan.report, applied: appliedRows, generatedAt: new Date().toISOString() };
    finished.reuse = { existingImportRunId: runId, idempotent: false, ...(force ? { forced: true } : {}) };
    await finishRun(context.db, runId, 'succeeded', finished as unknown as Record<string, unknown>);
    await emit(finished, reportPath, quiet);
    if (!quiet) {
      process.stdout.write(`导入完成：笔记 ${applied.notes}，个人状态 ${applied.noteStates}，资料 ${applied.documents}（已解析种子 ${applied.seededStructured}），生成物 ${applied.artifacts}，教科书回写 ${applied.textbookLinked}，跳过已存在 ${applied.skippedExisting}（批 ${applied.batches}）。\n`);
      process.stdout.write(`已入队：解析 ${queued.parseJobs}、资料索引 ${queued.documentJobs}、笔记索引 ${queued.noteJobs}${queued.failed ? `（${queued.failed} 个入队失败）` : ''}；Worker 负责重建索引（导入本身不调用模型）。\n`);
    }
    return { ok: true, dryRun: false, exitCode: 0, report: finished, applied: appliedRows, idempotent: false, target: { userId: target.userId, workspaceId: target.workspaceId } };
  } catch (error) {
    const safe = safeErrorMessage(error);
    await finishRun(context.db, runId, 'failed', {
      ...plan.report, error: safe, applied: { notes: 0 }, finishedAt: new Date().toISOString(),
    } as unknown as Record<string, unknown>).catch(() => undefined);
    throw error;
  }
}

function storedApplied(report: unknown): Record<string, number> | undefined {
  const applied = (report as ImportReport | undefined)?.applied;
  return applied && typeof applied === 'object' ? applied : undefined;
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof ImportSourceError) return error.message.slice(0, 300);
  if (error instanceof ApiError) return error.message.slice(0, 500);
  return '导入批次失败；当前批已回滚，可修复后重试。';
}

async function emit(report: ImportReport, reportPath: string | undefined, quiet = false): Promise<void> {
  if (!quiet) for (const line of describeReport(report)) process.stdout.write(`${line}\n`);
  if (reportPath) await writeFile(reportPath, JSON.stringify(report, null, 2), { encoding: 'utf8', mode: 0o600 });
  // stdout summary only; reports never contain secrets.
}

if (invokedDirectly(import.meta.url)) {
  main().catch(error => {
    if (error instanceof CliExit) return;
    if (error instanceof CliUsageError) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; return; }
    process.stderr.write(`导入失败：${safeErrorMessage(error)}\n`);
    process.exitCode = 1;
  });
}
