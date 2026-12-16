<div align="center">
  <img src="assets/y-durableobjects-icon.png" alt="y-durableobjects logo" width="128" height="128">
</div>

# y-durableobjects

[![Yjs on Cloudflare Workers with Durable Objects Demo Movie](https://i.gyazo.com/e94637740dbb11fc5107b0cd0850326d.gif)](https://gyazo.com/e94637740dbb11fc5107b0cd0850326d)

The `y-durableobjects` library is designed to facilitate real-time collaboration in the Cloudflare Workers environment using Yjs and Durable Objects. It provides a straightforward way to integrate Yjs for decentralized, scalable real-time editing features.

## Requirements

- Hono version 4.3 or higher is required.
- The Durable Object class must use the [SQLite storage backend](https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects-storage/). If you come from v1, see [Migrating from v1](#migrating-from-v1).

## Installation

To use `y-durableobjects`, you need to install the package along with `hono`, as it is a peer dependency.

```bash
npm install y-durableobjects hono
```

or using yarn:

```bash
yarn add y-durableobjects hono
```

or pnpm:

```bash
pnpm add y-durableobjects hono
```

### Configuration for Durable Objects

To properly utilize Durable Objects, you need to configure bindings in your `wrangler.toml` file. This involves specifying the name of the Durable Object binding and the class name that represents your Durable Object. For detailed instructions on how to set up your `wrangler.toml` for Durable Objects, including setting up environment variables and additional resources, refer to [Cloudflare's Durable Objects documentation](https://developers.cloudflare.com/durable-objects/get-started/#5-configure-durable-object-bindings).

This configuration ensures that your Cloudflare Worker can correctly instantiate and interact with Durable Objects, allowing `y-durableobjects` to manage real-time collaboration sessions.

```toml
name = "your-worker-name"
main = "src/index.ts"
compatibility_date = "2026-12-01"

account_id = "your-account-id"
workers_dev = true

# Durable Objects binding
[durable_objects]
bindings = [
  { name = "Y_DURABLE_OBJECTS", class_name = "YDurableObjects" }
]

# Durable Objects migrations
[[migrations]]
tag = "v1"
new_sqlite_classes = ["YDurableObjects"]
```

New Workers can declare the class with [`exports`](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/) instead of `migrations`, if their version of Wrangler supports it. One Worker cannot use both.

```toml
[exports.YDurableObjects]
type = "durable-object"
storage = "sqlite"
```

## Agent skills

This repository is also a plugin marketplace for [Claude Code](https://code.claude.com/docs/en/plugin-marketplaces). The plugin teaches Claude how to set up this library, migrate from v1 to v2, and keep the bill low:

```bash
claude plugin marketplace add napolab/y-durableobjects
claude plugin install y-durableobjects@y-durableobjects
```

For other agents, install the same skills with [`skills`](https://github.com/vercel-labs/skills):

```bash
npx skills add napolab/y-durableobjects
```

## Cost

v2 is built to keep the bill of Cloudflare low. Rows written are the expensive part of storage ($1.00 per million, whatever their size), and a Durable Object is billed for its duration only while it cannot hibernate.

| What happens                                          | Rows written by v2 | by v1 |
| ----------------------------------------------------- | -----------------: | ----: |
| A room is opened and closed without an edit           |                  0 |     3 |
| A single edit, and the last client leaves             |                  1 |     7 |
| 300 edits within a minute, and the last client leaves |                 61 | 1,203 |

- The first edit of a room costs 2 more rows, once, to create the table.
- About every 256 KiB of changes, the whole document is rewritten. That costs 1 row for each 2 MB of the document, and 1 for the row it replaces.
- Connected clients cost no duration while they are idle. v1 kept a timer running, so it was billed as long as a room was in memory.

### `flushInterval`

An edit that follows a pause is saved at once. The edits after it are collected for up to `flushInterval` milliseconds, 1000 by default, and saved together in one row. Other clients always receive every edit immediately.

If the Durable Object crashes, the edits of the last `flushInterval` can be lost. They come back when a client that has them reconnects. Nothing is at risk when the last client leaves or after `updateYDoc()`: both save before they finish.

A longer interval writes fewer rows and risks more. It saves money only in rooms that are edited more than about once a second. With slower edits it can cost more, because the timer that waits to save keeps the Durable Object awake, and a second of that costs about as much as 1.5 rows. These are estimates from the prices of Cloudflare, not from a bill. Keep the default unless you know how your rooms are edited.

`0` saves every edit at once:

```typescript
import { YDurableObjects } from "y-durableobjects";

type Env = {
  Bindings: {
    Y_DURABLE_OBJECTS: DurableObjectNamespace<Room>;
  };
};

export class Room extends YDurableObjects<Env> {
  constructor(state: DurableObjectState, env: Env["Bindings"]) {
    super(state, env, { flushInterval: 0 });
  }
}
```

`Env` is the type that Hono takes, with your bindings under `Bindings`. The `Env` that `wrangler types` generates has the bindings at the top level, so it does not fit here.

### Keepalive

A client can send the text `ping` to keep its connection open. The runtime answers with the text `pong` without waking the Durable Object. `y-websocket` needs no such keepalive, and does not expect a text message.

## Usage

### With Hono shorthand

```typescript
import { Hono } from "hono";
import { YDurableObjects, yRoute } from "y-durableobjects";

type Bindings = {
  Y_DURABLE_OBJECTS: DurableObjectNamespace<YDurableObjects<Env>>;
};

type Env = {
  Bindings: Bindings;
};

const app = new Hono<Env>();

const route = app.route(
  "/editor",
  yRoute<Env>((env) => env.Y_DURABLE_OBJECTS),
);

export default route;
export type AppType = typeof route;
export { YDurableObjects };
```

### Without the shorthand

The following example connects to the Durable Object without `yRoute()`. A room accepts connections at `GET /rooms/:roomId`. Note that WebSocket connections must be handled via fetch due to the current limitations of JS RPC (see [Cloudflare issue](https://github.com/cloudflare/workerd/issues/2319)):

```typescript
import { Hono } from "hono";
import { YDurableObjects } from "y-durableobjects";
import { upgrade } from "y-durableobjects/helpers/upgrade";

type Bindings = {
  Y_DURABLE_OBJECTS: DurableObjectNamespace<YDurableObjects<Env>>;
};

type Env = {
  Bindings: Bindings;
};

const app = new Hono<Env>();
const route = app.get("/editor/:id", upgrade(), (c) => {
  const roomId = c.req.param("id");
  const stub = c.env.Y_DURABLE_OBJECTS.get(
    c.env.Y_DURABLE_OBJECTS.idFromName(roomId),
  );
  const url = new URL(`/rooms/${encodeURIComponent(roomId)}`, c.req.url);

  return stub.fetch(new Request(url, c.req.raw));
});

export default route;
export type AppType = typeof route;
export { YDurableObjects };
```

### JS RPC support

`y-durableobjects` supports JS RPC for fetching and updating YDocs. Below are examples of how to use the `getYDoc` and `updateYDoc` interfaces.

#### getYDoc

This API fetches the state of the YDoc within a Durable Object.

Example usage in Hono:

```typescript
import { Hono } from "hono";
import { YDurableObjects } from "y-durableobjects";
import { fromUint8Array } from "js-base64";

type Bindings = {
  Y_DURABLE_OBJECTS: DurableObjectNamespace<YDurableObjects<Env>>;
};

type Env = {
  Bindings: Bindings;
};

const app = new Hono<Env>();

app.get("/rooms/:id/state", async (c) => {
  const roomId = c.req.param("id");
  const id = c.env.Y_DURABLE_OBJECTS.idFromName(roomId);
  const stub = c.env.Y_DURABLE_OBJECTS.get(id);

  const doc = await stub.getYDoc();
  const base64 = fromUint8Array(doc);

  return c.json({ doc: base64 }, 200);
});

export default app;
export { YDurableObjects };
```

#### updateYDoc

This API updates the state of the YDoc within a Durable Object. It takes a Yjs update, such as the result of `getYDoc()` or of `encodeStateAsUpdate()` of Yjs. The update is saved when the promise resolves.

Example usage in Hono:

```typescript
import { Hono } from "hono";
import { YDurableObjects } from "y-durableobjects";

type Bindings = {
  Y_DURABLE_OBJECTS: DurableObjectNamespace<YDurableObjects<Env>>;
};

type Env = {
  Bindings: Bindings;
};

const app = new Hono<Env>();

app.post("/rooms/:id/update", async (c) => {
  const roomId = c.req.param("id");
  const id = c.env.Y_DURABLE_OBJECTS.idFromName(roomId);
  const stub = c.env.Y_DURABLE_OBJECTS.get(id);

  const buffer = await c.req.arrayBuffer();
  const update = new Uint8Array(buffer);

  await stub.updateYDoc(update);

  return c.json(null, 200);
});

export default app;
export { YDurableObjects };
```

### Extending with JS RPC

By supporting JS RPC, `y-durableobjects` allows for advanced operations through extensions. You can manipulate the protected fields for custom functionality. Changes of `this.doc` are sent to the clients and saved, no matter how you make them:

Example:

```typescript
import { YDurableObjects } from "y-durableobjects";

type Env = {
  Bindings: {
    Y_DURABLE_OBJECTS: DurableObjectNamespace<CustomDurableObject>;
  };
};

export class CustomDurableObject extends YDurableObjects<Env> {
  async setTitle(title: string) {
    this.doc.getMap("meta").set("title", title);
  }
}
```

The table `updates` belongs to the library. Use other names for your own tables.

### Hono RPC support for ClientSide

- Utilizes Hono's WebSocket Helper, making the `$ws` method available in `hono/client` for WebSocket communications.
  - For more information on server and client setup, see the [Hono WebSocket Helper documentation](https://hono.dev/helpers/websocket#server-and-client).

#### Server Implementation

##### Using shorthand

```typescript
import { Hono } from "hono";
import { YDurableObjects, yRoute } from "y-durableobjects";

type Bindings = {
  Y_DURABLE_OBJECTS: DurableObjectNamespace<YDurableObjects<Env>>;
};

type Env = {
  Bindings: Bindings;
};

const app = new Hono<Env>();
const route = app.route(
  "/editor",
  yRoute<Env>((env) => env.Y_DURABLE_OBJECTS),
);

export default route;
export type AppType = typeof route;
export { YDurableObjects };
```

##### Without shorthand

```typescript
import { Hono } from "hono";
import { YDurableObjects } from "y-durableobjects";
import { upgrade } from "y-durableobjects/helpers/upgrade";

type Bindings = {
  Y_DURABLE_OBJECTS: DurableObjectNamespace<YDurableObjects<Env>>;
};

type Env = {
  Bindings: Bindings;
};

const app = new Hono<Env>();
const route = app.get("/editor/:id", upgrade(), (c) => {
  const roomId = c.req.param("id");
  const stub = c.env.Y_DURABLE_OBJECTS.get(
    c.env.Y_DURABLE_OBJECTS.idFromName(roomId),
  );
  const url = new URL(`/rooms/${encodeURIComponent(roomId)}`, c.req.url);

  return stub.fetch(new Request(url, c.req.raw));
});

export default route;
export type AppType = typeof route;
export { YDurableObjects };
```

#### Client Implementation

To utilize Hono RPC on the client side, you can create a typed client using `hc` from `hono/client`:

```typescript
import { hc } from "hono/client";
import type { AppType } from "./server"; // Adjust the import path as needed

const API_URL = "http://localhost:8787";

export const client = hc<AppType>(API_URL);
const ws = client.editor[":id"].$ws({ param: { id: "example" } });
//    ^?const ws: WebSocket
```

## Migrating from v1

### Breaking changes

- The class needs the SQLite storage backend. See below for how to move your documents.
- `updateYDoc()` takes a Yjs update instead of a message of the sync protocol. Pass `update` where you passed an encoder with `writeUpdate(encoder, update)`. Messages in the old format are refused with a `TypeError`.
- Edits are saved within a second instead of at once. Set [`flushInterval`](#flushinterval) to `0` for the old behavior.
- A malformed message closes the connection that sent it, with code 1007.
- If the document cannot be saved, all connections are closed with code 1011 and the Durable Object restarts.
- `YTransactionStorage` is gone, and the protected field `storage` has another type. Use `this.doc` to change the document and `this.state.storage` for your own data.
- A client no longer receives its own edits back.

### A class declared with `new_sqlite_classes`

Update the package. v2 takes over the document that v1 saved when a room is opened for the first time. There is no way back to v1 for rooms that were edited after that.

### A class declared with `new_classes`

Cloudflare cannot convert a key-value class in place. Run both versions side by side, and copy each room when somebody opens it.

1. Update the package. It contains the last release of v1 as `y-durableobjects/v1`.

   ```bash
   npm install y-durableobjects@^2.1.0
   ```

2. Add a new class and leave the old one as it is. Do not change migrations that are already deployed.

   ```toml
   [durable_objects]
   bindings = [
     { name = "V1_DURABLE_OBJECTS", class_name = "YDurableObjects" },
     { name = "Y_DURABLE_OBJECTS", class_name = "Room" }
   ]

   [[migrations]]
   tag = "v1"
   new_classes = ["YDurableObjects"]

   [[migrations]]
   tag = "v2"
   new_sqlite_classes = ["Room"]
   ```

3. Copy the document before the connection is opened. Copying twice does no harm: Yjs merges the two, and a document that is already there is not written again.

   ```typescript
   import { Hono } from "hono";
   import { YDurableObjects as Room, yRoute } from "y-durableobjects";
   import { YDurableObjects } from "y-durableobjects/v1";

   type Env = {
     Bindings: {
       V1_DURABLE_OBJECTS: DurableObjectNamespace<YDurableObjects<Env>>;
       Y_DURABLE_OBJECTS: DurableObjectNamespace<Room<Env>>;
     };
   };

   const app = new Hono<Env>();

   app.use("/editor/:id", async (c, next) => {
     const { V1_DURABLE_OBJECTS: v1, Y_DURABLE_OBJECTS: v2 } = c.env;
     const name = c.req.param("id");
     const doc = await v1.get(v1.idFromName(name)).getYDoc();
     await v2.get(v2.idFromName(name)).updateYDoc(doc);

     await next();
   });
   app.route(
     "/editor",
     yRoute<Env>((env) => env.Y_DURABLE_OBJECTS),
   );

   export default app;
   export { Room, YDurableObjects };
   ```

4. When all rooms are copied, remove the middleware and the old binding. A migration with `deleted_classes = ["YDurableObjects"]` then deletes the old documents for good.

## Troubleshooting

### Cloudflare Env Type Collision

If you encounter TypeScript errors related to `Cloudflare.Env` type being empty or undefined, this is likely due to a type collision issue.

#### Problem

The issue occurs because `y-durableobjects` requires `@cloudflare/workers-types` as a peer dependency, which can create an empty `Cloudflare.Env` interface in `node_modules`. This empty interface overwrites your project's custom environment types and causes the `worker-configuration.d.ts` file generated from `wrangler types` to be ignored.

#### Recommended Approach

Starting with Wrangler v3, the `wrangler types` command is the recommended approach for generating TypeScript types for Cloudflare Workers. This command generates types based on your project's configuration, compatibility date, and bindings, ensuring accurate and up-to-date type definitions.

To generate types for your project:

```bash
wrangler types
```

This will create a `worker-configuration.d.ts` file (or similar) with the proper type definitions for your Cloudflare Workers environment.

#### Solution

If `Cloudflare.Env` remains empty even after upgrading to the latest `y-durableobjects` version, follow these steps:

1. **Check for remaining dependencies:**

   ```bash
   pnpm why @cloudflare/workers-types
   ```

2. **Clean install dependencies:**

   ```bash
   # Delete lock files and node_modules
   rm -rf node_modules pnpm-lock.yaml
   # Reinstall dependencies
   pnpm install
   ```

3. **Verify the fix:**
   Run `pnpm why @cloudflare/workers-types` again. If it returns nothing, the issue is resolved.

This issue was addressed in [PR #62](https://github.com/napolab/y-durableobjects/pull/62), but residual `@cloudflare/workers-types` dependencies from `wrangler` may still remain in your lock file until you perform a clean install.
