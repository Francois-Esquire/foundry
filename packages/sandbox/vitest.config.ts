import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          exclude: ["src/test/integration/**"],
          include: ["src/test/**/*.test.ts"],
          maxWorkers: process.env.CI ? 2 : undefined,
          name: "unit",
        },
      },
      {
        test: {
          globalSetup: ["src/test/setup.integration.ts"],
          include: ["src/test/integration/**/*.test.ts"],
          name: "integration",
        },
      },
    ],
  },
});
