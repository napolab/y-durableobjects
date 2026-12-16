import { Hono } from "hono";
import { hc } from "hono/client";

import { upgrade } from "./middleware";

import type { YDurableObjectsAppType } from "./yjs";
import type { Env } from "hono";

/**
 * The namespace of any Durable Object class, or of none. This is not a
 * `DurableObjectNamespace<...>`, because that type is invariant: no type
 * argument accepts all classes.
 */
type AnyDurableObjectNamespace = Pick<DurableObjectNamespace, "idFromName"> & {
  get(id: DurableObjectId): Pick<DurableObjectStub, "fetch">;
};

type Selector<E extends Env> = (c: E["Bindings"]) => AnyDurableObjectNamespace;

export const yRoute = <E extends Env>(selector: Selector<E>) => {
  // One app per call: on a shared one, the first selector answers every route
  const app = new Hono();

  const route = app.get("/:id", upgrade(), async (c) => {
    const obj = selector(c.env as E["Bindings"]);
    const stub = obj.get(obj.idFromName(c.req.param("id")));

    // get websocket connection
    const url = new URL("/", c.req.url);
    const client = hc<YDurableObjectsAppType>(url.toString(), {
      fetch: stub.fetch.bind(stub),
    });
    const res = await client.rooms[":roomId"].$get(
      { param: { roomId: c.req.param("id") } },
      { init: { headers: c.req.raw.headers } },
    );

    return new Response(null, {
      webSocket: res.webSocket,
      status: res.status,
      statusText: res.statusText,
    });
  });

  return route;
};

export {
  YDurableObjects,
  type YDurableObjectsAppType,
  type YDurableObjectsOptions,
} from "./yjs";
export type YRoute = ReturnType<typeof yRoute>;
export { type RemoteDoc, WSSharedDoc } from "./yjs/remote";
