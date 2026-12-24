import { z } from 'zod';

/** Phase 7 textbook/progressive artifact kinds and schema versions (mirrors desktop schemas). */
export const TEXTBOOK_ARTIFACT_KIND = 'textbook';
export const TEXTBOOK_CHAPTER_KIND = 'textbook_chapter';
export const PROGRESSIVE_COURSE_KIND = 'progressive_course';
export const PROGRESSIVE_PAGE_KIND = 'progressive_page';
/** Internal blueprint planning checkpoint artifact (not exposed to clients). */
export const TEXTBOOK_PLAN_KIND = 'textbook_plan';
/** Internal planning checkpoint artifact (not exposed to clients). */
export const PROGRESSIVE_PLAN_KIND = 'progressive_plan';
export const TEXTBOOK_ARTIFACT_SCHEMA_VERSION = 1;

/** Typed server inputs for the migrated textbook workflows (no prompts/provider/model/keys). */
export const textbookBlueprintInputSchema = z.object({
  projectTitle: z.string().min(1).max(500),
  rootTitle: z.string().max(500).optional(),
  goal: z.string().max(4000).optional(),
  objectives: z.array(z.string().max(500)).max(12).optional(),
  sources: z.array(z.object({
    sourceId: z.string().min(1).max(300),
    title: z.string().max(500),
    text: z.string().min(1).max(6000),
    locator: z.string().max(1000).optional(),
  }).strict()).max(16),
  constraints: z.array(z.string().max(1000)).max(12).optional(),
  chapterCount: z.number().int().min(1).max(8).optional(),
}).strict();

export const textbookChapterInputSchema = z.object({
  projectTitle: z.string().min(1).max(500),
  blueprint: z.object({
    title: z.string().min(1).max(500),
    objectives: z.array(z.object({ id: z.string().max(120), text: z.string().max(2000) }).strict()).max(20),
    chapters: z.array(z.object({
      id: z.string().min(1).max(120),
      title: z.string().min(1).max(500),
      objectiveIds: z.array(z.string().max(120)).max(20).optional(),
      sourceIds: z.array(z.string().max(300)).max(32).optional(),
      bridge: z.string().max(1000).optional(),
    }).strict()).min(1).max(8),
  }).strict(),
  chapterId: z.string().min(1).max(120),
  chapterIndex: z.number().int().min(0).max(7),
  sources: z.array(z.object({
    sourceId: z.string().min(1).max(300),
    title: z.string().max(500),
    text: z.string().min(1).max(6000),
    locator: z.string().max(1000).optional(),
  }).strict()).max(16),
  previousSummary: z.string().max(2000).optional(),
}).strict();

export const textbookQualityInputSchema = z.object({
  projectTitle: z.string().min(1).max(500),
  blueprint: z.object({
    title: z.string().min(1).max(500),
    objectives: z.array(z.object({ id: z.string().max(120), text: z.string().max(2000) }).strict()).max(20),
  }).strict(),
  chapters: z.array(z.object({ id: z.string().min(1).max(120), title: z.string().min(1).max(500), body: z.string().min(1).max(12000) }).strict()).min(1).max(8),
}).strict();

export const progressivePlanInputSchema = z.object({
  projectTitle: z.string().min(1).max(500),
  rootTitle: z.string().max(500).optional(),
  goal: z.string().max(4000).optional(),
  sources: z.array(z.object({
    sourceId: z.string().min(1).max(300),
    title: z.string().max(500),
    text: z.string().min(1).max(6000),
    locator: z.string().max(1000).optional(),
  }).strict()).max(8).optional(),
  pageCount: z.number().int().min(1).max(4).optional(),
}).strict();

export const progressivePageInputSchema = z.object({
  projectTitle: z.string().min(1).max(500),
  courseTitle: z.string().min(1).max(500),
  chapters: z.array(z.object({
    id: z.string().min(1).max(120),
    title: z.string().min(1).max(500),
    sourceIds: z.array(z.string().max(300)).max(32),
  }).strict()).min(1).max(8),
  page: z.object({
    id: z.string().min(1).max(120),
    title: z.string().min(1).max(500),
    sourceIds: z.array(z.string().max(300)).max(32),
  }).strict(),
  pageIndex: z.number().int().min(0).max(7),
  sources: z.array(z.object({
    sourceId: z.string().min(1).max(300),
    title: z.string().max(500),
    text: z.string().min(1).max(6000),
    locator: z.string().max(1000).optional(),
  }).strict()).max(8),
}).strict();
