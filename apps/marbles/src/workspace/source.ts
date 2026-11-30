import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { globToRegExp } from "@foundry/lib/glob";

export const DEFAULT_SOURCE = "./.foundry/marbles";
const INDEX_FILES = [
  "index.ts",
  "index.mts",
  "index.cts",
  "index.tsx",
  "index.js",
  "index.mjs",
  "index.cjs",
  "index.jsx",
] as const;
const LEADING_DOT_SLASH = /^(?:\.\/)+/;
const MODULE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);
const DECLARATION_FILE = /\.d\.(?:ts|mts|cts)$/;

export const DATA_EXTENSIONS: ReadonlySet<string> = new Set([
  ".json",
  ".jsonc",
  ".toml",
  ".txt",
  ".yaml",
  ".yml",
]);

export function isModulePath(path: string): boolean {
  return MODULE_EXTENSIONS.has(extname(path));
}

export interface SourceFilesOptions {
  readonly helpers?: boolean;
}

export function sourceFiles(
  path: string,
  { helpers = false }: SourceFilesOptions = {}
): readonly string[] | undefined {
  const absolute = resolve(path);
  if (!existsSync(absolute)) {
    return undefined;
  }
  if (statSync(absolute).isFile()) {
    return [absolute];
  }
  const files: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (
        (!helpers && entry.name.startsWith("_")) ||
        entry.name.startsWith(".") ||
        entry.name === "node_modules"
      ) {
        continue;
      }
      const file = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(file);
      } else if (
        entry.isFile() &&
        MODULE_EXTENSIONS.has(extname(file)) &&
        !DECLARATION_FILE.test(file)
      ) {
        files.push(file);
      }
    }
  };
  visit(absolute);
  return files.sort();
}

export function isSourceDirectory(path: string): boolean {
  const absolute = resolve(path);
  return existsSync(absolute) && statSync(absolute).isDirectory();
}

export function sourceRoot(path: string): string {
  const absolute = resolve(path);
  const isDirectory = isSourceDirectory(absolute);
  const directory =
    isDirectory || !isModulePath(absolute) ? absolute : dirname(absolute);
  let ancestor = directory;
  while (dirname(ancestor) !== ancestor) {
    if (
      basename(ancestor) === "marbles" &&
      basename(dirname(ancestor)) === ".foundry"
    ) {
      return dirname(dirname(ancestor));
    }
    ancestor = dirname(ancestor);
  }
  return isDirectory ? absolute : dirname(absolute);
}

export function sourceIndexFile(path: string): string | undefined {
  const absolute = resolve(path);
  if (!isSourceDirectory(absolute)) {
    return undefined;
  }
  for (const name of INDEX_FILES) {
    const candidate = join(absolute, name);
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return undefined;
}

export interface SourceFilterOptions {
  readonly exclude?: readonly string[];
  readonly include?: readonly string[];
}

function normalizePattern(pattern: string): RegExp {
  const normalized = pattern
    .replaceAll("\\", "/")
    .replace(LEADING_DOT_SLASH, "");
  const glob = normalized.endsWith("/") ? `${normalized}**` : normalized;
  return globToRegExp(glob);
}

export function filterSourceFiles(
  baseDir: string,
  files: readonly string[],
  options: SourceFilterOptions = {}
): readonly string[] {
  const { exclude, include } = options;
  if (include === undefined && exclude === undefined) {
    return files;
  }
  const root = resolve(baseDir);
  const includeMatchers = include?.map(normalizePattern);
  const excludeMatchers = exclude?.map(normalizePattern);
  return files.filter((file) => {
    const rel = relative(root, resolve(file)).replaceAll("\\", "/");
    if (
      includeMatchers !== undefined &&
      !includeMatchers.some((pattern) => pattern.test(rel))
    ) {
      return false;
    }
    if (excludeMatchers?.some((pattern) => pattern.test(rel))) {
      return false;
    }
    return true;
  });
}

export function resolveSource(path: string, directory: string): string {
  const absolute = resolve(directory, path);
  const legacy = resolve(directory, "marbles.config.ts");
  return path === DEFAULT_SOURCE && !existsSync(absolute) && existsSync(legacy)
    ? legacy
    : absolute;
}
