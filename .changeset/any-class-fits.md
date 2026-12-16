---
"y-durableobjects": patch
---

Fix the type of `yRoute()`. The selector accepts a namespace with a class in its type, such as `DurableObjectNamespace<YDurableObjects<Env>>` in the README. With current Workers types, `tsc` refused it with TS2322, so a cast was necessary.
