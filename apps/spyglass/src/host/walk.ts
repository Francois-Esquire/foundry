import type { Dirent } from "node:fs";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ignore from "ignore";
import type { SpyglassConfig } from "../web/data/wire-types";

const CONFIG_PATH = ".foundry/spyglass/config.json";
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const NAMED_INPUTS = new Set([".gitignore", "bun.lock", "pnpm-workspace.yaml"]);

const SKIPPED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  "storybook-static",
  ".foundry",
]);

function isAnalysisInput(name: string): boolean {
  return (
    SOURCE_FILE.test(name) || name.endsWith(".json") || NAMED_INPUTS.has(name)
  );
}

interface IgnoreLayer {
  matcher: ReturnType<typeof ignore>;
  prefix: string;
}

function testLayer(
  layer: IgnoreLayer,
  probe: string
): "ignored" | "unignored" | undefined {
  let local = probe;
  if (layer.prefix !== "") {
    if (!probe.startsWith(layer.prefix)) {
      return;
    }
    local = probe.slice(layer.prefix.length);
  }
  if (local === "") {
    return;
  }
  const result = layer.matcher.test(local);
  if (result.ignored) {
    return "ignored";
  }
  if (result.unignored) {
    return "unignored";
  }
}

function isIgnored(
  relPath: string,
  isDir: boolean,
  layers: readonly IgnoreLayer[]
): boolean {
  const probe = isDir ? `${relPath}/` : relPath;
  let ignored = false;
  for (const layer of layers) {
    const verdict = testLayer(layer, probe);
    if (verdict !== undefined) {
      ignored = verdict === "ignored";
    }
  }
  return ignored;
}

function readConfig(root: string): SpyglassConfig | undefined {
  const full = join(root, CONFIG_PATH);
  if (!existsSync(full)) {
    return;
  }
  const stat = lstatSync(full);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(
      `Configuration ${CONFIG_PATH} must be a regular JSON file.`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(full, "utf8"));
  } catch (error) {
    throw new Error(
      `Configuration ${CONFIG_PATH} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Configuration ${CONFIG_PATH} must be a JSON object.`);
  }
  return parsed as SpyglassConfig;
}

function addGitignoreLayer(
  absDir: string,
  relDir: string,
  entries: readonly Dirent[],
  parentLayers: readonly IgnoreLayer[],
  files: Record<string, string>
): readonly IgnoreLayer[] {
  const hasIgnore = entries.some(
    (entry) => entry.name === ".gitignore" && entry.isFile()
  );
  if (!hasIgnore) {
    return parentLayers;
  }
  try {
    const text = readFileSync(join(absDir, ".gitignore"), "utf8");
    files[relDir === "" ? ".gitignore" : `${relDir}/.gitignore`] = text;
    return [
      ...parentLayers,
      {
        matcher: ignore().add(text),
        prefix: relDir === "" ? "" : `${relDir}/`,
      },
    ];
  } catch {
    return parentLayers;
  }
}

function readSourceFile(abs: string): string | undefined {
  try {
    if (lstatSync(abs).size > MAX_FILE_BYTES) {
      return;
    }
    const bytes = readFileSync(abs);
    if (bytes.includes(0)) {
      return;
    }
    return bytes.toString("utf8");
  } catch {
    // Skip unreadable files.
  }
}

function listDirectory(absDir: string): Dirent[] | undefined {
  try {
    return readdirSync(absDir, { withFileTypes: true });
  } catch {
    // Skip unreadable directories.
  }
}

export interface WalkedWorkspace {
  config?: SpyglassConfig;
  files: Record<string, string>;
}

function walkEntry(
  entry: Dirent,
  absDir: string,
  relDir: string,
  layers: readonly IgnoreLayer[],
  files: Record<string, string>,
  visitDir: (
    abs: string,
    rel: string,
    nextLayers: readonly IgnoreLayer[]
  ) => void
): void {
  if (entry.isSymbolicLink() || entry.name === ".gitignore") {
    return;
  }
  const name = String(entry.name);
  const rel = relDir === "" ? name : `${relDir}/${name}`;
  const abs = join(absDir, name);

  if (entry.isDirectory()) {
    if (!(SKIPPED_DIRS.has(name) || isIgnored(rel, true, layers))) {
      visitDir(abs, rel, layers);
    }
    return;
  }
  if (
    !(entry.isFile() && isAnalysisInput(name)) ||
    isIgnored(rel, false, layers)
  ) {
    return;
  }
  const text = readSourceFile(abs);
  if (text !== undefined) {
    files[rel] = text;
  }
}

export function walkWorkspace(root: string): WalkedWorkspace {
  const files: Record<string, string> = {};
  const config = readConfig(root);

  const visit = (
    absDir: string,
    relDir: string,
    parentLayers: readonly IgnoreLayer[]
  ): void => {
    const entries = listDirectory(absDir);
    if (entries === undefined) {
      return;
    }
    const layers = addGitignoreLayer(
      absDir,
      relDir,
      entries,
      parentLayers,
      files
    );
    for (const entry of entries) {
      walkEntry(entry, absDir, relDir, layers, files, visit);
    }
  };

  visit(root, "", []);
  return config === undefined ? { files } : { config, files };
}
