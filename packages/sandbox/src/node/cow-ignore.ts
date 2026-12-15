import { lstat } from "node:fs/promises";
import { join } from "node:path";
import ignore, { type Ignore } from "ignore";
import { SandboxError } from "../errors";
import { assertNotAborted } from "../sandbox-adapter";
import {
  openContainedFile,
  readContainedDirectory,
  readHandleBounded,
} from "./safe-fs";

const MAX_IGNORE_FILE_BYTES = 1024 * 1024;
const SKIP_SCAN_DIRS: ReadonlySet<string> = new Set([".git"]);
const utf8Decoder = new TextDecoder();

export interface IgnoreScope {
  readonly base: string;
  readonly matcher: Ignore;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function isGitMetadataPath(rel: string): boolean {
  return (
    rel === ".git" ||
    rel.startsWith(".git/") ||
    rel.endsWith("/.git") ||
    rel.includes("/.git/")
  );
}

async function readContainedIgnoreText(
  root: string,
  relPath: string,
  signal?: AbortSignal
): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof openContainedFile>>;
  try {
    handle = await openContainedFile(root, relPath);
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) {
      return undefined;
    }
    throw error;
  }
  try {
    const bytes = await readHandleBounded(handle, {
      cancelMessage: "copy-on-write staging was cancelled",
      maxBytes: MAX_IGNORE_FILE_BYTES,
      onLimitExceeded: (size) =>
        new SandboxError(
          "invalid_contract",
          `ignore file ${JSON.stringify(relPath)} (${String(size)} bytes) exceeds limit (${String(MAX_IGNORE_FILE_BYTES)} bytes)`
        ),
      ...(signal === undefined ? {} : { signal }),
    });
    return utf8Decoder.decode(bytes);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readGitignoreAt(
  sourceRoot: string,
  relDir: string,
  signal?: AbortSignal
): Promise<Ignore | undefined> {
  const relPath = relDir === "" ? ".gitignore" : `${relDir}/.gitignore`;
  const content = await readContainedIgnoreText(sourceRoot, relPath, signal);
  return content === undefined ? undefined : ignore().add(content);
}

async function readGitInfoExclude(
  sourceRoot: string,
  signal?: AbortSignal
): Promise<string | undefined> {
  let gitStat: Awaited<ReturnType<typeof lstat>>;
  try {
    gitStat = await lstat(join(sourceRoot, ".git"));
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
  if (gitStat.isFile()) {
    return undefined;
  }
  return await readContainedIgnoreText(sourceRoot, ".git/info/exclude", signal);
}

export async function readRootIgnoreScopes(
  sourceRoot: string,
  signal?: AbortSignal
): Promise<readonly IgnoreScope[]> {
  const scopes: IgnoreScope[] = [];
  const infoExclude = await readGitInfoExclude(sourceRoot, signal);
  if (infoExclude !== undefined) {
    scopes.push({ base: "", matcher: ignore().add(infoExclude) });
  }
  const rootGitignore = await readGitignoreAt(sourceRoot, "", signal);
  if (rootGitignore !== undefined) {
    scopes.push({ base: "", matcher: rootGitignore });
  }
  return scopes;
}

export async function hasAnyGitignore(
  sourceRoot: string,
  signal?: AbortSignal
): Promise<boolean> {
  const stack: string[] = [sourceRoot];
  while (stack.length > 0) {
    assertNotAborted(signal, "copy-on-write staging was cancelled");
    const dir = stack.pop();
    if (dir === undefined) {
      continue;
    }
    const entries = await readContainedDirectory(sourceRoot, dir);
    for (const entry of entries) {
      if (entry.name === ".gitignore") {
        return true;
      }
      if (entry.isDirectory() && !SKIP_SCAN_DIRS.has(entry.name)) {
        stack.push(join(dir, entry.name));
      }
    }
  }
  return false;
}

function scopedIgnorePath(base: string, rel: string): string | null {
  if (base === "") {
    return rel;
  }
  const prefix = `${base}/`;
  return rel.startsWith(prefix) ? rel.slice(prefix.length) : null;
}

function isGitignoredRel(
  scopes: readonly IgnoreScope[],
  rel: string,
  isDirectory: boolean
): boolean {
  if (isGitMetadataPath(rel)) {
    return false;
  }
  let verdict = false;
  for (const scope of scopes) {
    const scoped = scopedIgnorePath(scope.base, rel);
    if (scoped === null || scoped === "") {
      continue;
    }
    const result = scope.matcher.test(isDirectory ? `${scoped}/` : scoped);
    if (result.ignored) {
      verdict = true;
    } else if (result.unignored) {
      verdict = false;
    }
  }
  return verdict;
}

export function shouldSkipFilteredEntry(
  rel: string,
  isDir: boolean,
  isExcluded: (relativePath: string) => boolean,
  respectGitignore: boolean,
  scopes: readonly IgnoreScope[]
): boolean {
  if (isExcluded(rel)) {
    return true;
  }
  return (
    respectGitignore && scopes.length > 0 && isGitignoredRel(scopes, rel, isDir)
  );
}

export async function resolveChildScopes(
  sourceRoot: string,
  rel: string,
  scopes: readonly IgnoreScope[],
  applyGitignore: boolean,
  discoveredScopes: IgnoreScope[],
  signal?: AbortSignal
): Promise<readonly IgnoreScope[]> {
  if (!applyGitignore) {
    return scopes;
  }
  const nested = await readGitignoreAt(sourceRoot, rel, signal);
  if (nested === undefined) {
    return scopes;
  }
  const addedScope: IgnoreScope = { base: rel, matcher: nested };
  discoveredScopes.push(addedScope);
  return [...scopes, addedScope];
}

export function matchesIncludePrefixes(
  rel: string,
  prefixes: readonly string[] | undefined
): boolean {
  if (prefixes === undefined || prefixes.length === 0) {
    return true;
  }
  return prefixes.some(
    (prefix) => rel === prefix || rel.startsWith(`${prefix}/`)
  );
}

export function couldMatchIncludePrefixes(
  dirRel: string,
  prefixes: readonly string[] | undefined
): boolean {
  if (prefixes === undefined || prefixes.length === 0) {
    return true;
  }
  return prefixes.some(
    (prefix) =>
      dirRel === prefix ||
      dirRel.startsWith(`${prefix}/`) ||
      prefix.startsWith(`${dirRel}/`)
  );
}

export function isManifestPathExcluded(
  rel: string,
  isExcluded: (relativePath: string, isDir: boolean) => boolean
): boolean {
  const parts = rel.split("/");
  for (let i = 0; i < parts.length - 1; i += 1) {
    const dirRel = parts.slice(0, i + 1).join("/");
    if (isExcluded(dirRel, true)) {
      return true;
    }
  }
  return isExcluded(rel, false);
}
