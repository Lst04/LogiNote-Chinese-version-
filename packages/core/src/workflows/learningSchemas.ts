import { z } from 'zod';

/** Phase 8 migrated learning workflows: typed server-side inputs only (no prompts/provider/model/keys). */

const sourceSchema = z.object({
  sourceId: z.string().min(1).max(300),
  title: z.string().max(500),
  text: z.string().min(1).max(8000),
  criterionIds: z.array(z.string().max(120)).max(8).optional(),
  tier: z.number().int().min(1).max(3).optional(),
  sourceRole: z.string().max(120).optional(),
}).strict();

const targetSchema = z.object({
  id: z.string().min(1).max(120),
  label: z.string().max(200).optional(),
  layer: z.string().max(60).optional(),
  state: z.string().max(60).optional(),
  question: z.string().max(1000).optional(),
}).strict();

export const quickCheckGenerateInputSchema = z.object({
  noteId: z.string().min(1).max(300),
  noteTitle: z.string().min(1).max(500),
  noteContent: z.string().min(1).max(20000),
  targets: z.array(targetSchema).min(1).max(3),
  sources: z.array(sourceSchema).min(1).max(16),
  requestedCriterionIds: z.array(z.string().max(120)).max(3).optional(),
  previousQuestions: z.array(z.string().max(800)).max(6).optional(),
  requestedSlots: z.array(z.enum(['Q1', 'Q2', 'Q3'])).min(1).max(3).optional(),
}).strict();

export const quickCheckEvaluateInputSchema = z.object({
  sessionId: z.string().min(1).max(300),
  noteId: z.string().min(1).max(300),
  noteTitle: z.string().min(1).max(500),
  questions: z.array(z.object({
    id: z.string().min(1).max(20),
    type: z.string().min(1).max(40),
    prompt: z.string().max(4000),
    criterionIds: z.array(z.string().max(120)).min(1).max(8),
    referenceIds: z.array(z.string().max(300)).min(1).max(8),
    options: z.array(z.object({ id: z.string().max(8), text: z.string().max(1000) }).strict()).max(4).optional(),
    answer: z.object({
      skipped: z.boolean().optional(),
      text: z.string().max(4000).optional(),
      optionId: z.string().max(8).optional(),
      assisted: z.boolean().optional(),
    }).strict(),
  }).strict()).min(1).max(3),
  sources: z.array(sourceSchema).min(1).max(16),
  criteria: z.array(z.object({ id: z.string().min(1).max(120), layer: z.string().max(60).optional(), question: z.string().max(1000).optional() }).strict()).min(1).max(24),
  assistance: z.enum(['assisted', 'independent']).optional(),
}).strict();

export const reviewTutorInputSchema = z.object({
  noteId: z.string().max(300).optional(),
  noteTitle: z.string().max(500).optional(),
  knowledgeContext: z.string().max(20000).optional(),
  history: z.array(z.object({
    role: z.enum(['user', 'tutor']),
    content: z.string().max(8000),
  }).strict()).min(1).max(60),
  projectKnowledgeNames: z.array(z.string().max(200)).max(12).optional(),
  anchors: z.array(z.string().max(200)).max(12).optional(),
  weakNames: z.array(z.string().max(200)).max(12).optional(),
  hintLevel: z.number().int().min(0).max(4).optional(),
  requireCheckMarker: z.boolean().optional(),
  allowedCriterionIds: z.array(z.string().max(120)).max(12).optional(),
}).strict();

export const reviewScoringInputSchema = z.object({
  noteId: z.string().max(300).optional(),
  noteTitle: z.string().max(500).optional(),
  knowledgeContext: z.string().max(20000).optional(),
  history: z.array(z.object({
    role: z.enum(['user', 'tutor']),
    content: z.string().max(8000),
  }).strict()).min(1).max(60),
  evidence: z.array(z.object({
    hintLevel: z.number().int().min(0).max(4),
    targetKnowledgeNames: z.array(z.string().max(200)).max(12).optional(),
    answer: z.string().max(8000),
  }).strict()).max(60).optional(),
}).strict();

export const reviewScoringOutputSchema = z.object({
  accuracyScore: z.number().min(0).max(100),
  completenessScore: z.number().min(0).max(100),
  logicScore: z.number().min(0).max(100),
  relevanceScore: z.number().min(0).max(100),
  overallRating: z.enum(['again', 'hard', 'good', 'easy']),
  feedback: z.string().max(2000),
  suggestion: z.string().max(2000).optional(),
}).passthrough();
