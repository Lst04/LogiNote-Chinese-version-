import { randomUUID } from 'node:crypto';

export interface ActiveStream {
  streamId: string;
  userId: string;
  workspaceId: string;
  workflowId: string;
  requestId: string;
  idempotencyKey: string;
  controller: AbortController;
  cancelled: boolean;
  startedAt: number;
  /** Resolves once the stream has finished writing (success, error, cancel, or disconnect). */
  finished: Promise<void>;
  markFinished: () => void;
}

/**
 * Synchronous per-user concurrency slot. Acquired with `StreamRegistry.acquireSlot`
 * BEFORE any await in the request path (preventing check-then-create TOCTOU races),
 * then either adopted by `create(..., slot)` (released automatically when the
 * stream finishes) or released explicitly on failure paths.
 */
export interface StreamSlot {
  readonly userId: string;
  readonly released: boolean;
  release(): void;
}

/**
 * In-memory registry of active AI streams (single API instance for v1). Tracks
 * per-user concurrency counts and allows the owner-only cancel endpoint to
 * abort an upstream call. Entries are removed on completion/cancel/disconnect.
 */
export class StreamRegistry {
  private readonly streams = new Map<string, ActiveStream>();
  private readonly activeByUser = new Map<string, number>();

  /**
   * Atomically (synchronously, no await) reserves one concurrency slot for
   * `userId` when fewer than `maxConcurrent` slots are in use. Returns null when
   * the limit is reached. The caller must release the slot or adopt it via `create`.
   */
  acquireSlot(userId: string, maxConcurrent: number): StreamSlot | null {
    const current = this.activeByUser.get(userId) ?? 0;
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent <= 0 || current >= maxConcurrent) return null;
    this.activeByUser.set(userId, current + 1);
    let released = false;
    const slot: StreamSlot = {
      userId,
      get released() { return released; },
      release: () => {
        if (released) return;
        released = true;
        const count = (this.activeByUser.get(userId) ?? 1) - 1;
        if (count <= 0) this.activeByUser.delete(userId); else this.activeByUser.set(userId, count);
      },
    };
    return slot;
  }

  /**
   * Registers a stream. When a pre-acquired `slot` is provided it is adopted and
   * released on finish; otherwise a slot is taken now (legacy direct callers).
   */
  create(input: { userId: string; workspaceId: string; workflowId: string; requestId: string; idempotencyKey: string }, slot?: StreamSlot): ActiveStream {
    if (slot && (slot.userId !== input.userId || slot.released)) {
      throw new Error('Invalid stream slot');
    }
    if (!slot) {
      const current = this.activeByUser.get(input.userId) ?? 0;
      this.activeByUser.set(input.userId, current + 1);
    }
    const controller = new AbortController();
    let resolveFinished!: () => void;
    const finished = new Promise<void>(resolve => { resolveFinished = resolve; });
    const stream: ActiveStream = {
      streamId: randomUUID(), ...input, controller, cancelled: false, startedAt: Date.now(), finished,
      markFinished: () => {
        if (!this.streams.has(stream.streamId)) return;
        this.streams.delete(stream.streamId);
        if (slot) slot.release();
        else {
          const count = (this.activeByUser.get(input.userId) ?? 1) - 1;
          if (count <= 0) this.activeByUser.delete(input.userId); else this.activeByUser.set(input.userId, count);
        }
        resolveFinished();
      },
    };
    this.streams.set(stream.streamId, stream);
    return stream;
  }

  activeCount(userId: string): number { return this.activeByUser.get(userId) ?? 0; }

  /** Cancels a stream only when it belongs to the caller. Returns false for unknown/other users (non-enumerating). */
  cancel(streamId: string, userId: string): boolean {
    const stream = this.streams.get(streamId);
    if (!stream || stream.userId !== userId) return false;
    stream.cancelled = true;
    stream.controller.abort(new Error('cancelled'));
    return true;
  }

  get(streamId: string): ActiveStream | undefined { return this.streams.get(streamId); }

  /** Test helper: total active streams. */
  size(): number { return this.streams.size; }
}
