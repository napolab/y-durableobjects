import { Hono } from "hono";
import { hc } from "hono/client";
import { fromUint8Array } from "js-base64";

import { yRoute } from "..";
import { upgrade } from "../middleware";
import { YDurableObjects } from "../yjs";

import type { YDurableObjectsAppType } from "../yjs";

type Env = {
  Bindings: Cloudflare.Env;
};

const app = new Hono<Env>();

// The migration in the README
app.use("/migrated/:id", async (c, next) => {
  const { V1: v1, Y_DURABLE_OBJECTS: v2 } = c.env;
  const name = c.req.param("id");
  const doc = await v1.get(v1.idFromName(name)).getYDoc();
  await v2.get(v2.idFromName(name)).updateYDoc(doc);

  await next();
});

const route = app
  .route(
    "/shorthand",
    yRoute<Env>((env) => env.Y_DURABLE_OBJECTS),
  )
  .route(
    "/immediate",
    yRoute<Env>((env) => env.IMMEDIATE),
  )
  .route(
    "/migrated",
    yRoute<Env>((env) => env.Y_DURABLE_OBJECTS),
  )
  .get("/rooms/:id", upgrade(), async (c) => {
    const roomId = c.req.param("id");
    const id = c.env.Y_DURABLE_OBJECTS.idFromName(roomId);
    const stub = c.env.Y_DURABLE_OBJECTS.get(id);

    const url = new URL("/", c.req.url);
    const client = hc<YDurableObjectsAppType>(url.toString(), {
      fetch: stub.fetch.bind(stub),
    });
    const res = await client.rooms[":roomId"].$get(
      { param: { roomId } },
      { init: { headers: c.req.raw.headers } },
    );

    return new Response(null, {
      webSocket: res.webSocket,
      status: res.status,
      statusText: res.statusText,
    });
  })
  .get("/rooms/:id/state", async (c) => {
    const roomId = c.req.param("id");
    const id = c.env.Y_DURABLE_OBJECTS.idFromName(roomId);
    const stub = c.env.Y_DURABLE_OBJECTS.get(id);

    const doc = await stub.getYDoc();
    const base64 = fromUint8Array(doc);

    return c.json({ doc: base64 }, 200);
  })
  .post("/rooms/:id/update", async (c) => {
    const roomId = c.req.param("id");
    const id = c.env.Y_DURABLE_OBJECTS.idFromName(roomId);
    const stub = c.env.Y_DURABLE_OBJECTS.get(id);

    const buffer = await c.req.arrayBuffer();
    const update = new Uint8Array(buffer);

    await stub.updateYDoc(update);

    return c.json(null, 200);
  });

export default route;
export type AppType = typeof route;
export { YDurableObjects };
export { YDurableObjects as V1YDurableObjects } from "../v1";
export {
  BareDurableObject,
  CustomYDurableObjects,
  ImmediateYDurableObjects,
  KeyValueYDurableObjects,
  TracedYDurableObjects,
} from "./objects";
