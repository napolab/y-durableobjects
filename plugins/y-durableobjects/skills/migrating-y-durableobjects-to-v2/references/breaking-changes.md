# Breaking changes of v2

## Everyone

| v1                                             | v2                                                                          |
| ---------------------------------------------- | --------------------------------------------------------------------------- |
| Any storage backend                            | SQLite only, `new_sqlite_classes`                                           |
| `updateYDoc(message of the sync protocol)`     | `updateYDoc(update)`. It is saved when the promise resolves                 |
| Every edit is saved at once                    | Saved within `flushInterval`, 1000 ms by default                            |
| A malformed message breaks the room            | It closes the connection that sent it, with code 1007                       |
| -                                              | If saving fails, all connections close with code 1011 and the room restarts |
| Several `yRoute()` calls reach the first class | Each reaches the class of its own selector                                  |

If the Worker mounts `yRoute()` **more than once**, v1 saved the documents of all these routes in the namespace of the first one. In v2, the other routes open their own namespace, which is empty. Copy their documents from the first namespace.

## Clients other than y-websocket

- A client no longer receives its own edits back. It still receives its own awareness.
- The reply to a sync request goes only to the client that asked.
- The text message `ping` is answered with `pong`, without waking the room.

## Subclasses

- `this.storage` is another type, without `getYDoc()`, `storeUpdate()` and `commit()`. The type `YTransactionStorage` is gone. Change the document through `this.doc`, and keep your own data in `this.state.storage`.
- The table `updates` belongs to the library.
- `cleanup()` saves what is pending when nobody is connected. It no longer compacts the document.
- `registerWebSocket()` is called for new connections only, not for those that are open when the room wakes up.
- `unregisterWebSocket()` removes the awareness states of its own connection only.
- The attachment of a WebSocket has a new field `awareness`. If you replace the attachment, keep the field: `ws.serializeAttachment({ ...ws.deserializeAttachment(), yours })`.

## `WSSharedDoc`

- `update()` and `notify()` take the connection as an optional second argument.
- `update()` throws if the message is malformed.
- `removeAwareness()` is new. It removes the states of a connection that has ended.
