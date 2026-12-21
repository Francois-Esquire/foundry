import { resolve } from "node:path";

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: [
      ["@foundry.sh/marbles", "src/authoring/index.ts"],
      ["@foundry.sh/marbles/lib", "src/entries/lib.ts"],
      ["@foundry.sh/marbles/providers", "src/authoring/providers.ts"],
      ...[
        "antigravity",
        "claude-code",
        "codex",
        "cursor",
        "gateway",
        "hermes",
        "opencode",
        "pi",
        "vercel",
      ].map(
        (name) =>
          [
            `@foundry.sh/marbles/providers/${name}`,
            `src/providers/${name}.ts`,
          ] as const
      ),
    ]
      .map(([name, file]) => ({
        find: new RegExp(`^${name.replaceAll(".", "\\.")}$`),
        replacement: resolve(import.meta.dirname, file),
      }))
      .concat({
        find: /^~\//,
        replacement: `${resolve(import.meta.dirname, "src")}/`,
      }),
  },
  test: {
    execArgv: ["--no-install"],
    globalSetup: ["test/setup.global.ts"],
    projects: [
      {
        extends: true,
        test: {
          exclude: ["test/**/*.integration.test.ts", "test/package*.test.ts"],
          include: ["test/**/*.test.{ts,tsx}"],
          name: "unit",
        },
      },
      {
        extends: true,
        test: {
          exclude: [],
          hookTimeout: 240_000,
          include: ["test/**/*.integration.test.ts"],
          name: "integration",
          testTimeout: 240_000,
        },
      },
      {
        extends: true,
        test: {
          exclude: [],
          include: ["test/stories.test.ts"],
          name: "stories",
        },
      },
      {
        extends: true,
        test: {
          exclude: [],
          include: ["test/package*.test.ts"],
          name: "package",
        },
      },
    ],
    setupFiles: ["test/setup.ts"],
  },
});
