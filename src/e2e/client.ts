import { createDecoder, readVarUint, readVarUint8Array } from "lib0/decoding";
import { toUint8Array, writeVarUint8Array } from "lib0/encoding";
import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
} from "y-protocols/awareness";
import { readSyncMessage, writeSyncStep1, writeUpdate } from "y-protocols/sync";
import { Doc } from "yjs";

import { createTypedEncoder, messageType } from "../yjs/message-type";

import { sleep } from "./clock";

const SYNC_TYPES = ["step 1", "step 2", "update"] as const;
type Received = (typeof SYNC_TYPES)[number] | "awareness";

type ClientOptions = { doc?: Doc; state?: object };

/** A client that speaks the y-websocket protocol over a real WebSocket. */
export class TestClient {
  readonly doc: Doc;
  readonly awareness: Awareness;
  /** The kind of every message received, in order. */
  readonly received: (Received | string)[] = [];
  closeCode: number | null = null;
  closeReason = "";

  private constructor(
    readonly ws: WebSocket,
    { doc = new Doc(), state }: ClientOptions,
  ) {
    this.doc = doc;
    this.awareness = new Awareness(doc);
    clearInterval(this.awareness._checkInterval as number);
    this.awareness.setLocalState(null);

    // Not in the generated types yet. Binary messages are blobs by default
    // since the compatibility date 2026-03-17.
    Object.assign(ws, { binaryType: "arraybuffer" });
    ws.addEventListener("message", ({ data }) => {
      if (data instanceof ArrayBuffer) {
        this.handle(new Uint8Array(data));
      } else {
        this.received.push(String(data));
      }
    });
    ws.addEventListener("close", ({ code, reason }) => {
      this.closeCode = code;
      this.closeReason = reason;
    });
    ws.accept();
    if (state !== undefined) this.announce(state);
  }

  /** Opens a connection and waits until both sides have synced. */
  static async connect(
    stub: DurableObjectStub,
    options: ClientOptions = {},
  ): Promise<TestClient> {
    const { webSocket } = await stub.fetch("http://localhost/rooms/room", {
      headers: { Upgrade: "websocket" },
    });
    if (webSocket === null) throw new Error("No WebSocket");
    const client = new TestClient(webSocket, options);
    client.requestSync();
    await sleep(20);

    return client;
  }

  /** The text that the tests edit. */
  get text(): string {
    return this.doc.getText("root").toJSON();
  }

  /** The ids of the other clients whose state this client shows. */
  get others(): number[] {
    return Array.from(this.awareness.getStates().keys()).filter(
      (client) => client !== this.doc.clientID,
    );
  }

  requestSync(): void {
    const encoder = createTypedEncoder("sync");
    writeSyncStep1(encoder, this.doc);
    this.ws.send(toUint8Array(encoder));
  }

  /** Changes the document and returns the update without sending it. */
  edit(change: (doc: Doc) => void): Uint8Array {
    const updates: Uint8Array[] = [];
    const listen = (update: Uint8Array) => updates.push(update);
    this.doc.on("update", listen);
    this.doc.transact(() => {
      change(this.doc);
    });
    this.doc.off("update", listen);

    return updates[0];
  }

  async sendUpdate(update: Uint8Array): Promise<void> {
    const encoder = createTypedEncoder("sync");
    writeUpdate(encoder, update);
    await this.send(toUint8Array(encoder));
  }

  async type(text: string): Promise<void> {
    await this.sendUpdate(
      this.edit((doc) => {
        doc.getText("root").insert(doc.getText("root").length, text);
      }),
    );
  }

  /** Sets the own awareness state, or renews it if it is the same. */
  announce(state: object | null): void {
    this.awareness.setLocalState(state);
    this.relay(this.doc.clientID);
  }

  /** Sends what this client knows about the state of `client`. */
  relay(client: number): void {
    const encoder = createTypedEncoder("awareness");
    writeVarUint8Array(
      encoder,
      encodeAwarenessUpdate(this.awareness, [client]),
    );
    this.ws.send(toUint8Array(encoder));
  }

  async send(message: Uint8Array | string): Promise<void> {
    this.ws.send(message);
    await sleep(20);
  }

  async close(): Promise<void> {
    this.ws.close(1000, "bye");
    await sleep(20);
  }

  private handle(message: Uint8Array): void {
    const decoder = createDecoder(message);
    if (readVarUint(decoder) === messageType.awareness) {
      this.received.push("awareness");
      applyAwarenessUpdate(
        this.awareness,
        readVarUint8Array(decoder),
        "server",
      );

      return;
    }
    const reply = createTypedEncoder("sync");
    const type = readSyncMessage(decoder, reply, this.doc, "server");
    this.received.push(SYNC_TYPES[type]);
    // A reply to sync step 1
    if (type === 0) this.ws.send(toUint8Array(reply));
  }
}
