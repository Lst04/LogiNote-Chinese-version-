import type { NoteItem } from '../types';
import {
  MAX_NOTE_BACKUP_BYTES as CORE_MAX_NOTE_BACKUP_BYTES,
  noteBackupPreview as coreNoteBackupPreview,
  parseNoteJsonBackup as coreParseNoteJsonBackup,
  prepareNoteBackupRestore as corePrepareNoteBackupRestore,
  type NoteBackupRestoreMode as CoreNoteBackupRestoreMode,
  type NoteBackupRestoreRequest as CoreNoteBackupRestoreRequest,
  type NoteBackupRestoreResult as CoreNoteBackupRestoreResult,
} from '../../packages/core/src/noteJsonBackup';

/** Desktop bindings for the pure backup logic in packages/core (same exports as before). */
export const MAX_NOTE_BACKUP_BYTES = CORE_MAX_NOTE_BACKUP_BYTES;
export type NoteBackupRestoreMode = CoreNoteBackupRestoreMode;
export type NoteBackupRestoreResult = CoreNoteBackupRestoreResult;
export type NoteBackupRestoreRequest = CoreNoteBackupRestoreRequest<NoteItem>;
export function parseNoteJsonBackup(text: string): NoteItem[] { return coreParseNoteJsonBackup<NoteItem>(text); }
export function noteBackupPreview(current: NoteItem[], incoming: NoteItem[]) { return coreNoteBackupPreview(current, incoming); }
export function prepareNoteBackupRestore(current: NoteItem[], request: NoteBackupRestoreRequest): NoteBackupRestoreResult & { notes: NoteItem[] } {
  return corePrepareNoteBackupRestore(current, request);
}
