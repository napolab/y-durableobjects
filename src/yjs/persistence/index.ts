export { onUnsavedUpdate } from "./changes";

export type UpdateWriterOptions = {
  /** The longest time in milliseconds that an update waits to be written. */
  flushInterval: number;
  /** More pending bytes than this are written at once. */
  pendingBytes?: number;
  save: (updates: readonly Uint8Array[]) => void;
  /** Called when `save` throws. The writer does nothing from then on. */
  onError: (error: unknown) => void;
};

/**
 * Decides when updates are written.
 *
 * An update that arrives after a quiet time is written at once. The ones that
 * follow within `flushInterval` are collected and written together. The timer
 * for that keeps the Durable Object from hibernating, which costs about as much
 * as 1.5 row writes per second, so there is one only while updates are pending.
 */
export class UpdateWriter {
  private readonly options: Required<UpdateWriterOptions>;
  private pending: Uint8Array[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastFlush: number | null = null;
  private isSettling = false;
  private isStopped = false;

  constructor(options: UpdateWriterOptions) {
    // Compaction takes over at the same size, so waiting longer saves nothing.
    this.options = { pendingBytes: 256 * 1024, ...options };
    const { flushInterval } = this.options;
    if (!Number.isFinite(flushInterval) || flushInterval < 0) {
      throw new RangeError(
        `flushInterval must be a number of milliseconds, 0 or more. Received ${flushInterval}`,
      );
    }
  }

  add(update: Uint8Array): void {
    if (this.isStopped) return;

    this.pending.push(update);
    // One event can produce several updates. Deciding once, after all of them,
    // keeps that to one row.
    if (this.isSettling) return;
    this.isSettling = true;
    queueMicrotask(() => {
      this.isSettling = false;
      this.settle();
    });
  }

  /** Writes the pending updates now, if there are any. */
  flush(): void {
    this.clearTimer();
    if (this.pending.length === 0) return;

    try {
      this.options.save(this.pending);
    } catch (error) {
      this.stop();
      this.options.onError(error);

      return;
    }
    this.pending = [];
    this.lastFlush = Date.now();
  }

  stop(): void {
    this.isStopped = true;
    this.pending = [];
    this.clearTimer();
  }

  private settle(): void {
    // Already written by a flush within the same event.
    if (this.pending.length === 0) return;

    const size = this.pending.reduce(
      (sum, { byteLength }) => sum + byteLength,
      0,
    );
    if (size > this.options.pendingBytes) {
      this.flush();

      return;
    }
    if (this.timer !== null) return;

    const wait =
      this.lastFlush === null
        ? 0
        : this.lastFlush + this.options.flushInterval - Date.now();
    if (wait <= 0) {
      this.flush();

      return;
    }
    this.timer = setTimeout(() => {
      this.flush();
    }, wait);
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }
}
