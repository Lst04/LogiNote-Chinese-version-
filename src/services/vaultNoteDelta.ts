import type { NoteItem } from '../types';
import type { VaultNotesDelta as CoreVaultNotesDelta } from '../../packages/core/src/vaultDelta';

/** Desktop binding for the shared delta contract in packages/core (adds the optional Web baseVersions map). */
export interface VaultNotesDelta extends CoreVaultNotesDelta<NoteItem> {
  baseVersions?: Record<string, number | null>;
}
