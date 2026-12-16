import { createDecoder, readVarString, readVarUint } from "lib0/decoding";
import {
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
} from "y-protocols/awareness";

import type { AwarenessChanges } from "../remote";
import type { Awareness } from "y-protocols/awareness";

export type WebSocketAttachment = {
  roomId: string;
  connectedAt: Date;
  /** The awareness states that the connection owns, as an awareness update. */
  awareness?: Uint8Array;
};

/**
 * Knows which connection each awareness state (a cursor, usually) belongs to.
 *
 * Hibernation discards the memory of the Durable Object but keeps the
 * connections and their attachments. The states are therefore kept in the
 * attachment of their owner, together with their clocks: other clients ignore
 * the removal of a state if its clock is older than the one they know.
 */
export class AwarenessOwners {
  private readonly owners = new Map<number, WebSocket>();

  constructor(private readonly awareness: Awareness) {}

  /** Brings back the states of `ws` after hibernation. */
  restore(ws: WebSocket): void {
    const update = readAttachment(ws)?.awareness;
    if (update === undefined) return;

    for (const { client } of entriesOf(update)) {
      this.owners.set(client, ws);
    }
    applyAwarenessUpdate(this.awareness, update, ws);
  }

  /** Records what a message from `ws` has changed. */
  track(ws: WebSocket, { added, updated, removed }: AwarenessChanges): void {
    const changed = new Set<WebSocket>();

    for (const client of [...added, ...updated]) {
      // y-websocket sends back the states of others. They stay with their owner.
      const owner = this.owners.get(client) ?? ws;
      this.owners.set(client, owner);
      changed.add(owner);
    }
    for (const client of removed) {
      const owner = this.owners.get(client);
      if (owner === undefined) continue;
      // Another client that believes the owner is gone may be wrong.
      if (owner === ws) this.owners.delete(client);
      changed.add(owner);
    }

    for (const owner of changed) {
      this.save(owner);
    }
  }

  /**
   * Forgets `ws` and returns the clients whose states it owned.
   *
   * If the end of `ws` is what woke the Durable Object up, the runtime does not
   * list it among the connections to restore. Its attachment is still there.
   */
  release(ws: WebSocket): number[] {
    const { meta } = this.awareness;
    const owned = entriesOf(readAttachment(ws)?.awareness).filter(
      ({ client }) => (this.owners.get(client) ?? ws) === ws,
    );
    for (const { client, clock } of owned) {
      this.owners.delete(client);
      // The same as in memory, unless `ws` woke the Durable Object up.
      meta.set(client, { clock, lastUpdated: Date.now() });
    }

    return owned.map(({ client }) => client);
  }

  private clientsOwnedBy(ws: WebSocket): number[] {
    return Array.from(this.owners)
      .filter(([, owner]) => owner === ws)
      .map(([client]) => client);
  }

  private save(ws: WebSocket): void {
    const clients = this.clientsOwnedBy(ws);
    const attachment = readAttachment(ws);

    try {
      ws.serializeAttachment({
        ...attachment,
        awareness: encodeAwarenessUpdate(this.awareness, clients),
      });
    } catch {
      // An attachment holds 16,384 bytes. The clocks alone are enough to remove
      // the states when the connection ends.
      ws.serializeAttachment({
        ...attachment,
        awareness: encodeAwarenessUpdate(this.awareness, clients, new Map()),
      });
    }
  }
}

const readAttachment = (ws: WebSocket) =>
  ws.deserializeAttachment() as WebSocketAttachment | null;

/** Reads the clients and clocks in an awareness update. */
const entriesOf = (update: Uint8Array | undefined) => {
  if (update === undefined) return [];
  const decoder = createDecoder(update);

  return Array.from({ length: readVarUint(decoder) }, () => {
    const client = readVarUint(decoder);
    const clock = readVarUint(decoder);
    readVarString(decoder); // state

    return { client, clock };
  });
};
