---
"y-durableobjects": major
---

Rewrite the persistence on SQLite-backed Durable Objects, at the lowest cost.

A minute of typing with 300 edits writes 61 rows instead of 1,203, a room that nobody edits writes none, and a room with idle clients hibernates. See "Cost" and "Migrating from v1" in the README.

Breaking changes:

- The Durable Object class needs the SQLite storage backend (`new_sqlite_classes`). Documents that v1 saved in such a class are taken over. A class declared with `new_classes` cannot be converted, and throws an error that links to the migration guide.
- `updateYDoc()` takes a raw Yjs update, such as the result of `getYDoc()`, and has saved it when it resolves. Messages of the sync protocol, which v1 took, are refused with a `TypeError`.
- Edits are saved within `flushInterval`, 1000 ms by default, instead of at once. Pass `{ flushInterval: 0 }` as the third argument of the constructor for the old behavior.
- Removed the exported type `YTransactionStorage`. The protected field `storage` of `YDurableObjects` has another type without `getYDoc()`, `storeUpdate()` and `commit()`.
- The protected method `cleanup()` saves what is pending when nobody is connected. It no longer compacts the document.
- The protected method `unregisterWebSocket()` removes the awareness states of its connection only.
- The protected method `registerWebSocket()` is called for new connections only, not for those that are open when the Durable Object wakes up.
- `WSSharedDoc#update()` and `WSSharedDoc#notify()` take the connection as an optional second argument `origin`. `update()` throws if the message is malformed.
- The attachment of a WebSocket has a new field `awareness`. A subclass that replaces the attachment has to keep it.
- A malformed message closes the connection of its sender with code 1007. A document that cannot be saved closes all connections with code 1011 and restarts the Durable Object.
- The library uses the table `updates`.

Added:

- The constructor option `flushInterval` and the type `YDurableObjectsOptions`.
- `WSSharedDoc#removeAwareness()` removes the awareness states of a connection that has ended.
- The text message `ping` is answered with `pong` without waking the Durable Object.

Fixed:

- The awareness states of all clients disappeared when one of them disconnected.
- Replies to a sync request went to all clients, and edits back to their sender.
- Cursors were missing, or stayed forever, after hibernation.
- Documents of more than 128 KiB could not be saved.
- Updates that arrived before the ones they depend on were not saved.
- The server did not complete the closing handshake of a WebSocket.
