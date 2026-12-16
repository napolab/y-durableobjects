import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "helpers/upgrade": "src/middleware/index.ts",
    v1: "src/v1.ts",
  },
  format: ["esm", "cjs"],
  platform: "neutral",
  sourcemap: true,
  dts: true,
  banner: {
    dts: '/// <reference types="@cloudflare/workers-types" />',
  },
  deps: {
    neverBundle: [/^cloudflare:/],
    // v1, by its real name. Bundling anything else by accident fails the build.
    onlyBundle: ["y-durableobjects"],
  },
  // Writes the entries above into package.json
  exports: true,
});
