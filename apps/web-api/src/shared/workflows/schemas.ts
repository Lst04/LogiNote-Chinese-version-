import { z } from 'zod';

/** Phase 4 migrated workflows. Any other workflowId is rejected (404) server-side and hidden in Web UI. */
export const MIGRATED_WORKFLOW_IDS = ['plan-generation', 'study-task-generation', 'quick-check-generate', 'quick-check-evaluate', 'review-tutor', 'review-scoring'] as const;
export type MigratedWorkflowId = (typeof MIGRATED_WORKFLOW_IDS)[number];

export function isMigratedWorkflowId(value: string): value is MigratedWorkflowId {
  return (MIGRATED_WORKFLOW_IDS as readonly string[]).includes(value);
}

export interface WorkflowCallResponse {
  content: string;
  parsedJson?: unknown;
  toolCalls?: unknown[];
  usage?: { promptTokens: number; completionTokens: number };
  diagnostics?: { finishReason?: string; reasoningTokens?: number; hadReasoningContent?: boolean; responseModel?: string };
}

export interface WorkflowDiagnostics {
  finishReason?: string;
  reasoningTokens?: number;
  hadReasoningContent?: boolean;
  responseModel?: string;
}

const shortText = (max: number) => z.string().max(max);
const optionalText = (max: number) => z.string().max(max).optional();

/** Domain input for plan-generation (mirrors the fields PlanBuilder sends; no provider/systemPrompt/model). */
export const planGenerationInputSchema = z.object({
  /** Main goal (aiSubject / root title). */
  subject: shortText(2000).optional(),
  /** Shown as 期望效果 / goalEvidence. */
  expectation: shortText(4000).optional(),
  rootTitle: shortText(500).optional(),
  startingLevel: z.enum(['new', 'basic', 'intermediate', 'advanced']).optional(),
  pace: z.enum(['relaxed', 'balanced', 'intensive']).optional(),
  startDate: z.string().max(32).optional(),
  targetDate: optionalText(32),
  deadlineMode: z.enum(['hard', 'flexible']).optional(),
  weeklyBudgetMinutes: z.number().int().min(0).max(10080).optional(),
  activeWeekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  dailyStudyMinutes: z.number().int().min(5).max(1440).optional(),
  dailyHours: optionalText(32),
  preferredSessionMinutes: z.number().int().min(5).max(1440).optional(),
  preferredTimeOfDay: optionalText(32),
  reviewCadence: optionalText(32),
  autoAdjustPolicy: optionalText(32),
  constraintNotes: optionalText(4000),
  /** Prior conversation turns (user/assistant messages); server-side length-capped. */
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(8000) }).strict()).max(40).optional(),
  /** Reply to a follow-up question asked by a previous plan-generation response. */
  reply: optionalText(4000),
  /** Optional existing draft context JSON string (import-only regeneration). */
  existingDraft: optionalText(60000),
  /** Optional capacity preview JSON string (weekly existing load per plan). */
  personalCapacity: optionalText(20000),
  /** Extra context notes (e.g. required plan fields). */
  extraContext: optionalText(2000),
}).strict();

export type PlanGenerationInput = z.infer<typeof planGenerationInputSchema>;

/** Domain input for study-task-generation. Server reads saved note content by noteId (authoritative). */
export const studyTaskGenerationInputSchema = z.object({
  noteId: z.string().min(1).max(300),
  /** Optional hints only; the server uses saved workspace note title/content when present. */
  title: optionalText(500),
  content: optionalText(8000),
  ancestorTitles: z.array(z.string().max(300)).max(30).optional(),
}).strict();

export type StudyTaskGenerationInput = z.infer<typeof studyTaskGenerationInputSchema>;

export const planGenerationSseRequestSchema = z.object({}).strict();
