import {
  planResearchSubject,
  validatePlanResearch,
  type PlanResearchBundle,
} from '../../packages/core/src/planResearch';
import { buildPlanResearchPrompt } from './planResearchPrompt';

export type { PlanResearchBundle, PlanResearchSource } from '../../packages/core/src/planResearch';
export { planResearchSubject, validatePlanResearch };

export interface PlanResearchPreparation {
  research?: PlanResearchBundle;
  notice?: string;
}

/** Only draft generation may degrade to offline. Strict research/Agent receipts
 * keep their existing validation and never acquire fabricated sources. */
export async function preparePlanResearch(subject: string, signal?: AbortSignal, {
  collect = collectPlanResearch, timeoutMs = 25_000,
}: { collect?: typeof collectPlanResearch; timeoutMs?: number } = {}): Promise<PlanResearchPreparation> {
  subject = planResearchSubject(subject);
  signal?.throwIfAborted();
  const budget = new AbortController();
  const combined = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal;
  const timer = setTimeout(() => budget.abort(new DOMException('规划资料检索超时', 'TimeoutError')), timeoutMs);
  let stop!: () => void;
  try {
    const aborted = new Promise<never>((_, reject) => {
      stop = () => reject(combined.reason);
      combined.addEventListener('abort', stop, { once: true });
    });
    const result = await Promise.race([Promise.resolve().then(() => {
      combined.throwIfAborted(); return collect(subject, combined);
    }), aborted]);
    signal?.throwIfAborted();
    const research = validatePlanResearch(result, subject);
    return { research, notice: research.warnings.find(warning => warning.includes('部分联网检索未完成')) };
  } catch {
    signal?.throwIfAborted(); // Explicit Stop must never start an offline model request.
    return { notice: '联网补充未完成，已按离线草图继续（未联网核实）。可在生成后重新联网补充。' };
  } finally {
    clearTimeout(timer);
    combined.removeEventListener('abort', stop);
  }
}

export function planResearchContext(bundle?: PlanResearchBundle): string {
  return buildPlanResearchPrompt(bundle).text;
}

export function checkPlanResearchCitations(text: string, bundle?: PlanResearchBundle): void {
  const ids = [...text.matchAll(/\[P(\d+)\]/gu)].map(match => `P${match[1]}`);
  if (bundle ? !ids.length || ids.some(id => !bundle.sources.some(source => source.id === id)) : ids.length > 0) {
    throw new Error('计划缺少真实联网来源编号或引用了不存在的来源，请重新生成。');
  }
}

/** The editable wizard draft may keep an uncited plan, but must not present it
 * as source-verified. Agent research receipts still use the strict check above. */
export function checkPlanDraftResearchCitations(text: string, bundle?: PlanResearchBundle, visibleSourceIds?: readonly string[]): string | undefined {
  if (bundle && !/\[P\d+\]/u.test(text)) {
    return '来源核验未完成：已取得联网材料，但计划未提供来源编号。蓝图已保留，可继续编辑，请核对来源后再采用。';
  }
  checkPlanResearchCitations(text, bundle);
  if (visibleSourceIds && [...text.matchAll(/\[P(\d+)\]/gu)].some(match => !visibleSourceIds.includes(`P${match[1]}`))) {
    throw new Error('计划引用了本轮未提供的来源，请重新生成。');
  }
  return undefined;
}

export async function collectPlanResearch(subject: string, signal?: AbortSignal): Promise<PlanResearchBundle> {
  subject = planResearchSubject(subject);
  signal?.throwIfAborted();
  const api = window.electronAPI?.planResearch;
  if (!api?.search || !api.cancel) throw new Error('规划联网需要更新后的桌面版，请重启；或关闭联网生成未核实草图。');
  const requestId = crypto.randomUUID();
  let dispatched = false, rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  const cancel = () => {
    if (dispatched) void api.cancel(requestId).catch(() => {});
    rejectAbort(signal?.reason || new DOMException('规划检索已停止', 'AbortError'));
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const result = await Promise.race([Promise.resolve().then(() => {
      signal?.throwIfAborted(); dispatched = true; return api.search(subject, requestId);
    }), aborted]);
    signal?.throwIfAborted();
    return validatePlanResearch(result, subject);
  } finally { signal?.removeEventListener('abort', cancel); }
}
