import { DurableObject } from "cloudflare:workers";
import { applyUpdate, encodeStateAsUpdate } from "yjs";

import { WSSharedDoc } from "../yjs/remote";

import { AwarenessOwners } from "./awareness";
import { setupWSConnection } from "./client/setup";
import { createApp } from "./hono";
import { assertRawUpdate, loadV1 } from "./legacy";
import { onUnsavedUpdate, UpdateWriter } from "./persistence";
import { assertSqlite, UpdateStorage } from "./storage";

import type { WebSocketAttachment } from "./awareness";
import type { AwarenessChanges } from "../yjs/remote";
import type { Env } from "hono";

export type { WebSocketAttachment } from "./awareness";

export type YDurableObjectsAppType = ReturnType<typeof createApp>;

export type YDurableObjectsOptions = {
  /**
   * The longest time in milliseconds that an edit waits to be saved, 1000 by
   * default. Edits that arrive within this time are billed as one row. If the
   * Durable Object crashes before that, they are lost unless a client that has
   * them reconnects. 0 saves every edit at once.
   */
  flushInterval?: number;
};

/** WebSocket close codes of RFC 6455. */
const CLOSE = { invalidPayload: 1007, internalError: 1011 };

export class YDurableObjects<T extends Env> extends DurableObject<
  T["Bindings"]
> {
  protected app = createApp({
    createRoom: this.createRoom.bind(this),
  });
  protected doc = new WSSharedDoc();
  protected storage: UpdateStorage;
  protected sessions = new Map<WebSocket, () => void>();
  private owners = new AwarenessOwners(this.doc.awareness);
  private writer: UpdateWriter;
  /** Why this instance stopped working, if it did. */
  private failure: Error | null = null;

  constructor(
    public state: DurableObjectState,
    public env: T["Bindings"],
    { flushInterval = 1000 }: YDurableObjectsOptions = {},
  ) {
    super(state, env);

    assertSqlite(state.storage);
    this.storage = new UpdateStorage(state.storage);
    this.writer = new UpdateWriter({
      flushInterval,
      save: (updates) => {
        this.storage.save(updates, () => encodeStateAsUpdate(this.doc));
      },
      onError: (error) => {
        this.giveUp(error);
      },
    });
    // Answered by the runtime, so a keepalive does not wake the Durable Object.
    state.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );

    void this.state.blockConcurrencyWhile(this.onStart.bind(this));
  }

  protected async onStart(): Promise<void> {
    const saved = this.storage.load();
    for (const update of saved) {
      applyUpdate(this.doc, update);
    }

    // After hibernation. The document is the one that the clients already have,
    // so nothing is sent: their answers would only keep the object awake. All
    // states are restored before anyone listens, for the same reason.
    const sockets = this.state.getWebSockets();
    for (const ws of sockets) {
      this.owners.restore(ws);
    }
    for (const ws of sockets) {
      this.listen(ws);
    }

    onUnsavedUpdate(this.doc, (update) => {
      this.writer.add(update);
    });
    if (saved.length === 0) {
      // Saved like any other update, so the next start does not get here.
      for (const update of await loadV1(this.state.storage)) {
        applyUpdate(this.doc, update);
      }
    }
    this.doc.awareness.on(
      "update",
      (changes: AwarenessChanges, origin: unknown) => {
        if (origin instanceof WebSocket) {
          this.owners.track(origin, changes);
        }
      },
    );
  }

  protected createRoom(roomId: string) {
    this.assertWorking();

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.serializeAttachment({
      roomId,
      connectedAt: new Date(),
    } satisfies WebSocketAttachment);

    this.state.acceptWebSocket(server);
    this.registerWebSocket(server);

    return client;
  }

  fetch(request: Request): Response | Promise<Response> {
    return this.app.request(request, undefined, this.env);
  }

  /**
   * Applies a Yjs update, such as the result of `getYDoc()` or
   * `encodeStateAsUpdate()`. It is saved when the promise resolves.
   */
  async updateYDoc(update: Uint8Array): Promise<void> {
    assertRawUpdate(update);

    applyUpdate(this.doc, update);
    // Also if the update was known: it may still be pending.
    this.writer.flush();
    this.assertWorking();
  }
  async getYDoc(): Promise<Uint8Array> {
    this.assertWorking();

    return encodeStateAsUpdate(this.doc);
  }

  async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    if (!(message instanceof ArrayBuffer) || !this.sessions.has(ws)) return;

    try {
      this.doc.update(new Uint8Array(message), ws);
    } catch (error) {
      // The sender is at fault, and the others are not to suffer for it.
      // eslint-disable-next-line no-console
      console.error(error);
      ws.close(CLOSE.invalidPayload, "Invalid message");
      await this.unregisterWebSocket(ws);
      await this.cleanup();
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.unregisterWebSocket(ws);
    await this.cleanup();
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    await this.unregisterWebSocket(ws);
    await this.cleanup();
    // Completes the closing handshake, which the client waits for.
    ws.close();
  }

  /** Starts to sync with a new connection. */
  protected registerWebSocket(ws: WebSocket) {
    setupWSConnection(ws, this.doc);
    this.listen(ws);
  }

  protected async unregisterWebSocket(ws: WebSocket) {
    this.sessions.get(ws)?.();
    this.sessions.delete(ws);
    this.doc.removeAwareness(this.owners.release(ws));
  }

  /** Saves what is pending if nobody is connected. */
  protected async cleanup() {
    if (this.sessions.size < 1) {
      this.writer.flush();
    }
  }

  private listen(ws: WebSocket): void {
    const unsubscribe = this.doc.notify((message) => {
      // send() throws once this side has closed the connection, and the sender
      // of the message would be blamed for that.
      if (ws.readyState === WebSocket.READY_STATE_OPEN) ws.send(message);
    }, ws);
    this.sessions.set(ws, unsubscribe);
  }

  private assertWorking(): void {
    if (this.failure !== null) throw this.failure;
  }

  /**
   * Memory is ahead of storage and cannot be trusted any more. The clients have
   * the whole document, so they restore what is missing when they reconnect to
   * a new instance.
   */
  private giveUp(error: unknown): void {
    const message = `y-durableobjects could not save the document: ${String(error)}`;
    this.failure = new Error(message, { cause: error });

    // Aborting at once would cut the connections before they are closed.
    setTimeout(() => {
      this.state.abort(message);
    }, 0);
    for (const ws of this.sessions.keys()) {
      ws.close(CLOSE.internalError, "The document could not be saved");
    }
  }
}
