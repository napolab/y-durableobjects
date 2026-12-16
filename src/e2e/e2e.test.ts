import { SELF, env, reset, runInDurableObject } from "cloudflare:test";
import { hc } from "hono/client";
import { fromUint8Array } from "js-base64";

import { createYDocMessage } from "./helper";

import type { AppType } from ".";
import type { InternalYDurableObject } from "../yjs/internal";

// Storage is isolated per test file, not per test, and these tests share rooms.
afterEach(async () => {
  await reset();
});

describe("yRoute Shorthand", () => {
  it("should return a route", async () => {
    const res = await SELF.fetch("http://localhost/shorthand/1", {
      headers: {
        Upgrade: "websocket",
      },
    });
    expect(res.status).toBe(101);
    expect(res.webSocket).toBeInstanceOf(WebSocket);
  });

  it("should return status 426 if no headers are present", async () => {
    const res = await SELF.fetch("http://localhost/shorthand/1");
    expect(res.status).toBe(426);
    await expect(res.text()).resolves.toBe("Expected websocket");
  });

  it.each([
    { path: "shorthand", expected: { Y_DURABLE_OBJECTS: 1, IMMEDIATE: 0 } },
    { path: "immediate", expected: { Y_DURABLE_OBJECTS: 0, IMMEDIATE: 1 } },
  ])(
    "should connect /$path to the Durable Object of its own selector",
    async ({ path, expected }) => {
      const res = await SELF.fetch(`http://localhost/${path}/two-routes`, {
        headers: { Upgrade: "websocket" },
      });
      expect(res.status).toBe(101);

      const countConnections = (namespace: keyof typeof expected) =>
        runInDurableObject(
          env[namespace].get(env[namespace].idFromName("two-routes")),
          (_, state) => state.getWebSockets().length,
        );
      expect({
        Y_DURABLE_OBJECTS: await countConnections("Y_DURABLE_OBJECTS"),
        IMMEDIATE: await countConnections("IMMEDIATE"),
      }).toEqual(expected);
    },
  );

  // eslint-disable-next-line vitest/expect-expect
  it("should verify the typing of the shorthand route", () => {
    const client = hc<AppType>("http://localhost", {
      fetch: SELF.fetch.bind(SELF),
    });

    expectTypeOf(client.shorthand[":id"].$ws).toEqualTypeOf<
      (args?: { param: { id: string } } | undefined) => WebSocket
    >();
    expectTypeOf(client.immediate[":id"].$ws).toEqualTypeOf<
      (args?: { param: { id: string } } | undefined) => WebSocket
    >();
  });
});

describe("endpoint request", () => {
  it("should return a WebSocket response", async () => {
    const res = await SELF.fetch("http://localhost/rooms/1", {
      headers: { Upgrade: "websocket" },
    });
    expect(res.status).toBe(101);
    expect(res.webSocket).toBeInstanceOf(WebSocket);
  });

  it("should return status 426 if no headers are present", async () => {
    const res = await SELF.fetch("http://localhost/rooms/1");
    expect(res.status).toBe(426);
    await expect(res.text()).resolves.toBe("Expected websocket");
  });

  it("should get the YDoc state", async () => {
    const roomId = "1";
    const id = env.Y_DURABLE_OBJECTS.idFromName(roomId);
    const stub = env.Y_DURABLE_OBJECTS.get(id);
    const message = createYDocMessage("get state");

    await runInDurableObject(stub, async (instance: InternalYDurableObject) => {
      await instance.updateYDoc(message);
    });

    const res = await SELF.fetch(`http://localhost/rooms/${roomId}/state`);

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toEqual({ doc: fromUint8Array(message) });
  });

  it("should update the YDoc state", async () => {
    const message = createYDocMessage("get state");

    const roomId = "1";
    const id = env.Y_DURABLE_OBJECTS.idFromName(roomId);
    const stub = env.Y_DURABLE_OBJECTS.get(id);

    const res = await SELF.fetch(`http://localhost/rooms/${roomId}/update`, {
      method: "POST",
      body: message.slice(0).buffer,
    });
    expect(res.status).toBe(200);

    await runInDurableObject(stub, async (instance: InternalYDurableObject) => {
      const state = await instance.getYDoc();
      expect(state).toEqual(message);
    });
  });
});
