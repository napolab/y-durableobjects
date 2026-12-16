import { vi } from "vitest";

const realSetTimeout = globalThis.setTimeout.bind(globalThis);

/** Waits in real time, also while a FakeClock is installed. */
export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    realSetTimeout(resolve, ms);
  });

/**
 * Time that only moves when a test says so. Unlike the fake timers of vitest,
 * moving the time does not fire what is due: the specification treats the two as
 * separate events. Timers without a delay stay real.
 */
export class FakeClock {
  now = 1_000_000;
  private timers = new Map<object, { callback: () => void; due: number }>();

  install(): void {
    const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
    vi.spyOn(Date, "now").mockImplementation(() => this.now);
    vi.stubGlobal("setTimeout", (callback: () => void, delay = 0) => {
      if (delay <= 0) return realSetTimeout(callback, 0);
      const handle = {};
      this.timers.set(handle, { callback, due: this.now + delay });

      return handle;
    });
    vi.stubGlobal("clearTimeout", (handle: object) => {
      if (!this.timers.delete(handle)) realClearTimeout(handle as never);
    });
  }

  uninstall(): void {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    this.forget();
  }

  /** When each timer is due. */
  get due(): number[] {
    return Array.from(this.timers.values(), ({ due }) => due);
  }

  /** Runs what is due. Call it inside the Durable Object that set the timer. */
  fire(): void {
    for (const [handle, { callback, due }] of Array.from(this.timers)) {
      if (due > this.now) continue;
      this.timers.delete(handle);
      callback();
    }
  }

  /** Drops the timers of an instance that no longer exists. */
  forget(): void {
    this.timers.clear();
  }
}
