# Client recipes and types

- [Who is online](#who-is-online)
- [Hono RPC client](#hono-rpc-client)
- [Browser and Worker code in one project](#browser-and-worker-code-in-one-project)
- [`wrangler types` and `Cloudflare.Env`](#wrangler-types-and-cloudflareenv)

## Who is online

Every client already knows, through awareness. The room removes the state of a client when its connection ends. Nothing on the server is needed for this, no table, no timer and no message of your own.

```typescript
// src/presence.ts
import type { WebsocketProvider } from "y-websocket";

type User = { id: string; name: string };

export const join = (provider: WebsocketProvider, user: User) => {
  provider.awareness.setLocalStateField("user", user);
};

/** Calls back with the people online. Two tabs of one person count once. */
export const watchUsers = (
  { awareness }: WebsocketProvider,
  callback: (users: User[]) => void,
) => {
  const notify = () => {
    const users = new Map<string, User>();
    for (const { user } of awareness.getStates().values()) {
      const { id, name } = (user ?? {}) as Partial<User>;
      if (id !== undefined && name !== undefined) users.set(id, { id, name });
    }
    callback([...users.values()]);
  };
  awareness.on("change", notify);
  notify();

  return () => {
    awareness.off("change", notify);
  };
};
```

A client that never sets a state is invisible to the others, although it is connected. The states come from the clients, so do not use them for access control.

Do not send messages of your own over this WebSocket. `y-websocket` reads every message as binary data of its protocol.

## Hono RPC client

`AppType` is the type of the chained routes, as exported in `SKILL.md`. Export the result of `.route()`, not the `app` from before it: otherwise the client knows no routes.

```typescript
// src/rpc.ts
import { hc } from "hono/client";
import type { AppType } from "./index";

const client = hc<AppType>("http://localhost:8787");

export const readText = async (id: string): Promise<string> => {
  const res = await client.rooms[":id"].text.$get({ param: { id } });

  return res.text();
};

/** A plain WebSocket. An editor needs the provider of y-websocket instead. */
export const open = (id: string): WebSocket =>
  client.editor[":id"].$ws({ param: { id } });
```

## Browser and Worker code in one project

The library `DOM` and the Workers types declare the same globals in different ways. Give each side its own `tsconfig`, and run `tsc` for both.

```json
{
  "compilerOptions": {
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "lib": ["ESNext", "DOM", "DOM.Iterable"],
    "types": []
  },
  "include": ["src/client.ts"]
}
```

## `wrangler types` and `Cloudflare.Env`

`wrangler types` writes `worker-configuration.d.ts` with a global `Env` that holds your bindings. Use it instead of writing the bindings by hand:

```typescript
// src/index.ts
import { Hono } from "hono";
import { YDurableObjects, yRoute } from "y-durableobjects";

type AppEnv = { Bindings: Env };

export class Room extends YDurableObjects<AppEnv> {}

const app = new Hono<AppEnv>().route(
  "/editor",
  yRoute<AppEnv>((env) => env.ROOM),
);

export default app;
```

If `Cloudflare.Env` is empty nevertheless, `@cloudflare/workers-types` is installed as well and hides the generated types. Find out why with `npm why @cloudflare/workers-types` (or `pnpm why`), remove it, and install again without the old lock file and `node_modules`.
