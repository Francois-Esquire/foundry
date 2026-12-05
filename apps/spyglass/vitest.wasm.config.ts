import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    execArgv: ["--no-install"],
    include: ["test/wasm/**/*.test.ts"],
    testTimeout: 60_000,
  },
});
