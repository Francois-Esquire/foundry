import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globalSetup: ["test/setup.electron.ts"],
    include: ["test/integration/**/*.test.ts"],
  },
});
