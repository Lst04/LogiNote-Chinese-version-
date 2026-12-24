import { z } from 'zod';
import { MAX_NOTE_BACKUP_BYTES } from './noteJsonBackup.js';

/** Base Zod schemas shared by the Web API and the Web client (api-contracts.md §1). */
export const apiErrorBodySchema = z.object({
  code: z.string().min(1),
  message: z.string(),
  retryable: z.boolean(),
  retryAfterSeconds: z.number().int().positive().optional(),
  details: z.record(z.unknown()).optional(),
});

export const apiSuccessEnvelopeSchema = <T extends z.ZodTypeAny>(value: T) => z.object({
  ok: z.literal(true),
  value,
  requestId: z.string().min(1),
});

export const apiFailureEnvelopeSchema = z.object({
  ok: z.literal(false),
  error: apiErrorBodySchema,
  requestId: z.string().min(1),
});

export const healthAliveSchema = z.object({ status: z.literal('alive') });

export const healthReadySchema = z.object({
  status: z.literal('ready'),
  migrationVersion: z.string().min(1),
  storage: z.literal('writable'),
});

export const noteBackupRestoreModeSchema = z.enum(['missing', 'replace']);

/** Bounded structural schema for notes import requests (full note validation uses parseNoteJsonBackup). */
export const noteBackupRestoreRequestSchema = z.object({
  notes: z.array(z.object({
    id: z.string().min(1).max(240),
    title: z.string(),
    content: z.string(),
    noteType: z.enum(['project', 'knowledge']),
    createdAt: z.string(),
    updatedAt: z.string(),
  }).passthrough()).min(1).max(10_000),
  mode: noteBackupRestoreModeSchema,
  expected: z.array(z.unknown()).optional(),
}).strict();

export const SESSION_COOKIE_NAME_SECURE = '__Host-loginote_session';
export const SESSION_COOKIE_NAME_PLAIN = 'loginote_session';

export const MAX_NOTE_BACKUP_BYTES_EXPORTED = MAX_NOTE_BACKUP_BYTES;
