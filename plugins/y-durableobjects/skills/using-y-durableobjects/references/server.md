# Server recipes

Each recipe is a complete `src/index.ts`. The configuration is the one in `SKILL.md`.

- [Authentication, and recording who connects](#authentication-and-recording-who-connects)
- [The document over HTTP](#the-document-over-http)
- [Without `yRoute()`](#without-yroute)

## Authentication, and recording who connects

Put a middleware in front of `yRoute()`. It runs before the connection reaches the room. Browsers cannot set headers on a WebSocket, so the client sends a cookie or a query parameter. With y-websocket, that is `new WebsocketProvider(url, room, doc, { params: { token } })`.

`yRoute()` passes the headers on to the room, but not the query. So the middleware puts what the room needs to know in a header.

```typescript
// src/index.ts
import { Hono } from "hono";
import { YDurableObjects, yRoute } from "y-durableobjects";

type Env = {
  Bindings: {
    ROOM: DurableObjectNamespace<Room>;
  };
};

export class Room extends YDurableObjects<Env> {
  /** Called once for each new connection, not when the room wakes up. */
  async fetch(request: Request): Promise<Response> {
    const response = await super.fetch(request);
    const user = request.headers.get("x-user");
    if (response.status === 101 && user !== null) {
      const { sql } = this.state.storage;
      // Created on first use, so opening a room costs nothing by itself
      sql.exec(
        "CREATE TABLE IF NOT EXISTS visits (id INTEGER PRIMARY KEY, user TEXT NOT NULL, at INTEGER NOT NULL)",
      );
      sql.exec("INSERT INTO visits (user, at) VALUES (?, ?)", user, Date.now());
    }

    return response;
  }
}

/** Returns the user that the token belongs to, or null. */
const verify = async (token: string): Promise<string | null> => {
  throw new Error("Not implemented: check the token with your own auth");
};

const app = new Hono<Env>();

app.use("/editor/:id", async (c, next) => {
  const user = await verify(c.req.query("token") ?? "");
  if (user === null) return c.text("Unauthorized", 401);

  // Overwrites the header if the client sent one itself
  const headers = new Headers(c.req.raw.headers);
  headers.set("x-user", user);
  c.req.raw = new Request(c.req.raw, { headers });

  return next();
});
app.route(
  "/editor",
  yRoute<Env>((env) => env.ROOM),
);

export default app;
```

The table `updates` belongs to the library. Use another name for yours.

## The document over HTTP

```typescript
// src/index.ts
import { Hono } from "hono";
import { YDurableObjects, yRoute } from "y-durableobjects";

type Env = {
  Bindings: {
    ROOM: DurableObjectNamespace<Room>;
  };
};

export class Room extends YDurableObjects<Env> {}

const app = new Hono<Env>();

app.get("/rooms/:id", async (c) => {
  const stub = c.env.ROOM.get(c.env.ROOM.idFromName(c.req.param("id")));
  const update = await stub.getYDoc();

  return new Response(update, {
    headers: { "Content-Type": "application/octet-stream" },
  });
});

app.post("/rooms/:id", async (c) => {
  const stub = c.env.ROOM.get(c.env.ROOM.idFromName(c.req.param("id")));
  await stub.updateYDoc(new Uint8Array(await c.req.arrayBuffer()));

  return c.json(null);
});

app.route(
  "/editor",
  yRoute<Env>((env) => env.ROOM),
);

export default app;
```

To read the document in the Worker, apply it to a `Doc` of Yjs: `applyUpdate(new Doc(), update)`. For one field of it, a method of the subclass sends less.

An update merges with what is there and never replaces it. To copy a room, pass the result of `getYDoc()` of one room to `updateYDoc()` of the other.

## Without `yRoute()`

For a URL that `yRoute()` cannot express, or a room that you pick yourself. A room accepts connections at `GET /rooms/:roomId`. They have to go through `fetch()` of the stub, because JS RPC cannot return a WebSocket.

```typescript
// src/index.ts
import { Hono } from "hono";
import { YDurableObjects } from "y-durableobjects";
import { upgrade } from "y-durableobjects/helpers/upgrade";

type Env = {
  Bindings: {
    ROOM: DurableObjectNamespace<Room>;
  };
};

export class Room extends YDurableObjects<Env> {}

const app = new Hono<Env>();

app.get("/teams/:team/editor/:id", upgrade(), (c) => {
  const roomId = `${c.req.param("team")}:${c.req.param("id")}`;
  const stub = c.env.ROOM.get(c.env.ROOM.idFromName(roomId));
  const url = new URL(`/rooms/${encodeURIComponent(roomId)}`, c.req.url);

  return stub.fetch(new Request(url, c.req.raw));
});

export default app;
```

`upgrade()` answers requests that are no WebSocket with 426.
