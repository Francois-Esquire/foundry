import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      exclude: ["**/*.test.ts", "**/*.d.ts", "dist/**"],
      include: ["src/**/*.ts"],
      provider: "v8",
      reporter: ["text", "html"],
    },
    projects: [
      {
        extends: true,
        test: {
          exclude: [
            "src/test/pi-runtime.test.ts",
            "src/test/**/*.integration.test.ts",
          ],
          include: ["src/test/**/*.test.ts"],
          name: "unit",
        },
      },
      {
        extends: true,
        test: {
          include: ["src/test/**/*.integration.test.ts"],
          name: "integration",
        },
      },
      {
        extends: true,
        test: { include: ["src/test/pi-runtime.test.ts"], name: "pi" },
      },
    ],
  },
});
