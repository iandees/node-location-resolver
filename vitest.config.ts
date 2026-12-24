import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // The test runtime bundled with the pool trails the one wrangler deploys to.
      miniflare: { compatibilityDate: "2026-08-22", bindings: { API_TOKEN: "test-token" } },
    }),
  ],
});
