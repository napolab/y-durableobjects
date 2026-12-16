import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { applyUpdate, Doc } from "yjs";

import { UpdateStorage } from "../yjs/storage";

import { sleep } from "./clock";

import type { YDurableObjects } from "../yjs";
import type { InternalYDurableObject } from "../yjs/internal";
import type { Env } from "hono";

type Namespace = "Y_DURABLE_OBJECTS" | "IMMEDIATE" | "CUSTOM" | "TRACED";

/** One Durable Object and what tests do to it behind its back. */
export class TestRoom {
  readonly id: DurableObjectId;

  constructor(private readonly namespace: Namespace = "Y_DURABLE_OBJECTS") {
    this.id = env[namespace].newUniqueId();
  }

  /** A stub breaks when its Durable Object crashes, so each use gets a new one. */
  get stub() {
    return env[this.namespace].get(this.id) as DurableObjectStub<
      YDurableObjects<Env>
    >;
  }

  run<T>(
    callback: (
      instance: InternalYDurableObject,
      state: DurableObjectState,
    ) => T | Promise<T>,
  ): Promise<T> {
    return runInDurableObject(this.stub, (instance, state) =>
      callback(instance as unknown as InternalYDurableObject, state),
    );
  }

  /**
   * Evicts the instance and keeps the connections, as the platform does when a
   * Durable Object is idle. This waits for timers to end, so it takes long, or
   * forever, if the Durable Object could not hibernate.
   */
  async hibernate(): Promise<number> {
    const start = performance.now();
    await evictDurableObject(this.stub, { webSockets: "hibernate" });

    return performance.now() - start;
  }

  /** Drops the instance with everything that is only in memory. */
  async crash(): Promise<void> {
    await this.run((_, state) => {
      state.abort("crash");
    }).catch(() => undefined);
    await sleep(20);
  }

  /** What a new instance would load. */
  async stored(): Promise<Doc> {
    return this.run((_, { storage }) => {
      const doc = new Doc();
      for (const update of new UpdateStorage(storage).load()) {
        applyUpdate(doc, update);
      }

      return doc;
    });
  }

  async storedText(): Promise<string> {
    return (await this.stored()).getText("root").toJSON();
  }

  /** Makes every write fail, in SQLite itself. */
  async breakStorage(): Promise<void> {
    await this.run((_, { storage }) => {
      storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS updates (id INTEGER PRIMARY KEY, data BLOB NOT NULL)",
      );
      storage.sql.exec(
        `CREATE TRIGGER broken BEFORE INSERT ON updates
         BEGIN SELECT RAISE(ABORT, 'the disk is full'); END`,
      );
    });
  }

  async repairStorage(): Promise<void> {
    await this.run((_, { storage }) => {
      storage.sql.exec("DROP TRIGGER broken");
    });
  }
}
