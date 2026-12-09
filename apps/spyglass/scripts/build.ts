import { execFileSync } from "node:child_process";
import { existsSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { build as bunBuild } from "bun";
import { build as buildTypes } from "tsdown";
import { build } from "vite";
import { dependencies } from "../package.json" with { type: "json" };

process.env.NODE_ENV = "production";

const root = resolve(import.meta.dirname, "..");
const dist = resolve(root, "dist");
const outdir = resolve(dist, "lib");
const wasmFile = resolve(dist, "wasm/spyglass_wasm.wasm");
const LIBRARY_ENTRY = "src/host/index.ts";
const CLI_ENTRY = "src/host/cli.ts";
const external = Object.keys(dependencies);
const WORKSPACE_PACKAGES = /^@foundry\//;

function ensureWasm(): void {
  if (existsSync(wasmFile) && process.env.TURBO_HASH !== undefined) {
    return;
  }
  execFileSync(process.execPath, [resolve(root, "scripts/build-wasm.ts")], {
    cwd: root,
    stdio: "inherit",
  });
}

async function bundle(): Promise<void> {
  const result = await bunBuild({
    entrypoints: [resolve(root, CLI_ENTRY), resolve(root, LIBRARY_ENTRY)],
    external,
    naming: { chunk: "chunk-[hash].[ext]", entry: "[name].[ext]" },
    outdir,
    splitting: true,
    target: "bun",
  });
  if (!result.success) {
    throw new AggregateError(result.logs, "Spyglass build failed.");
  }
  renameSync(join(outdir, "cli.js"), join(outdir, "spyglass.js"));
}

async function declare(): Promise<void> {
  await buildTypes({
    clean: false,
    config: false,
    cwd: root,
    deps: {
      alwaysBundle: [WORKSPACE_PACKAGES],
      onlyBundle: false,
    },
    dts: {
      dtsOnly: true,
    },
    entry: { index: resolve(root, LIBRARY_ENTRY) },
    fixedExtension: false,
    format: "esm",
    logLevel: "silent",
    outDir: outdir,
    tsconfig: resolve(root, "tsconfig.json"),
  });
}

ensureWasm();
rmSync(outdir, { force: true, recursive: true });
rmSync(resolve(dist, "web"), { force: true, recursive: true });
await bundle();
await declare();
await build({ configFile: resolve(root, "vite.config.ts") });
