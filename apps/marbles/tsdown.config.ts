import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "tsdown";
import { BUILTIN_PROVIDER_EXPORTS } from "./src/lib/providers/builtins.ts";

const PACKAGE_ROOT = import.meta.dirname;
const DTS_CACHE_DIR = resolve(PACKAGE_ROOT, ".cache");
const DTS_TSCONFIG = resolve(DTS_CACHE_DIR, "tsconfig.dts.json");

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
  const manifestPath = resolve(
    PACKAGE_ROOT,
    `../../packages/${name}/package.json`
  );
  const { exports } = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    exports: PackageExports;
  };
  const rootFromCache = `../../../packages/${name}`;
  return Object.entries(exports).flatMap(([subpath, target]) => {
    const file = typeof target === "string" ? target : target.import;
    return file?.endsWith(".ts")
      ? [
          [
            `@foundry/${name}${subpath.slice(1)}`,
            [`${rootFromCache}/${file.slice("./".length, -".ts".length)}`],
          ],
        ]
      : [];
  });
}

const PROVIDERS = Object.keys(BUILTIN_PROVIDER_EXPORTS);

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

function writeDtsTsconfig(): string {
  const paths = Object.fromEntries([
    ["~/*", ["../src/*"]],
    ["@foundry.sh/marbles/lib", ["../src/entries/lib.ts"]],
    ...Object.entries(selfImports).map(([name, file]) => [
      name,
      [`../${file.slice("./".length)}`],
    ]),
    ...INTERNAL.flatMap(exportPaths),
  ]);

  mkdirSync(DTS_CACHE_DIR, { recursive: true });
  writeFileSync(
    DTS_TSCONFIG,
    `${JSON.stringify(
      {
        compilerOptions: {
          incremental: false,
          paths,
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
  return DTS_TSCONFIG;
}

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

export default defineConfig(() => {
  const dtsTsconfig = writeDtsTsconfig();

  return [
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
        "cursor-worker": "./src/host/local/cursor-worker.ts",
        daemon: "./src/process/daemon-entry.ts",
        generation: "./src/process/generation.ts",
        ...providerEntries,
      },
      onSuccess: () => {
        cpSync(
          resolve(PACKAGE_ROOT, "src/database/migrations"),
          resolve(PACKAGE_ROOT, "dist/migrations"),
          {
            filter: (src) => !src.endsWith("bundled.ts"),
            recursive: true,
          }
        );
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
        tsconfig: dtsTsconfig,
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
      tsconfig: dtsTsconfig,
    },
  ];
});
