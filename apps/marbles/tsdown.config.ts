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
  "events",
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
          stripInternal: true,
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

const PACKAGE_MANIFEST = JSON.parse(
  readFileSync(resolve(PACKAGE_ROOT, "package.json"), "utf8")
) as {
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const EXTERNAL_PACKAGES = [
  /^node:/,
  ...Object.keys({
    ...PACKAGE_MANIFEST.dependencies,
    ...PACKAGE_MANIFEST.peerDependencies,
  }).map((name) => new RegExp(`^${escapeRegex(name)}(?:/|$)`)),
];

const PORTABLE_VENDOR_PATH =
  /node_modules[/\\](?:effect|@ai-sdk[/\\]openai-compatible|@ai-sdk[/\\]provider-utils|croner|ignore|fast-check|pure-rand|eventsource-parser)[/\\]/;
const NODE_VENDOR_PATH = /node_modules[/\\](?!@noble[/\\]hashes[/\\])/;
const TUI_PATH = /apps[/\\]marbles[/\\]src[/\\](?:components|tui)[/\\]/;

const NAMED_ROOT_CHUNKS = new Set(["vendor", "vendor-node"]);
const NAMED_SUB_CHUNKS = new Set(["tui"]);

const SHARED = {
  clean: false,
  deps: {
    alwaysBundle: [WORKSPACE_PACKAGE],
    neverBundle: EXTERNAL_PACKAGES,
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
        cli: "./src/cli.ts",
        daemon: "./src/process/daemon-entry.ts",
        generation: "./src/process/generation.ts",
        index: "./src/authoring/index.ts",
        lib: "./src/entries/lib.ts",
        providers: "./src/authoring/providers.ts",
        sdk: "./src/entries/sdk.ts",
        "workers/cursor": "./src/host/local/cursor-worker.ts",
        ...providerEntries,
      },
      inputOptions: {
        preserveEntrySignatures: "allow-extension",
        resolve: {
          mainFields: ["module", "main"],
        },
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
        chunkFileNames: (chunk) => {
          if (NAMED_ROOT_CHUNKS.has(chunk.name)) {
            return "[name].js";
          }
          if (NAMED_SUB_CHUNKS.has(chunk.name)) {
            return "chunks/[name].js";
          }
          return "chunks/[name]-[hash].js";
        },
        codeSplitting: {
          groups: [
            {
              name: "vendor",
              priority: 50,
              test: PORTABLE_VENDOR_PATH,
            },
            {
              name: "vendor-node",
              priority: 40,
              test: NODE_VENDOR_PATH,
            },
            {
              includeDependenciesRecursively: false,
              name: "tui",
              priority: 30,
              test: TUI_PATH,
            },
          ],
        },
      },
      platform: "neutral",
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
        sdk: "./src/entries/sdk.ts",
        ...providerEntries,
      },
      outputOptions: {
        chunkFileNames: "chunks/[name]-[hash].d.ts",
      },
      tsconfig: dtsTsconfig,
    },
  ];
});
