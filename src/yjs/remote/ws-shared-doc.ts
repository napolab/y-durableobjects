import { createDecoder, readVarUint, readVarUint8Array } from "lib0/decoding";
import { toUint8Array, writeVarUint8Array } from "lib0/encoding";
import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
  modifyAwarenessUpdate,
  removeAwarenessStates,
} from "y-protocols/awareness";
import {
  messageYjsSyncStep1,
  messageYjsSyncStep2,
  messageYjsUpdate,
  writeSyncStep2,
  writeUpdate,
} from "y-protocols/sync";
import { applyUpdate, Doc } from "yjs";

import { createTypedEncoder, messageType } from "../message-type";

import type { AwarenessChanges, RemoteDoc } from ".";
import type { Decoder } from "lib0/decoding";
import type { Transaction } from "yjs";

/** Marks transactions that began while updates were waiting for others. */
const WAS_WAITING = Symbol("was waiting");

type Listener<T> = (message: T) => void;
type Unsubscribe = () => void;
interface Notification<T> extends RemoteDoc {
  notify(cb: Listener<T>, origin?: unknown): Unsubscribe;
}

export class WSSharedDoc extends Doc implements Notification<Uint8Array> {
  /** Listeners and the connection that each of them belongs to. */
  private listeners = new Map<Listener<Uint8Array>, unknown>();
  readonly awareness = new Awareness(this);

  constructor(gc = true) {
    super({ gc });
    // Awareness starts an interval that renews the local state and drops stale
    // ones. A Durable Object with an interval never hibernates, so it would be
    // billed around the clock. The server has no state of its own, and the
    // states of the clients go away with their connections.
    clearInterval(this.awareness._checkInterval as number);
    this.awareness.setLocalState(null);

    // カーソルなどの付加情報の更新通知
    this.awareness.on(
      "update",
      ({ added, updated, removed }: AwarenessChanges) => {
        this.sendAwareness([...added, ...updated, ...removed]);
      },
    );
    // yDoc の更新通知
    this.on("beforeTransaction", ({ meta }: Transaction) => {
      const { pendingStructs, pendingDs } = this.store;
      meta.set(WAS_WAITING, pendingStructs !== null || pendingDs !== null);
    });
    this.on(
      "update",
      (update: Uint8Array, origin: unknown, _: Doc, { meta }: Transaction) => {
        const encoder = createTypedEncoder("sync");
        writeUpdate(encoder, update);

        // Updates that waited for their dependencies go out with the one that
        // completes them. They can be from other connections and news to its
        // sender, so nobody is left out then.
        const exclude = meta.get(WAS_WAITING) === true ? null : origin;
        this.broadcast(toUint8Array(encoder), exclude);
      },
    );
  }

  /**
   * Handles a message of the y-websocket protocol. `origin` is the connection
   * it came from: replies go to its listener only, and what the message changes
   * in the document goes to all the others.
   *
   * Throws if the message is malformed.
   */
  update(message: Uint8Array, origin: unknown = null): void {
    const decoder = createDecoder(message);
    const type = readVarUint(decoder);

    switch (type) {
      case messageType.sync: {
        this.handleSync(decoder, origin);
        break;
      }
      case messageType.awareness: {
        // Re-encoding reads the message to its end, so a malformed one is
        // refused before any of its states is applied.
        const update = modifyAwarenessUpdate(
          readVarUint8Array(decoder),
          (state: unknown) => state,
        );
        applyAwarenessUpdate(this.awareness, update, origin);
        break;
      }
    }
  }

  /**
   * Calls `listener` with every message to send. Pass the connection as
   * `origin` to leave out the updates that it sent itself.
   */
  notify(listener: Listener<Uint8Array>, origin: unknown = null): Unsubscribe {
    this.listeners.set(listener, origin);

    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Removes the awareness states of a connection that has ended. */
  removeAwareness(clients: readonly number[]): void {
    const { states } = this.awareness;
    // Only the clock is known if the state did not fit in the attachment. The
    // other clients still show the state.
    const forgotten = clients.filter((client) => !states.has(client));

    removeAwarenessStates(this.awareness, [...clients], null);
    if (forgotten.length > 0) {
      this.sendAwareness(forgotten);
    }
  }

  /**
   * y-protocols offers readSyncMessage() for this, but that catches and logs
   * the error of a malformed update.
   */
  private handleSync(decoder: Decoder, origin: unknown): void {
    const type = readVarUint(decoder);
    const payload = readVarUint8Array(decoder);

    switch (type) {
      case messageYjsSyncStep1: {
        const encoder = createTypedEncoder("sync");
        writeSyncStep2(encoder, this, payload);
        this.reply(toUint8Array(encoder), origin);
        break;
      }
      case messageYjsSyncStep2:
      case messageYjsUpdate: {
        applyUpdate(this, payload, origin);
        break;
      }
      default: {
        throw new Error(`Unknown sync message type: ${type}`);
      }
    }
  }

  /**
   * Awareness goes back to its sender, too. A y-websocket client that hears
   * nothing for 30 seconds, not even its own awareness, closes the connection.
   * Outgoing messages are free, and the client does not answer this one.
   */
  private sendAwareness(clients: number[]): void {
    const encoder = createTypedEncoder("awareness");
    writeVarUint8Array(encoder, encodeAwarenessUpdate(this.awareness, clients));

    this.broadcast(toUint8Array(encoder), null);
  }

  private reply(message: Uint8Array, origin: unknown): void {
    for (const [listener, target] of this.listeners) {
      if (target === origin) listener(message);
    }
  }

  private broadcast(message: Uint8Array, origin: unknown): void {
    for (const [listener, target] of this.listeners) {
      if (origin === null || target !== origin) listener(message);
    }
  }
}
