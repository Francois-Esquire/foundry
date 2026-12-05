import { wgslVitePlugin } from "@vgpu/wgsl/loader-vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [wgslVitePlugin()],
  test: {
    exclude: ["test/fixtures/**", "test/package.test.ts", "src/web/islands/**"],
    execArgv: ["--no-install"],
    hookTimeout: 120_000,
    include: [
      "test/host/**/*.test.ts",
      "test/scan/**/*.test.ts",
      "test/wasm/**/*.test.ts",
      "test/web/**/*.test.ts",
    ],
    testTimeout: 30_000,
  },
});
