import type { JobData } from '../jobs/jobService.js';
import type { LocalBlobStore } from '../storage/blobStore.js';
import { readArtifactPayload, storeArtifact } from '../documents/artifacts.js';
import type { TextbookPipelineDeps, TextbookPlan, CallContext } from './pipeline.js';
import { createHashHex } from './hash.js';
import {
  TextbookPipelineError, normalizePlan, parseJsonObject, TEXTBOOK_MAX_CHAPTERS, callModel,
  createPipelineContext, handlePipelineFailure, validateWorkflowInput, typedSources,
} from './pipeline.js';
import {
  PROGRESSIVE_COURSE_KIND, PROGRESSIVE_PAGE_KIND, PROGRESSIVE_PLAN_KIND, TEXTBOOK_ARTIFACT_SCHEMA_VERSION,
  progressivePlanInputSchema, progressivePageInputSchema,
} from '../shared/workflows/textbookSchemas.js';
import { TEXTBOOK_CHAPTER_PROMPT } from '../shared/workflows/textbookPrompts.js';
import { buildTextbookSources } from './sourceSelection.js';
import { getNoteForTextbook } from './noteWriteBack.js';

export const PROGRESSIVE_PAGE_MAX = 4;

/**
 * Progressive course pipeline: plan the mainline once (checkpointed as an internal
 * progressive_plan artifact), then generate one page per model call as `progressive_page`
 * artifacts, checkpointed by (course hash + page hash). The final `progressive_course`
 * artifact indexes its pages; reading progress persists in
 * note_user_states.data.progressiveProgress (written by the client, never by the job).
 */
export async function runProgressiveJob(deps: TextbookPipelineDeps, job: { id: string; data: JobData; retryCount: number }): Promise<void> {
  const { db, blobStore, jobs } = deps;
  const state = await createPipelineContext(deps, job, '已停止课程生成。');
  const { data, workspaceId, projectNoteId, jobId, ctx, isCancelled } = state;
  const progress = (value: number): Promise<void> => jobs.updateProgress(jobId, { progress: value }).catch(() => undefined);
  try {
    const note = await getNoteForTextbook(db, workspaceId, projectNoteId);
    if (!note) throw new TextbookPipelineError('project note missing', '项目笔记不存在。', 'invalid_input');
    const sourceIds = Array.isArray(data.sourceDocumentIds) ? data.sourceDocumentIds.filter((id): id is string => typeof id === 'string') : [];
    const sources = await buildTextbookSources(db, blobStore, workspaceId, sourceIds);
    if (!deps.config.llm.available) throw new TextbookPipelineError('model not configured', '模型服务尚未配置。', 'model_not_configured');
    await progress(5);
    const courseHash = createHashHex(`${projectNoteId}:${note.title}:${sources.map(item => item.sourceId).join('|')}:${String(data.goal ?? '')}`);
    const resume = data.resume === true;
    let plan: TextbookPlan | null = null;
    if (resume) {
      const savedPlan = (await db.query<{ id: string; payload: { chapters?: unknown } | null }>(
        `SELECT id, payload FROM generated_artifacts
          WHERE workspace_id=$1 AND kind=$2 AND note_id=$3 AND source_version=$4 AND document_id IS NULL LIMIT 1`,
        [workspaceId, PROGRESSIVE_PLAN_KIND, projectNoteId, courseHash])).rows[0];
      if (savedPlan) {
        try {
          const payload = savedPlan.payload !== null && savedPlan.payload !== undefined
            ? savedPlan.payload
            : await readArtifactPayload(db, blobStore, savedPlan.id) as { chapters?: unknown } | null;
          plan = normalizePlan(payload, sources, note.title);
        } catch { plan = null; }
      }
    }
    if (!plan) {
      if (await isCancelled()) throw new TextbookPipelineError('cancelled', '已停止课程生成。', 'cancelled');
      const planInput = validateWorkflowInput(progressivePlanInputSchema, {
        projectTitle: note.title,
        goal: typeof data.goal === 'string' ? data.goal.slice(0, 4000) : note.title,
        sources: typedSources(sources).slice(0, 8),
        ...(typeof data.pageCount === 'number' ? { pageCount: Math.max(1, Math.min(4, Math.round(data.pageCount))) } : {}),
      }, 'progressive-plan');
      const planResult = await callModel(ctx, {
        workflowId: 'progressive-plan',
        systemPrompt: `${TEXTBOOK_CHAPTER_PROMPT.replace('按已校验蓝图写当前一章，不修改蓝图或编造证据。', '按给定的课程主线编写指定的一页，不修改主线或编造证据。')}\n\n你正在确定渐进课程的完整主线，只输出 JSON 规划（不是某一页正文）。`,
        userInput: `这是渐进课程规划。项目：${planInput.projectTitle}\n目标：${String(planInput.goal ?? note.title)}\n页数：${Number(planInput.pageCount ?? 3)}\n来源原文：\n${(planInput.sources ?? []).map(source => `[${source.sourceId}]《${source.title}》\n${source.text}`).join('\n\n')}\n\n只输出 JSON：{"title":"课程标题","objectives":[{"text":"总体目标"}],"chapters":[{"title":"第 1 页标题","sourceIds":["来源编号"]}]}`,
        temperature: 0.3, maxTokens: 4000,
      }, () => undefined);
      plan = normalizePlan(parseJsonObject(planResult.text), sources, note.title) ?? (() => { throw new TextbookPipelineError('plan invalid', '课程主线生成失败，请稍后重试。'); })();
      await storeArtifact(db, blobStore, {
        workspaceId, kind: PROGRESSIVE_PLAN_KIND, schemaVersion: TEXTBOOK_ARTIFACT_SCHEMA_VERSION,
        noteId: projectNoteId, sourceVersion: courseHash,
        payload: { schemaVersion: TEXTBOOK_ARTIFACT_SCHEMA_VERSION, projectNoteId, title: plan.title, objectives: plan.objectives, chapters: plan.chapters },
      });
    }
    const pageCount = Math.max(1, Math.min(PROGRESSIVE_PAGE_MAX, plan.chapters.length || TEXTBOOK_MAX_CHAPTERS));
    const pages: Array<{ id: string; title: string; artifactId: string }> = [];
    for (let index = 0; index < pageCount; index += 1) {
      if (await isCancelled()) throw new TextbookPipelineError('cancelled', '已停止课程生成。', 'cancelled');
      const chapter = plan.chapters[index];
      const pageHash = createHashHex(`${courseHash}:${chapter.id}:${chapter.title}`);
      const existing = await db.query<{ id: string }>(
        `SELECT id FROM generated_artifacts WHERE workspace_id=$1 AND kind=$2 AND note_id=$3 AND source_version=$4 AND document_id IS NULL`,
        [workspaceId, PROGRESSIVE_PAGE_KIND, projectNoteId, pageHash]);
      if (existing.rows[0]) {
        pages.push({ id: chapter.id, title: chapter.title, artifactId: existing.rows[0].id });
        await progress(10 + Math.round(((index + 1) / pageCount) * 70));
        continue;
      }
      await progress(10 + Math.round((index / pageCount) * 70));
      if (await isCancelled()) throw new TextbookPipelineError('cancelled', '已停止课程生成。', 'cancelled');
      const pageSources = typedSources(sources.filter(source => chapter.sourceIds.includes(source.sourceId)).length
        ? sources.filter(source => chapter.sourceIds.includes(source.sourceId)) : sources).slice(0, 8);
      const pageInput = validateWorkflowInput(progressivePageInputSchema, {
        projectTitle: note.title, courseTitle: plan.title,
        chapters: plan.chapters.map(item => ({ id: item.id, title: item.title, sourceIds: item.sourceIds })),
        page: { id: chapter.id, title: chapter.title, sourceIds: chapter.sourceIds },
        pageIndex: index, sources: pageSources,
      }, 'progressive-page');
      const pageResult = await callModel(ctx, {
        workflowId: 'progressive-page',
        systemPrompt: TEXTBOOK_CHAPTER_PROMPT,
        userInput: `项目：${pageInput.projectTitle}\n课程：${pageInput.courseTitle}\n主线：${JSON.stringify(pageInput.chapters)}\n当前页：${JSON.stringify(pageInput.page)}（第 ${pageInput.pageIndex + 1} 页）\n来源原文：\n${pageInput.sources.map(source => `[${source.sourceId}]《${source.title}》\n${source.text}`).join('\n\n') || '(无片段)'}\n\n只输出 JSON：{"sections":{"explanation":"…","practice":"…","summary":"…"}}`,
        temperature: 0.3, maxTokens: 5000,
      }, () => undefined);
      const parsed = parseJsonObject(pageResult.text) as { sections?: Record<string, unknown> } | null;
      const explanation = typeof parsed?.sections?.explanation === 'string' ? parsed.sections.explanation.slice(0, 12_000)
        : (() => {
          const nested = parsed && typeof parsed === 'object'
            ? Object.values(parsed).find(value => value && typeof value === 'object' && typeof (value as { sections?: unknown }).sections === 'object') as { sections?: Record<string, unknown> } | undefined
            : undefined;
          const text = nested?.sections?.explanation;
          return typeof text === 'string' ? text.slice(0, 12_000) : String(pageResult.text).slice(0, 12_000);
        })();
      if (!explanation.trim()) throw new TextbookPipelineError('page invalid', '课程页面生成失败，请稍后重试。');
      const stored = await storeArtifact(db, blobStore, {
        workspaceId, kind: PROGRESSIVE_PAGE_KIND, schemaVersion: TEXTBOOK_ARTIFACT_SCHEMA_VERSION,
        noteId: projectNoteId, sourceVersion: pageHash,
        payload: {
          schemaVersion: TEXTBOOK_ARTIFACT_SCHEMA_VERSION, projectNoteId, pageIndex: index, pageId: chapter.id,
          title: chapter.title, content: explanation, sourceVersion: pageHash, courseHash,
          ...(typeof parsed?.sections?.practice === 'string' ? { practice: parsed.sections.practice.slice(0, 6000) } : {}),
          ...(typeof parsed?.sections?.summary === 'string' ? { summary: parsed.sections.summary.slice(0, 3000) } : {}),
        },
      });
      pages.push({ id: chapter.id, title: chapter.title, artifactId: stored.artifactId });
    }
    await progress(90);
    // Version the published course by its page set so a resumed/regenerated course with newly created
    // page artifacts is stored as a new immutable version (the latest course is the current course).
    const courseSourceVersion = createHashHex(`${courseHash}:${pages.map(page => `${page.id}:${page.artifactId}`).join('|')}`);
    const courseArtifact = await storeArtifact(db, blobStore, {
      workspaceId, kind: PROGRESSIVE_COURSE_KIND, schemaVersion: TEXTBOOK_ARTIFACT_SCHEMA_VERSION,
      noteId: projectNoteId, sourceVersion: courseSourceVersion,
      payload: {
        schemaVersion: TEXTBOOK_ARTIFACT_SCHEMA_VERSION, projectNoteId, title: plan.title, objectives: plan.objectives,
        status: 'published', courseHash, pages,
      },
    });
    await jobs.updateProgress(jobId, { progress: 100, resultRef: `artifact:${courseArtifact.artifactId}` }).catch(() => undefined);
    deps.log?.({ event: 'progressive_job_completed', jobId, noteId: projectNoteId, pages: pages.length });
  } catch (error) {
    await handlePipelineFailure(deps, 'progressive.generate', jobId, job, error, state, {
      retryLimit: 1, defaultSafe: '课程生成失败，请稍后重试。', logPrefix: 'progressive',
    });
  } finally {
    state.clearTimers();
  }
}

export type { CallContext };
