import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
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
