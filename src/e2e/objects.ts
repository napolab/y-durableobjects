import { DurableObject } from "cloudflare:workers";
import { applyUpdate } from "yjs";

import { YDurableObjects } from "../yjs";

import type { InternalYDurableObject } from "../yjs/internal";
import type { Env } from "hono";

/** Saves every update at once. */
export class ImmediateYDurableObjects extends YDurableObjects<Env> {
  constructor(state: DurableObjectState, env: object) {
    super(state, env, { flushInterval: 0 });
  }
}

/** Changes the document the way a subclass of a user would. */
export class CustomYDurableObjects extends YDurableObjects<Env> {
  write(...texts: string[]): void {
    for (const text of texts) {
      this.doc.getText("root").insert(0, text);
    }
  }

  apply(update: Uint8Array): void {
    applyUpdate(this.doc, update);
  }

  async handle(message: Uint8Array): Promise<void> {
    this.doc.update(message);
    await this.cleanup();
  }
}

/** Gives tests a real SQLite database without the library around it. */
export class BareDurableObject extends DurableObject {}

/** Declared with `storage: "legacy-kv"` in cloudflare.config.ts. */
export class KeyValueYDurableObjects extends YDurableObjects<Env> {}

/**
 * Counts in updates, like the specification: four updates of UPDATE_SIZE exceed
 * a limit of three, and one snapshot row holds two.
 */
export const TRACE = { tick: 500, interval: 2, updateSize: 1000 };
export class TracedYDurableObjects extends YDurableObjects<Env> {
  constructor(state: DurableObjectState, env: object) {
    super(state, env, { flushInterval: TRACE.tick * TRACE.interval });

    const { storage, writer } = this as unknown as InternalYDurableObject;
    Object.assign(storage.limits, {
      tailBytes: TRACE.updateSize * 3.5,
      rowBytes: TRACE.updateSize * 2.2,
    });
    Object.assign(writer.options, { pendingBytes: TRACE.updateSize * 3.5 });
  }
}
