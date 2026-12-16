---
"y-durableobjects": patch
---

Fix `yRoute()` when it is called more than once. All calls shared one Hono app, so requests to every route reached the Durable Object of the first call. Now each route reaches the Durable Object of its own selector.

If you mounted several routes before, their documents were saved in the namespace of the first one. Those routes now open their own namespace, so copy the documents that you want to keep.
