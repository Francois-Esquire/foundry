import type { Dirent } from "node:fs";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ignore from "ignore";
import {
  GENERATED_DIRS,
  isAnalysisInput,
  SOURCE_FILE,
} from "../wasm/input-policy";
import type { SpyglassConfig } from "../web/data/wire-types";

const CONFIG_DIR = ".foundry/spyglass";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const SKIPPED_DIRS = new Set([".git", ".foundry", ...GENERATED_DIRS]);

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

function assertRegularDirectory(fullPath: string, label: string): boolean {
  if (!existsSync(fullPath)) {
    return false;
  }
  const stat = lstatSync(fullPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(
      `Configuration directory ${label} must be a regular directory.`
    );
  }
  return true;
}

function rejectLegacyFoundryConfig(root: string): void {
  const legacyFoundryConfig = join(root, "foundry.config.json");
  if (!existsSync(legacyFoundryConfig)) {
    return;
  }
  const stat = lstatSync(legacyFoundryConfig);
  if (!stat.isFile()) {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(legacyFoundryConfig, "utf8")) as unknown;
  } catch {
    return;
  }
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    "semantics" in parsed
  ) {
    throw new Error(
      `Legacy "semantics" configuration in foundry.config.json is no longer supported. Move it to ${CONFIG_PATH}.`
    );
  }
}

function rejectLegacyConfiguration(root: string): void {
  assertRegularDirectory(join(root, ".foundry"), ".foundry");
  const configDir = join(root, CONFIG_DIR);
  if (assertRegularDirectory(configDir, CONFIG_DIR)) {
    const legacyFiles = readdirSync(configDir)
      .filter((name) => SOURCE_FILE.test(name))
      .sort();
    if (legacyFiles.length > 0) {
      throw new Error(
        `Executable configuration files in ${CONFIG_DIR}/ (${legacyFiles.join(", ")}) are no longer supported. Move your Spyglass configuration to static JSON at ${CONFIG_PATH}.`
      );
    }
  }
  rejectLegacyFoundryConfig(root);
}

function readConfig(root: string): SpyglassConfig | undefined {
  rejectLegacyConfiguration(root);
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
