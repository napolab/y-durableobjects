---
name: migrating-y-durableobjects-to-v2
description: Use when upgrading y-durableobjects from 1.x to 2, when moving rooms from a class in new_classes to new_sqlite_classes, or when a room fails with "needs a Durable Object class with the SQLite storage backend" or "updateYDoc() takes a Yjs update since v2", or looks empty after the upgrade.
---

# Migrating y-durableobjects to v2

v2 runs only on classes with the SQLite storage backend. How the documents move depends on how the class was declared. Read **all** migrations in the Wrangler configuration first, and follow `renamed_classes` back to the first declaration.

| The class came from  | What to do                                               |
| -------------------- | -------------------------------------------------------- |
| `new_sqlite_classes` | [Update the package](#from-new_sqlite_classes)           |
| `new_classes`        | [Run v1 and v2 side by side and copy](#from-new_classes) |

Never edit or remove a migration that is deployed, and never change `new_classes` into `new_sqlite_classes`: Cloudflare cannot convert a class.

## Code changes, in both cases

- `updateYDoc()` takes the Yjs update itself. Where the code has `writeUpdate(encoder, update)` and passes the encoder, pass `update`. The old format throws a `TypeError`.
- Edits are saved within a second instead of at once. If that is not acceptable, pass `{ flushInterval: 0 }` as the third argument of the constructor.
- For subclasses, code that uses `WSSharedDoc`, or a client that is not y-websocket, read [references/breaking-changes.md](references/breaking-changes.md).

## From `new_sqlite_classes`

```bash
npm install y-durableobjects@2
```

The configuration stays the same. A room takes over the document of v1 when it is opened for the first time.

There is no way back to v1 for rooms that were edited after that. Tell the user before they deploy.

## From `new_classes`

1. Update the package. Since 2.1.0 it contains the last release of v1 as `y-durableobjects/v1`.

   ```bash
   npm install y-durableobjects@^2.1.0
   ```

   If the project has v1 under another name, such as `y-durableobjects-v1`, import it from `y-durableobjects/v1` and uninstall that package.

2. Add a new class in a new migration. The old class keeps its name, and gets another binding.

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

3. Copy a room before anything reads or changes it in v2. That is not only the WebSocket route, but **every** route that calls `getYDoc()`, `updateYDoc()` or a method of your own.

   ```typescript
   // src/index.ts
   import { Hono } from "hono";
   import { createMiddleware } from "hono/factory";
   import {
     YDurableObjects as YDurableObjectsV2,
     yRoute,
   } from "y-durableobjects";
   import { YDurableObjects } from "y-durableobjects/v1";

   type Env = {
     Bindings: {
       V1_DURABLE_OBJECTS: DurableObjectNamespace<YDurableObjects<Env>>;
       Y_DURABLE_OBJECTS: DurableObjectNamespace<Room>;
     };
   };

   export class Room extends YDurableObjectsV2<Env> {}

   /** Yjs merges the two documents, so copying a room again does no harm. */
   const copyRoom = async (env: Env["Bindings"], name: string) => {
     const { V1_DURABLE_OBJECTS: v1, Y_DURABLE_OBJECTS: v2 } = env;
     const doc = await v1.get(v1.idFromName(name)).getYDoc();
     await v2.get(v2.idFromName(name)).updateYDoc(doc);
   };

   const copyFirst = createMiddleware<Env, "/:id">(async (c, next) => {
     await copyRoom(c.env, c.req.param("id"));
     await next();
   });

   const app = new Hono<Env>();

   app.use("/editor/:id", copyFirst);
   app.route(
     "/editor",
     yRoute<Env>((env) => env.Y_DURABLE_OBJECTS),
   );

   app.post("/rooms/:id/import", copyFirst, async (c) => {
     const { Y_DURABLE_OBJECTS: rooms } = c.env;
     const stub = rooms.get(rooms.idFromName(c.req.param("id")));
     await stub.updateYDoc(new Uint8Array(await c.req.arrayBuffer()));

     return c.json(null);
   });

   export default app;
   // The old class must stay exported as long as it has a binding
   export { YDurableObjects };
   ```

   The copy goes one way. Edits made in v2 are missing if you go back to v1.

   If the copy fails, the request fails too. Keep it that way: an error is better than an empty room that people start to edit.

4. Copy the rooms that nobody opens. Cloudflare does not list the names of rooms, so take them from your own data and call `copyRoom()` for each, for example in a protected route. The old rooms are billed while this runs, as v1 keeps a timer.

5. When **all** rooms are copied, remove the middleware, and the binding, the import and the export of v1. A new migration with `deleted_classes = ["YDurableObjects"]` deletes the old documents for good. Let the user decide when to deploy that.

## Check before production

- `npx wrangler dev` keeps its data in `.wrangler/state`. Write a document with the old code, start the new code on the same state, and open the room with a y-websocket client: the text must be there.
- Open a room that never existed. It must be empty and work.
