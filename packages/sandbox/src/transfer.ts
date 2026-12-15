import { globToRegExp as compileLinearGlob } from "@foundry/lib/glob";
import { SandboxError } from "./errors";
import { assertNotAborted } from "./sandbox-adapter";

export const DEFAULT_TRANSFER_CONCURRENCY = 16;

export interface SandboxCopyInOptions {
  readonly concurrency?: number;
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly signal?: AbortSignal;
}

export interface SandboxCopyOutOptions {
  readonly concurrency?: number;
  readonly exclude?: readonly string[];
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly signal?: AbortSignal;
}

export type CopyOnWriteStrategy = "clonefile" | "reflink" | "copy";

export interface CopyOnWriteStageOptions {
  readonly exclude?: readonly string[];
  readonly respectGitignore?: boolean;
  readonly signal?: AbortSignal;
  readonly stagingRoot?: string;
}

export interface CopyOnWriteDiffOptions {
  readonly exclude?: readonly string[];
  readonly include?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface CopyOnWriteExtractOptions {
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly signal?: AbortSignal;
}

export interface CopyOnWriteDiff {
  readonly added: readonly string[];
  readonly deleted: readonly string[];
  extract(
    options?: CopyOnWriteExtractOptions
  ): Promise<Readonly<Record<string, Uint8Array>>>;
  readonly modified: readonly string[];
  read(relativePath: string): Promise<Uint8Array>;
}

export interface StagedCopyOnWrite {
  diff(options?: CopyOnWriteDiffOptions): Promise<CopyOnWriteDiff>;
  dispose(): Promise<void>;
  readonly path: string;
  readonly source: string;
  readonly strategy: CopyOnWriteStrategy;
}

const MULTI_STARS = /\*{3,}/g;
const MULTI_GLOBSTAR_SLASH = /(?:\*\*\/)+/g;
const DUPLICATE_GLOBSTAR = /\*\*\/\*\*/g;
const LEADING_SLASHES = /^\/+/;
const TRAILING_SLASHES = /\/+$/;

function normalizeConcurrency(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_TRANSFER_CONCURRENCY;
  }
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new SandboxError(
      "invalid_contract",
      "transfer concurrency must be a positive integer",
      { details: { concurrency: value } }
    );
  }
  return value;
}

export function assertPositiveLimit(
  name: string,
  value: number | undefined
): void {
  if (value === undefined) {
    return;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new SandboxError(
      "invalid_contract",
      `${name} must be a non-negative integer`,
      { details: { [name]: value } }
    );
  }
}

export function assertSafeRelativePath(relativePath: string): string {
  if (relativePath.includes("\0") || relativePath.length === 0) {
    throw new SandboxError(
      "invalid_contract",
      `invalid relative path: ${JSON.stringify(relativePath)}`
    );
  }
  const normalized = relativePath
    .replaceAll("\\", "/")
    .replace(LEADING_SLASHES, "")
    .replace(TRAILING_SLASHES, "");
  if (
    relativePath.startsWith("/") ||
    relativePath.startsWith("\\") ||
    normalized.length === 0 ||
    normalized
      .split("/")
      .some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new SandboxError(
      "invalid_contract",
      `path must be relative and stay within the root: ${JSON.stringify(relativePath)}`
    );
  }
  return normalized;
}

function globToRegExp(pattern: string): RegExp {
  const collapsed = pattern
    .replace(MULTI_STARS, "**")
    .replace(MULTI_GLOBSTAR_SLASH, "**/")
    .replace(DUPLICATE_GLOBSTAR, "**");
  return compileLinearGlob(collapsed);
}

export function compileExclusions(
  patterns: readonly string[] | undefined
): (relativePath: string) => boolean {
  if (patterns === undefined || patterns.length === 0) {
    return () => false;
  }
  const matchers = patterns
    .map((raw) =>
      raw
        .replaceAll("\\", "/")
        .replace(LEADING_SLASHES, "")
        .replace(TRAILING_SLASHES, "")
    )
    .filter((pattern) => pattern.length > 0)
    .map((pattern) => {
      const hasSlash = pattern.includes("/");
      const hasWildcard =
        pattern.includes("*") || pattern.includes("?") || pattern.includes("{");
      if (!(hasSlash || hasWildcard)) {
        return (relativePath: string) =>
          relativePath.split("/").includes(pattern);
      }
      if (!hasSlash) {
        const regex = globToRegExp(pattern);
        return (relativePath: string) =>
          relativePath.split("/").some((segment) => regex.test(segment));
      }
      const exact = globToRegExp(pattern);
      const prefix = globToRegExp(`${pattern}/**`);
      return (relativePath: string) =>
        exact.test(relativePath) || prefix.test(relativePath);
    });
  return (relativePath: string) => {
    const clean = relativePath
      .replaceAll("\\", "/")
      .replace(LEADING_SLASHES, "")
      .replace(TRAILING_SLASHES, "");
    return matchers.some((match) => match(clean));
  };
}

export async function runBoundedPool<T>(
  items: readonly T[],
  options: {
    readonly concurrency?: number;
    readonly signal?: AbortSignal;
  },
  worker: (item: T) => Promise<void>
): Promise<void> {
  const concurrency = Math.min(
    normalizeConcurrency(options.concurrency),
    Math.max(1, items.length)
  );
  assertNotAborted(options.signal, "sandbox file transfer was cancelled");
  let nextIndex = 0;
  let firstError: unknown;
  let hasError = false;

  const runWorker = async (): Promise<void> => {
    while (!hasError) {
      if (options.signal?.aborted === true) {
        hasError = true;
        firstError = new SandboxError(
          "cancelled",
          "sandbox file transfer was cancelled"
        );
        return;
      }
      const index = nextIndex;
      if (index >= items.length) {
        return;
      }
      nextIndex += 1;
      const item = items[index];
      if (item === undefined) {
        return;
      }
      try {
        await worker(item);
      } catch (error: unknown) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  if (hasError) {
    throw firstError;
  }
}

export function prepareCopyInEntries(
  files: Readonly<Record<string, string | Uint8Array>>,
  toBytes: (content: string | Uint8Array) => Uint8Array,
  options?: SandboxCopyInOptions
): readonly (readonly [string, Uint8Array])[] {
  assertPositiveLimit("maxFiles", options?.maxFiles);
  assertPositiveLimit("maxBytes", options?.maxBytes);
  assertNotAborted(options?.signal, "sandbox copyIn was cancelled");
  const rawEntries = Object.entries(files);
  if (options?.maxFiles !== undefined && rawEntries.length > options.maxFiles) {
    throw new SandboxError(
      "invalid_contract",
      `copyIn file count (${String(rawEntries.length)}) exceeds maxFiles limit (${String(options.maxFiles)})`,
      { details: { count: rawEntries.length, maxFiles: options.maxFiles } }
    );
  }
  let totalBytes = 0;
  const encoded: (readonly [string, Uint8Array])[] = [];
  for (const [path, content] of rawEntries) {
    const bytes = toBytes(content);
    totalBytes += bytes.byteLength;
    if (options?.maxBytes !== undefined && totalBytes > options.maxBytes) {
      throw new SandboxError(
        "invalid_contract",
        `copyIn payload size (${String(totalBytes)} bytes) exceeds maxBytes limit (${String(options.maxBytes)})`,
        { details: { maxBytes: options.maxBytes, totalBytes } }
      );
    }
    encoded.push([path, bytes]);
  }
  return encoded;
}

export async function collectCopyOutPaths(
  root: string,
  listDirectory: (
    directory: string
  ) => Promise<readonly { readonly path: string; readonly type: string }[]>,
  options?: SandboxCopyOutOptions
): Promise<readonly string[]> {
  const isExcluded = compileExclusions(options?.exclude);
  const prefix = root === "/" ? "/" : `${root}/`;
  const files: string[] = [];
  const pending: string[] = [root];

  const record = (entry: {
    readonly path: string;
    readonly type: string;
  }): void => {
    const rel = entry.path.startsWith(prefix)
      ? entry.path.slice(prefix.length)
      : entry.path;
    if (isExcluded(rel)) {
      return;
    }
    if (entry.type === "directory") {
      pending.push(entry.path);
      return;
    }
    if (entry.type !== "file") {
      return;
    }
    files.push(entry.path);
    if (options?.maxFiles !== undefined && files.length > options.maxFiles) {
      throw new SandboxError(
        "invalid_contract",
        `copyOut file count exceeds maxFiles limit (${String(options.maxFiles)})`,
        { details: { maxFiles: options.maxFiles } }
      );
    }
  };

  while (pending.length > 0) {
    assertNotAborted(options?.signal, "sandbox copyOut was cancelled");
    const directory = pending.pop();
    if (directory === undefined) {
      continue;
    }
    for (const entry of await listDirectory(directory)) {
      record(entry);
    }
  }
  return files;
}
