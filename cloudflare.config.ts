import { bindings, defineConfig, defineWorker, exports } from "cf/config";

import * as entrypoint from "./src/e2e" with { type: "cf-worker" };

// The bindings take the types of their classes from this definition
const worker = defineWorker({
  name: "yjs-workers",
  compatibilityDate: "2026-12-01",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  exports: {
    YDurableObjects: exports.durableObject({ storage: "sqlite" }),
    ImmediateYDurableObjects: exports.durableObject({ storage: "sqlite" }),
    CustomYDurableObjects: exports.durableObject({ storage: "sqlite" }),
    BareDurableObject: exports.durableObject({ storage: "sqlite" }),
    TracedYDurableObjects: exports.durableObject({ storage: "sqlite" }),
    // The backend that v2 refuses to run on
    KeyValueYDurableObjects: exports.durableObject({ storage: "legacy-kv" }),
    V1YDurableObjects: exports.durableObject({ storage: "legacy-kv" }),
  },
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      Y_DURABLE_OBJECTS: bindings.durableObject({
        worker,
        exportName: "YDurableObjects",
      }),
      IMMEDIATE: bindings.durableObject({
        worker,
        exportName: "ImmediateYDurableObjects",
      }),
      CUSTOM: bindings.durableObject({
        worker,
        exportName: "CustomYDurableObjects",
      }),
      BARE: bindings.durableObject({
        worker,
        exportName: "BareDurableObject",
      }),
      TRACED: bindings.durableObject({
        worker,
        exportName: "TracedYDurableObjects",
      }),
      KEY_VALUE: bindings.durableObject({
        worker,
        exportName: "KeyValueYDurableObjects",
      }),
      V1: bindings.durableObject({
        worker,
        exportName: "V1YDurableObjects",
      }),
    },
  },
});
