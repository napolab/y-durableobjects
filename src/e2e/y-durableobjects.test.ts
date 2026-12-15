import { env, runInDurableObject } from "cloudflare:test";
import { hc } from "hono/client";
import { expect, describe, it } from "vitest";

import { YDurableObjects } from "../yjs";
import { assertSqlite } from "../yjs/storage";

import { sleep } from "./clock";
import { createSyncMessage, createYDocMessage } from "./helper";

import type { YDurableObjectsAppType } from "../yjs";
import type { InternalYDurableObject } from "../yjs/internal";

describe("YDurableObjects", () => {
  it("initializes correctly", async () => {
    const id = env.Y_DURABLE_OBJECTS.newUniqueId();
    const stub = env.Y_DURABLE_OBJECTS.get(id);

    await runInDurableObject(stub, async (instance: InternalYDurableObject) => {
      expect(instance).toBeInstanceOf(YDurableObjects);
      expect(instance.doc).toBeDefined();
      expect(instance.storage).toBeDefined();
    });
  });

  it("create a room from request", async () => {
    const id = env.Y_DURABLE_OBJECTS.newUniqueId();
    const stub = env.Y_DURABLE_OBJECTS.get(id);

    await runInDurableObject(stub, async (instance: InternalYDurableObject) => {
      const client = hc<YDurableObjectsAppType>("http://localhost", {
        fetch(req: RequestInfo | URL) {
          const r = new Request(req);

          return instance.fetch(r);
        },
      });
      const res = await client.rooms[":roomId"].$get({
        param: { roomId: "room1" },
      });

      expect(res.webSocket).toBeInstanceOf(WebSocket);
    });
  });

  it("creates a room correctly", async () => {
    const id = env.Y_DURABLE_OBJECTS.newUniqueId();
    const stub = env.Y_DURABLE_OBJECTS.get(id);

    await runInDurableObject(stub, async (instance: InternalYDurableObject) => {
      const roomId = "room1";
      const client = await instance.createRoom(roomId);

      expect(client).toBeInstanceOf(WebSocket);
      expect(instance.sessions.size).toBe(1);
    });
  });

  it("updates YDoc correctly", async () => {
    const id = env.Y_DURABLE_OBJECTS.newUniqueId();
    const stub = env.Y_DURABLE_OBJECTS.get(id);

    await runInDurableObject(stub, async (instance: InternalYDurableObject) => {
      const message = createYDocMessage();
      await instance.updateYDoc(message);

      const docState = await instance.getYDoc();
      expect(docState).toEqual(message);
    });
  });

  it("handles WebSocket messages correctly", async () => {
    const id = env.Y_DURABLE_OBJECTS.newUniqueId();
    const stub = env.Y_DURABLE_OBJECTS.get(id);

    await runInDurableObject(stub, async (instance: InternalYDurableObject) => {
      const roomId = "room1";
      instance.createRoom(roomId);
      const [server] = Array.from(instance.sessions.keys());

      const message = createYDocMessage();
      const update = createSyncMessage(message);
      await instance.webSocketMessage(server, update.slice(0).buffer);

      const docState = await instance.getYDoc();
      expect(docState).toEqual(message);
    });
  });

  it("handles WebSocket errors correctly", async () => {
    const id = env.Y_DURABLE_OBJECTS.newUniqueId();
    const stub = env.Y_DURABLE_OBJECTS.get(id);

    await runInDurableObject(stub, async (instance: InternalYDurableObject) => {
      const roomId = "room1";
      await instance.createRoom(roomId);
      const [server] = Array.from(instance.sessions.entries()).at(0)!;

      await instance.webSocketError(server);

      expect(instance.sessions.size).toBe(0);
    });
  });

  it("handles WebSocket close correctly", async () => {
    const id = env.Y_DURABLE_OBJECTS.newUniqueId();
    const stub = env.Y_DURABLE_OBJECTS.get(id);

    await runInDurableObject(stub, async (instance: InternalYDurableObject) => {
      const roomId = "room1";
      await instance.createRoom(roomId);
      const [server] = Array.from(instance.sessions.entries()).at(0)!;

      await instance.webSocketClose(server);

      expect(instance.sessions.size).toBe(0);
    });
  });

  it.each([
    ["webSocketClose", (o, ws) => o.webSocketClose(ws)],
    ["webSocketError", (o, ws) => o.webSocketError(ws)],
    [
      "webSocketMessage with a malformed message",
      (o, ws) => o.webSocketMessage(ws, new ArrayBuffer(0)),
    ],
  ] satisfies [
    string,
    (instance: InternalYDurableObject, ws: WebSocket) => Promise<void>,
  ][])("waits for what a subclass adds to %s", async (_, handle) => {
    const stub = env.Y_DURABLE_OBJECTS.get(env.Y_DURABLE_OBJECTS.newUniqueId());
    await runInDurableObject(stub, async (instance: InternalYDurableObject) => {
      const calls: string[] = [];
      const record = (name: string) => async () => {
        calls.push(`${name} starts`);
        await sleep(1);
        calls.push(`${name} ends`);
      };
      instance.createRoom("room1");
      instance.unregisterWebSocket = record("unregister");
      instance.cleanup = record("cleanup");
      await handle(instance, Array.from(instance.sessions.keys())[0]);

      expect(calls).toEqual([
        ...["unregister starts", "unregister ends"],
        ...["cleanup starts", "cleanup ends"],
      ]);
    });
  });

  it("refuses a class with the key-value storage backend", async () => {
    const stub = env.KEY_VALUE.get(env.KEY_VALUE.newUniqueId());

    await expect(stub.fetch("http://localhost/rooms/room")).rejects.toThrow(
      /new_sqlite_classes.*#migrating-from-v1/,
    );
    await runInDurableObject(
      env.BARE.get(env.BARE.newUniqueId()),
      (_, { storage }) => {
        const cause = new Error("no SQLite");
        const keyValue = new Proxy(storage, {
          get: () => {
            throw cause;
          },
        });
        expect(() => {
          assertSqlite(keyValue);
        }).toThrow(expect.objectContaining({ cause }) as Error);
      },
    );
  });
});
