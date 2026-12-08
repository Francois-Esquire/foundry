import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      exclude: ["src/test/**", "**/*.d.ts", "dist/**"],
      include: ["src/**/*.ts"],
      provider: "v8",
      reporter: ["text", "html"],
    },
    projects: [
      {
        test: {
          exclude: ["src/test/**/*.integration.test.ts"],
          include: ["src/test/**/*.test.ts"],
          name: "unit",
        },
      },
      {
        test: {
          include: ["src/test/**/*.integration.test.ts"],
          name: "integration",
        },
      },
    ],
  },
});
