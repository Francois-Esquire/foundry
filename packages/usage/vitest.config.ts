import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      exclude: ["src/**/*.d.ts", "src/**/index.ts"],
      include: ["src/**/*.ts"],
      provider: "v8",
      reporter: ["text", "html", "json-summary"],
    },
    globals: true,
    projects: [
      {
        extends: true,
        test: {
          exclude: ["src/test/integration/**"],
          include: ["src/test/**/*.test.ts"],
          name: "unit",
          setupFiles: ["src/test/helpers/setup.ts"],
        },
      },
      {
        extends: true,
        test: {
          include: ["src/test/integration/**/*.test.ts"],
          name: "integration",
          testTimeout: 60_000,
        },
      },
    ],
  },
});
