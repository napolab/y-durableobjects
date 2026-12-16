---
name: reducing-y-durableobjects-cost
description: Use when the Cloudflare bill of a Worker with y-durableobjects matters - choosing flushInterval, rooms that do not hibernate, high "rows written" or duration, or before adding a timer, an alarm, a heartbeat, an online count, an audit log, a table or an index to a subclass of YDurableObjects.
---

# Reducing the cost of y-durableobjects

Two things cost money: **time in which a room cannot hibernate**, and **rows written**. Reading rows and sending messages cost next to nothing. v2 is built for this already, so most savings are lost in the subclass, not in the library.

v1 keeps a timer in every room and writes about 20 times the rows. If `npm ls y-durableobjects` prints 1.x, the upgrade is the saving: use the skill `migrating-y-durableobjects-to-v2`.

## In a subclass

**A room with a running `setInterval()` never hibernates** and is billed around the clock, also if nobody types. `new Awareness(doc)` of y-protocols starts one, so use `this.doc.awareness`. A `setTimeout()` keeps the room awake until it fires.

- **Show who or how many are online:** nothing on the server. Each client reads `provider.awareness.getStates()`, after it has called `setLocalStateField()` once. Recipe in `references/client.md` of the skill `using-y-durableobjects`.
- **Keep connections open:** nothing. y-websocket needs no heartbeat. Another client can send the text `ping`, which is answered without waking the room.
- **Do something for each connection:** override `fetch()` and call `super.fetch()`. It runs once for each new connection, and not when the room wakes up. `yRoute()` passes on the headers but **not the query**, so a middleware has to put the user in a header. Recipe in `references/server.md` of the skill `using-y-durableobjects`.
- **Do something for each edit:** one row for each edit undoes what the library saves. Derive it from the document, or write it together with other changes.
- **Do something later:** one alarm, set when something is due. An alarm that repeats wakes the room each time.
- **Store data of your own:** a table with `INTEGER PRIMARY KEY`, created on the first write. If the constructor creates it, every room pays 2 rows once, also if it never uses the table.

Rows written for a table of yours:

| Table                         | Rows for each `INSERT` |
| ----------------------------- | ---------------------: |
| `id INTEGER PRIMARY KEY`      |                      1 |
| The same with `AUTOINCREMENT` |                      2 |
| `id TEXT PRIMARY KEY`         |                      2 |
| Each additional index         |                     +1 |

`UPDATE` costs 1, and `DELETE` 1 for each row it deletes. A row costs the same whatever its size, so one row with a list is cheaper than a row for each item.

An index pays off only if queries would otherwise read more than 1,000 rows for each row that is inserted, because reading costs a thousandth of writing. For a log that is rarely queried, scan the table.

## `flushInterval`

The first edit after a pause is saved at once. Those after it are collected for up to `flushInterval` milliseconds, 1000 by default, and saved as one row. While edits wait, a timer keeps the room awake, which costs about as much as 1.5 rows per second.

| Situation                                                                                        | `flushInterval`                                                       |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| The user names a value                                                                           | That value. Mention the estimate below if the rooms are edited slowly |
| Edited more than once a second for most of the time, and losing a few more seconds is acceptable | 5000. It saves about a third, and more than that hardly anything      |
| No edit may ever be lost in a crash                                                              | 0, at one row for each edit                                           |
| Anything else, or you do not know how the rooms are edited                                       | The default. Tell the user what a longer one would change             |

A longer interval always writes fewer rows and risks more. Whether it also costs less depends on the timer: at one edit every 2 seconds, the default needs none, and 5000 has one running most of the time. By the prices, that makes 5000 the more expensive one there. This is an **estimate** from local measurements, not from a bill: see [references/cost-model.md](references/cost-model.md).

```typescript
// src/room.ts
import { YDurableObjects } from "y-durableobjects";

type Env = { Bindings: { ROOM: DurableObjectNamespace<Room> } };

export class Room extends YDurableObjects<Env> {
  constructor(state: DurableObjectState, env: Env["Bindings"]) {
    super(state, env, { flushInterval: 5000 });
  }
}
```

What waits is lost only if the room crashes **and** no client that has it reconnects. When the last client leaves, and when `updateYDoc()` resolves, everything is saved.

## If the bill is still high

- Duration: look for `setInterval`, `setTimeout`, and repeated alarms in the subclass.
- Rows written: look for writes in the constructor, for each edit or for each message, and for indexes and `TEXT PRIMARY KEY`. `sql.exec(...).rowsWritten` tells what a statement costs.
- A server that edits: several calls of `updateYDoc()` in a row write one row each. Merge the updates with `mergeUpdates()` of Yjs and call it once.
