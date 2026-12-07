import { stripBunNodeShim } from "@foundry/lib/testing";
import { wgslVitePlugin } from "@vgpu/wgsl/loader-vite";
import { defineConfig } from "vitest/config";

stripBunNodeShim();

export default defineConfig({
  plugins: [wgslVitePlugin()],
  test: {
    coverage: {
      exclude: ["**/*.test.ts", "**/*.d.ts", "dist/**", "src/web/islands/**"],
      include: ["src/**/*.{ts,tsx}"],
      provider: "v8",
      reporter: ["text", "html"],
    },
    execArgv: ["--no-install"],
    projects: [
      {
        extends: true,
        test: {
          exclude: [
            "test/fixtures/**",
            "test/package.test.ts",
            "src/web/islands/**",
          ],
          hookTimeout: 120_000,
          include: [
            "test/host/**/*.test.ts",
            "test/scan/**/*.test.ts",
            "test/wasm/**/*.test.ts",
            "test/web/**/*.test.ts",
          ],
          name: "unit",
          testTimeout: 30_000,
        },
      },
      {
        test: {
          execArgv: ["--no-install"],
          globalSetup: ["./test/browser/helpers/setup-chromium.ts"],
          hookTimeout: 120_000,
          include: ["test/browser/**/*.test.ts"],
          name: "browser",
          server: { deps: { inline: ["zod"] } },
          testTimeout: 180_000,
        },
      },
      {
        extends: true,
        test: {
          exclude: [],
          hookTimeout: 120_000,
          include: ["test/package.test.ts"],
          name: "package",
          testTimeout: 30_000,
        },
      },
    ],
  },
});
