import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { defineConfig } from "tsdown";

const INTERNAL = [
  "agents",
  "artifacts",
  "authorization",
  "core",
  "lib",
  "models",
  "prompts",
  "queue",
  "sandbox",
  "scheduling",
  "tasks",
  "usage",
  "workflows",
  "workspaces",
];

type PackageExports = Record<string, string | { import?: string }>;

function exportPaths(name: string): [string, string[]][] {
  const root = `../../../packages/${name}`;
  const { exports } = JSON.parse(
    readFileSync(`../../packages/${name}/package.json`, "utf8")
  ) as { exports: PackageExports };
  return Object.entries(exports).flatMap(([subpath, target]) => {
    const file = typeof target === "string" ? target : target.import;
    return file?.endsWith(".ts")
      ? [
          [
            `@foundry/${name}${subpath.slice(1)}`,
            [`${root}/${file.slice("./".length, -".ts".length)}`],
          ],
        ]
      : [];
  });
}

const PROVIDERS = ["claude-code", "codex", "gateway", "pi", "vercel"];

const providerEntries = Object.fromEntries(
  PROVIDERS.map((name) => [`providers/${name}`, `./src/providers/${name}.ts`])
);

const selfImports: Record<string, string> = {
  "@foundry.sh/marbles": "./src/authoring/index.ts",
  "@foundry.sh/marbles/providers": "./src/authoring/providers.ts",
  ...Object.fromEntries(
    PROVIDERS.map((name) => [
      `@foundry.sh/marbles/providers/${name}`,
      `./src/providers/${name}.ts`,
    ])
  ),
};

const dtsPaths = Object.fromEntries([
  ["~/*", ["../src/*"]],
  ["@foundry.sh/marbles/lib", ["../src/entries/lib.ts"]],
  ...Object.entries(selfImports).map(([name, file]) => [name, [`.${file}`]]),
  ...INTERNAL.flatMap(exportPaths),
]);

const DTS_TSCONFIG = ".cache/tsconfig.dts.json";
mkdirSync(".cache", { recursive: true });
writeFileSync(
  DTS_TSCONFIG,
  `${JSON.stringify(
    {
      compilerOptions: {
        paths: dtsPaths,
      },
      extends: "../tsconfig.json",
      include: [
        "../src/**/*",
        ...INTERNAL.map((name) => `../../../packages/${name}/src/**/*`),
      ],
    },
    null,
    2
  )}\n`
);

const WORKSPACE_PACKAGE = /^@foundry(?:\.sh)?\//;
const EXTERNAL_PACKAGE = /^(?!@foundry(?:\.sh)?\/)[^./~]/;

const SHARED = {
  clean: false,
  deps: {
    alwaysBundle: [WORKSPACE_PACKAGE],
    neverBundle: [EXTERNAL_PACKAGE],
    onlyBundle: false as const,
  },
  fixedExtension: false,
  format: ["esm"] as ["esm"],
  sourcemap: true,
  target: "esnext" as const,
};

export default defineConfig([
  {
    ...SHARED,
    alias: selfImports,
    dts: false,
    entry: {
      index: "./src/authoring/index.ts",
      lib: "./src/entries/lib.ts",
      providers: "./src/authoring/providers.ts",
    },
    outputOptions: {
      chunkFileNames: "portable-[hash].js",
    },
    platform: "neutral",
  },
  {
    ...SHARED,
    alias: selfImports,
    dts: false,
    entry: {
      cli: "./src/cli.ts",
      daemon: "./src/process/daemon-entry.ts",
      generation: "./src/process/generation.ts",
      ...providerEntries,
    },
    onSuccess: () => {
      cpSync("src/database/migrations", "dist/migrations", {
        filter: (src) => !src.endsWith("bundled.ts"),
        recursive: true,
      });
    },
    outputOptions: {
      chunkFileNames: "node-[hash].js",
    },
    platform: "node",
  },
  {
    ...SHARED,
    banner: {
      dts: '/// <reference types="node" />',
    },
    dts: {
      dtsOnly: true,
      tsconfig: DTS_TSCONFIG,
    },
    entry: {
      cli: "./src/cli.ts",
      daemon: "./src/process/daemon-entry.ts",
      generation: "./src/process/generation.ts",
      index: "./src/authoring/index.ts",
      lib: "./src/entries/lib.ts",
      providers: "./src/authoring/providers.ts",
      ...providerEntries,
    },
    tsconfig: DTS_TSCONFIG,
  },
]);
