import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: "./wrangler.toml",
      },
      miniflare: {
        // Runtime features the test tooling needs and the compatibility date in
        // wrangler.toml predates. They are on by default from the date given.
        compatibilityFlags: [
          "nodejs_compat",
          // Vitest 5 imports node:inspector (2026-01-29)
          "enable_nodejs_inspector_module",
          // mutator patches node:child_process through require()
          // (2026-03-17 and 2026-01-22)
          "enable_nodejs_child_process_module",
          "require_returns_default_export",
        ],
      },
    }),
  ],
  test: {
    globals: true,
  },
});
