import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: "./wrangler.toml",
      },
      miniflare: {
        // Vitest 5 imports node:inspector, which nodejs_compat only provides
        // by default from compatibility date 2026-01-29.
        compatibilityFlags: ["nodejs_compat", "enable_nodejs_inspector_module"],
      },
    }),
  ],
  test: {
    globals: true,
  },
});
