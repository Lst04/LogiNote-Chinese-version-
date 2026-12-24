import type { PlanResearchBundle } from './types.js';

export type { PlanResearchBundle, PlanResearchSource } from './types.js';

export function stormPublicationDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T|$)/u.test(value)) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value.slice(0, 10) ? value.slice(0, 10) : undefined;
}

export function planResearchSubject(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || [...value.trim()].length > 120 || /[\r\n\u0000]/u.test(value)) {
    throw new Error('请填写 1～120 字的公开学习主题，不要填写私人经历或笔记正文。');
  }
  return value.trim();
}

export function validatePlanResearch(value: PlanResearchBundle, subject: string): PlanResearchBundle {
  if (!value || value.subject !== planResearchSubject(subject) || !Number.isFinite(Date.parse(value.retrievedAt))
    || !Array.isArray(value.sources) || !value.sources.length || value.sources.length > 6
    || !Array.isArray(value.queries) || !value.queries.length || value.queries.length > 3
    || value.queries.some(query => typeof query !== 'string' || !query.trim() || [...query].length > 128)
    || !Array.isArray(value.warnings) || value.warnings.length > 12 || value.warnings.some(item => typeof item !== 'string' || item.length > 300)) {
    throw new Error('未取得有效的规划联网材料，请重试，或明确关闭联网生成未核实草图。');
  }
  const urls = new Set<string>();
  for (const [index, source] of value.sources.entries()) {
    const url = new URL(source.url);
    if (source.id !== `P${index + 1}` || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || source.url.length > 4096 || /[\s<>"`{}\\]/u.test(source.url) || urls.has(source.url)
      || typeof source.title !== 'string' || !source.title.trim() || source.title.length > 300
      || typeof source.excerpt !== 'string' || source.excerpt.length < 100 || source.excerpt.length > 2200
      || !['page-excerpt', 'abstract'].includes(source.coverage)
      || source.publishedAt !== undefined && stormPublicationDate(source.publishedAt) !== source.publishedAt) throw new Error('规划来源材料不完整，请重新联网取证。');
    urls.add(source.url);
  }
  return structuredClone(value);
}
