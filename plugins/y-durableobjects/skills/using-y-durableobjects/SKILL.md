---
name: using-y-durableobjects
description: Use when adding real-time collaboration with Yjs to a Cloudflare Worker, or when writing code that imports y-durableobjects - yRoute(), the YDurableObjects class and its binding, a y-websocket or Hono RPC client, getYDoc(), updateYDoc(), a subclass with its own methods, authentication of rooms, presence, or TypeScript errors about DurableObjectNamespace or Cloudflare.Env.
---

# Using y-durableobjects

Each room is one Durable Object that holds one Yjs document. The library syncs it over WebSockets and saves it in SQLite. You write the Worker around it.

This describes **v2**. Check with `npm ls y-durableobjects`. If it prints 1.x, use the skill `migrating-y-durableobjects-to-v2` first: `updateYDoc()`, the options and the storage are different there.

## Setup

```bash
npm install y-durableobjects@2 hono
npm install yjs y-websocket # for the client
```

The class **must** be declared in `new_sqlite_classes`. With `new_classes`, v2 throws, and Cloudflare cannot convert the class later.

```toml
name = "my-worker"
main = "src/index.ts"
compatibility_date = "2026-12-01"

[durable_objects]
bindings = [{ name = "ROOM", class_name = "Room" }]

[[migrations]]
tag = "v1"
new_sqlite_classes = ["Room"]
```

If the Worker already has migrations, add a new one with a new tag and leave the others as they are.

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
  async getText(): Promise<string> {
    return this.doc.getText("body").toString();
  }

  async setTitle(title: string): Promise<void> {
    this.doc.getMap("meta").set("title", title);
  }
}

const app = new Hono<Env>();

const route = app
  .route(
    "/editor",
    yRoute<Env>((env) => env.ROOM),
  )
  .get("/rooms/:id/text", async (c) => {
    const stub = c.env.ROOM.get(c.env.ROOM.idFromName(c.req.param("id")));

    return c.text(await stub.getText());
  });

export default route;
export type AppType = typeof route;
```

- `yRoute()` adds `GET /:id`. Here, clients connect to `/editor/<room>`.
- It opens the room `idFromName(<room>)`. Use the same name in your own routes to reach the same document.
- If you need no methods of your own, export `YDurableObjects` itself and bind that class.

```typescript
// src/client.ts
import { WebsocketProvider } from "y-websocket";
import { Doc } from "yjs";

const doc = new Doc();
// The provider appends "/my-room" to the URL
const provider = new WebsocketProvider(
  "ws://localhost:8787/editor",
  "my-room",
  doc,
);

// Without a state of its own, a client is invisible to the others
provider.awareness.setLocalStateField("user", { name: "Ann" });
provider.awareness.on("change", () => {
  console.log("online:", provider.awareness.getStates().size);
});
```

Use `wss://` in production. Pass `doc` and `provider.awareness` to the Yjs binding of your editor.

## Reading and writing on the server

| Call                        | Does                                                                 | Saved                           |
| --------------------------- | -------------------------------------------------------------------- | ------------------------------- |
| `stub.getYDoc()`            | Returns the document as a Yjs update (`Uint8Array`)                  | -                               |
| `stub.updateYDoc(update)`   | Applies a Yjs update, from `getYDoc()` or `encodeStateAsUpdate(doc)` | When the promise resolves       |
| `this.doc` in your subclass | Changes the document directly                                        | Within `flushInterval`, 1000 ms |

Every change reaches the connected clients at once, whichever way you make it. If an answer must not be sent before the change is saved, use `updateYDoc()`.

`updateYDoc()` refuses messages of the sync protocol with a `TypeError`. Do not wrap the update with `writeUpdate()` of y-protocols.

The only option is `flushInterval`, the third argument of the constructor. Read the skill `reducing-y-durableobjects-cost` before you change it, or before you give a subclass timers, alarms or tables.

## More

- [references/server.md](references/server.md): authentication, recording who connects, `getYDoc()` and `updateYDoc()` over HTTP, a route without `yRoute()`
- [references/client.md](references/client.md): who is online, the Hono RPC client, type checking browser and Worker code in one project

## Common mistakes

| Symptom                                          | Cause                                                                                          |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| Error that names "new_sqlite_classes"            | The class is declared in `new_classes`                                                         |
| `getYDoc()` returns an empty document            | The route uses another room name than the client                                               |
| 426 "Expected websocket"                         | A normal HTTP request to the route of `yRoute()`                                               |
| The connection closes with code 1007             | The client sent a malformed message                                                            |
| The connection closes with code 1011             | The document could not be saved. The room restarts, and y-websocket reconnects                 |
| Online count stays at 1                          | The clients never set an awareness state                                                       |
| `Cloudflare.Env` is empty, bindings have no type | `@cloudflare/workers-types` next to the output of `wrangler types`. See `references/client.md` |
