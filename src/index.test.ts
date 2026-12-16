import { Hono } from "hono";
import { hc } from "hono/client";

import { yRoute } from ".";

import type { YDurableObjects } from ".";
import type { BareDurableObject, CustomYDurableObjects } from "./e2e/objects";

type Env = {
  Bindings: {
    // The README types its binding like this, so `Env` refers to itself
    Y_DURABLE_OBJECTS: DurableObjectNamespace<YDurableObjects<Env>>;
    CUSTOM: DurableObjectNamespace<CustomYDurableObjects>;
    BARE: DurableObjectNamespace<BareDurableObject>;
    UNTYPED: DurableObjectNamespace;
    STUB: DurableObjectStub;
  };
};

/* eslint-disable vitest/expect-expect -- `pnpm typecheck` checks these tests */
describe("yRoute types", () => {
  it("should accept the namespace of any Durable Object class", () => {
    yRoute<Env>((env) => env.Y_DURABLE_OBJECTS);
    yRoute<Env>((env) => env.CUSTOM);
    yRoute<Env>((env) => env.BARE);
  });

  it("should accept a namespace without a class", () => {
    yRoute<Env>((env) => env.UNTYPED);
  });

  it("should refuse a binding that is not a Durable Object namespace", () => {
    // @ts-expect-error a stub is one Durable Object, not a namespace
    yRoute<Env>((env) => env.STUB);
  });

  it("should keep the types of hono/client", () => {
    const route = new Hono<Env>()
      .route(
        "/typed",
        yRoute<Env>((env) => env.Y_DURABLE_OBJECTS),
      )
      .route(
        "/untyped",
        yRoute<Env>((env) => env.UNTYPED),
      );
    const client = hc<typeof route>("http://localhost");

    type OpenWebSocket = (
      args?: { param: { id: string } } | undefined,
    ) => WebSocket;
    expectTypeOf(client.typed[":id"].$ws).toEqualTypeOf<OpenWebSocket>();
    expectTypeOf(client.untyped[":id"].$ws).toEqualTypeOf<OpenWebSocket>();
  });
});
