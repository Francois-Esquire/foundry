import type { GitHubRepositoryRequest } from "./github-request";
import { gitBlobSha } from "./sha1";
import type {
  GitHubRepositorySource,
  RepositoryAcquisition,
  RepositoryAcquisitionLimitation,
  RepositoryAcquisitionLimits,
  RepositoryAcquisitionOmissions,
} from "./types";
import {
  GIT_SHA,
  GITHUB_OWNER,
  GITHUB_REPO,
  githubRepositoryRoot,
  refKindOf,
} from "./types";

export interface GitHubAcquisitionLimits extends RepositoryAcquisitionLimits {
  maxScopeDepth: number;
}

export const PROVISIONAL_GITHUB_LIMITS: Readonly<GitHubAcquisitionLimits> = {
  concurrency: 6,
  maxFileBytes: 1_000_000,
  maxFiles: 5000,
  maxScopeDepth: 16,
  maxTotalBytes: 50_000_000,
  maxTreeEntries: 100_000,
};

export type RepositoryAcquisitionProgress =
  | { phase: "resolve"; stage: "start" | "end" }
  | { entries?: number; phase: "list"; stage: "start" | "end" }
  | {
      bytes: number;
      done: number;
      files: number;
      phase: "download";
      stage: "start" | "progress" | "end";
    };

export interface GitHubLoadOptions {
  readonly fetch?: typeof fetch;
  readonly limits?: Partial<GitHubAcquisitionLimits>;
  readonly onProgress?: (progress: RepositoryAcquisitionProgress) => void;
  readonly readGeneratedJavaScript?: boolean;
  readonly signal?: AbortSignal;
}

export interface LoadedGitHubRepository {
  acquisition: RepositoryAcquisition;
  files: Record<string, string>;
  repository: GitHubRepositorySource;
  root: string;
  timing: { downloadMs: number; listMs: number; resolveMs: number };
}

export type RepositoryAcquisitionErrorCode =
  | "collision"
  | "http-error"
  | "integrity"
  | "limit-exceeded"
  | "malformed-response"
  | "missing-file"
  | "network"
  | "not-found-or-private"
  | "private-repository"
  | "rate-limited"
  | "ref-not-found"
  | "scope-not-found"
  | "truncated-listing"
  | "unexpected-origin"
  | "unsafe-path";

export class RepositoryAcquisitionError extends Error {
  readonly code: RepositoryAcquisitionErrorCode;
  readonly resetAt: Date | undefined;
  readonly status: number | undefined;

  constructor(
    code: RepositoryAcquisitionErrorCode,
    message: string,
    details: { cause?: unknown; resetAt?: Date; status?: number } = {}
  ) {
    super(
      message,
      details.cause === undefined ? undefined : { cause: details.cause }
    );
    this.name = "RepositoryAcquisitionError";
    this.code = code;
    this.resetAt = details.resetAt;
    this.status = details.status;
  }
}

const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
const SYMLINK_MODE = "120000";
const GITLINK_MODE = "160000";
const DRIVE_SEGMENT = /^[A-Za-z]:/;
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const JAVASCRIPT_FILE = /\.(?:js|jsx|mjs|cjs)$/;
const NAMED_INPUTS = new Set([".gitignore", "bun.lock", "pnpm-workspace.yaml"]);
const GENERATED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  "storybook-static",
]);

export function isAnalysisInput(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    SOURCE_FILE.test(name) || name.endsWith(".json") || NAMED_INPUTS.has(name)
  );
}

function isGeneratedModule(path: string): boolean {
  return (
    JAVASCRIPT_FILE.test(path) &&
    path.split("/").some((segment) => GENERATED_DIRS.has(segment))
  );
}

function pathProblems(path: string): string[] {
  if (path === "") {
    return ["an empty path"];
  }
  const problems: string[] = [];
  if (path.includes("\0")) {
    problems.push(`${JSON.stringify(path)} contains NUL`);
  }
  if (path.includes("\\")) {
    problems.push(
      `${JSON.stringify(path)} contains a backslash; paths are POSIX`
    );
  }
  if (path.startsWith("/") || DRIVE_SEGMENT.test(path)) {
    problems.push(
      `${JSON.stringify(path)} is absolute; paths are repository-relative`
    );
  }
  const segments = path.split("/");
  if (
    segments.some(
      (segment) => segment === "" || segment === "." || segment === ".."
    )
  ) {
    problems.push(
      `${JSON.stringify(path)} has an empty, "." or ".." segment (traversal or unnormalized)`
    );
  }
  if (segments.includes(".git")) {
    problems.push(
      `${JSON.stringify(path)} is inside .git; Git data is not accepted`
    );
  }
  return problems;
}

function collisionProblems(paths: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const folded = new Map<string, string>();
  for (const path of paths) {
    const key = path.toLowerCase();
    const other = folded.get(key);
    if (other !== undefined) {
      problems.push(
        `${JSON.stringify(other)} and ${JSON.stringify(path)} differ only in case`
      );
    }
    folded.set(key, path);
    const segments = path.split("/");
    for (let end = 1; end < segments.length; end += 1) {
      const prefix = segments.slice(0, end).join("/");
      if (paths.has(prefix)) {
        problems.push(
          `${JSON.stringify(prefix)} is a file and a directory of ${JSON.stringify(path)}`
        );
      }
    }
  }
  return problems;
}

interface TreeEntry {
  mode?: string;
  path?: string;
  sha?: string;
  size?: number;
  type?: string;
}

interface Listing {
  tree: TreeEntry[];
  truncated: boolean;
}

interface Context {
  fetch: typeof fetch;
  limits: GitHubAcquisitionLimits;
  signal: AbortSignal | undefined;
}

const encodedPath = (path: string) =>
  path.split("/").map(encodeURIComponent).join("/");

function rateLimited(
  status: number,
  header: (name: string) => string | null | undefined,
  host: string
): RepositoryAcquisitionError | undefined {
  if (status !== 403 && status !== 429) {
    return;
  }
  const retryAfter = header("retry-after") ?? undefined;
  const remaining = header("x-ratelimit-remaining");
  if (remaining !== "0" && retryAfter === undefined && status !== 429) {
    return;
  }
  const reset = Number(header("x-ratelimit-reset"));
  const resetAt =
    Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000) : undefined;
  let when = "try again later";
  if (retryAfter !== undefined) {
    when = `retry after ${retryAfter} seconds`;
  } else if (resetAt !== undefined) {
    when = `it resets at ${resetAt.toISOString()}`;
  }
  return new RepositoryAcquisitionError(
    "rate-limited",
    `${host} refused the request with a rate limit (without credentials GitHub allows 60 API requests an hour per network address, and a scan typically makes 3); ${when}.`,
    { ...(resetAt !== undefined && { resetAt }), status }
  );
}

function networkFailure(
  host: string,
  what: string,
  cause: unknown
): RepositoryAcquisitionError {
  return new RepositoryAcquisitionError(
    "network",
    `Could not reach ${host} for ${what}: the browser is offline, the network failed, or the response was blocked cross-origin.`,
    { cause }
  );
}

const malformed = (what: string, cause?: unknown) =>
  new RepositoryAcquisitionError(
    "malformed-response",
    `GitHub's response for ${what} does not have the expected shape.`,
    cause === undefined ? undefined : { cause }
  );

async function fetchFromOrigin(
  origin: string,
  host: string,
  url: string,
  what: string,
  context: Context,
  headers?: Record<string, string>
): Promise<Response> {
  let response: Response;
  try {
    response = await context.fetch(url, {
      credentials: "omit",
      ...(headers !== undefined && { headers }),
      referrerPolicy: "no-referrer",
      ...(context.signal !== undefined && { signal: context.signal }),
    });
  } catch (error) {
    context.signal?.throwIfAborted();
    throw networkFailure(host, what, error);
  }
  if (response.url !== "" && new URL(response.url).origin !== origin) {
    await response.body?.cancel().catch(() => undefined);
    throw new RepositoryAcquisitionError(
      "unexpected-origin",
      `${what} was redirected away from ${host}; it was not read.`
    );
  }
  return response;
}

async function apiRequest(
  path: string,
  accept: string,
  what: string,
  context: Context,
  missing: readonly number[] = [404]
): Promise<Response | undefined> {
  const response = await fetchFromOrigin(
    API,
    "api.github.com",
    `${API}${path}`,
    what,
    context,
    { accept }
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const { status } = response;
    if (missing.includes(status)) {
      return;
    }
    throw (
      rateLimited(
        status,
        (name) => response.headers.get(name),
        "api.github.com"
      ) ??
      new RepositoryAcquisitionError(
        "http-error",
        `api.github.com answered ${status} for ${what}.`,
        { status }
      )
    );
  }
  return response;
}

async function apiJson<T>(
  path: string,
  what: string,
  context: Context,
  missing: readonly number[] = [404]
): Promise<T | undefined> {
  const response = await apiRequest(
    path,
    "application/vnd.github.v3+json",
    what,
    context,
    missing
  );
  if (response === undefined) {
    return;
  }
  try {
    return (await response.json()) as T;
  } catch (error) {
    throw malformed(what, error);
  }
}

async function apiText(
  path: string,
  accept: string,
  what: string,
  context: Context,
  missing: readonly number[] = [404]
): Promise<string | undefined> {
  const response = await apiRequest(path, accept, what, context, missing);
  if (response === undefined) {
    return;
  }
  return await response.text();
}

interface Resolved {
  defaultBranch: string;
  owner: string;
  repo: string;
  sha: string;
}

interface RepoApiPayload {
  default_branch?: unknown;
  full_name?: unknown;
  private?: unknown;
}

async function resolveRevision(
  request: GitHubRepositoryRequest,
  context: Context
): Promise<Resolved> {
  const what = `github.com/${request.owner}/${request.repo}`;
  const info = await apiJson<RepoApiPayload>(
    `/repos/${encodeURIComponent(request.owner)}/${encodeURIComponent(request.repo)}`,
    what,
    context
  );
  if (info === undefined) {
    throw new RepositoryAcquisitionError(
      "not-found-or-private",
      `${what} was not found. Without credentials GitHub answers the same for a private repository; only public repositories are supported.`,
      { status: 404 }
    );
  }
  if (
    typeof info !== "object" ||
    info === null ||
    typeof info.private !== "boolean"
  ) {
    throw malformed(what);
  }
  if (info.private) {
    throw new RepositoryAcquisitionError(
      "private-repository",
      `${what} is private; only public repositories are supported.`
    );
  }
  const [owner = "", repo = "", ...extra] = String(info.full_name ?? "").split(
    "/"
  );
  if (
    extra.length > 0 ||
    !GITHUB_OWNER.test(owner) ||
    !GITHUB_REPO.test(repo) ||
    typeof info.default_branch !== "string" ||
    info.default_branch === ""
  ) {
    throw malformed(what);
  }
  const ref = request.ref ?? info.default_branch;
  const refWhat = `ref ${JSON.stringify(ref)} of github.com/${owner}/${repo}`;

  const commit = await apiText(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodedPath(ref)}`,
    "application/vnd.github.v3.sha",
    refWhat,
    context,
    [404, 422]
  );
  if (commit === undefined) {
    throw new RepositoryAcquisitionError(
      "ref-not-found",
      `No commit was found for ${refWhat}.`
    );
  }

  const sha = commit.trim();
  if (!GIT_SHA.test(sha)) {
    throw new RepositoryAcquisitionError(
      "malformed-response",
      `GitHub's response for ${refWhat} is not a full commit SHA.`
    );
  }
  const normalizedRef = ref.toLowerCase();
  if (GIT_SHA.test(normalizedRef) && sha !== normalizedRef) {
    throw new RepositoryAcquisitionError(
      "malformed-response",
      `GitHub resolved commit ${ref} to a different commit.`
    );
  }
  return { defaultBranch: info.default_branch, owner, repo, sha };
}

interface TreeApiPayload {
  tree?: unknown;
  truncated?: unknown;
}

async function listTree(
  resolved: Resolved,
  tree: string,
  recursive: boolean,
  context: Context
): Promise<Listing> {
  const what = `the file listing of github.com/${resolved.owner}/${resolved.repo} at ${resolved.sha}`;
  const query = recursive ? "?recursive=1" : "";
  const listing = await apiJson<TreeApiPayload>(
    `/repos/${encodeURIComponent(resolved.owner)}/${encodeURIComponent(resolved.repo)}/git/trees/${encodeURIComponent(tree)}${query}`,
    what,
    context
  );
  if (
    listing === undefined ||
    typeof listing !== "object" ||
    listing === null ||
    !Array.isArray(listing.tree) ||
    typeof listing.truncated !== "boolean"
  ) {
    throw malformed(what);
  }
  if (listing.tree.length > context.limits.maxTreeEntries) {
    throw new RepositoryAcquisitionError(
      "limit-exceeded",
      `${what} has ${listing.tree.length} entries, over the ${context.limits.maxTreeEntries}-entry limit.`
    );
  }
  return {
    tree: listing.tree as TreeEntry[],
    truncated: listing.truncated,
  };
}

const TRUNCATED = (scope: string | null) =>
  new RepositoryAcquisitionError(
    "truncated-listing",
    `GitHub truncated the file listing of ${scope ?? "the repository"}, so it cannot be analysed completely. Choose a smaller scope.`
  );

const SCOPE_MISSING = (scope: string) =>
  new RepositoryAcquisitionError(
    "scope-not-found",
    `The scope ${JSON.stringify(scope)} is not a directory at the resolved commit.`
  );

async function scopedEntries(
  resolved: Resolved,
  scope: string | null,
  context: Context
): Promise<TreeEntry[]> {
  const root = await listTree(resolved, resolved.sha, true, context);
  if (!root.truncated) {
    if (scope === null) {
      return root.tree;
    }
    if (!root.tree.some((e) => e.path === scope && e.type === "tree")) {
      throw SCOPE_MISSING(scope);
    }
    const prefix = `${scope}/`;
    return root.tree
      .filter((entry) => entry.path?.startsWith(prefix))
      .map((entry) => ({ ...entry, path: entry.path?.slice(prefix.length) }));
  }
  if (scope === null) {
    throw TRUNCATED(null);
  }
  const segments = scope.split("/");
  if (segments.length > context.limits.maxScopeDepth) {
    throw new RepositoryAcquisitionError(
      "limit-exceeded",
      `The listing was truncated and the scope has ${segments.length} segments, over the ${context.limits.maxScopeDepth}-segment walk limit.`
    );
  }
  let tree = resolved.sha;
  for (const segment of segments) {
    const level = await listTree(resolved, tree, false, context);
    const next = level.tree.find(
      (entry) => entry.path === segment && entry.type === "tree"
    );
    if (next?.sha === undefined) {
      throw level.truncated ? TRUNCATED(scope) : SCOPE_MISSING(scope);
    }
    tree = next.sha;
  }
  const listing = await listTree(resolved, tree, true, context);
  if (listing.truncated) {
    throw TRUNCATED(scope);
  }
  return listing.tree;
}

interface Selected {
  path: string;
  sha: string;
  size: number;
}

interface Selection {
  omissions: RepositoryAcquisitionOmissions;
  selected: Selected[];
}

const SHOWN_PROBLEMS = 5;

function listed(problems: readonly string[]): string {
  const shown = problems.slice(0, SHOWN_PROBLEMS).join("; ");
  const more = problems.length - SHOWN_PROBLEMS;
  return more > 0 ? `${shown}; and ${more} more` : shown;
}

function classify(
  entry: TreeEntry & { path: string; sha: string },
  limits: GitHubAcquisitionLimits,
  selects: (path: string) => boolean,
  { omissions, selected }: Selection
): void {
  if (entry.type === "tree") {
    return;
  }
  if (entry.type === "commit" || entry.mode === GITLINK_MODE) {
    omissions.submodules.push(entry.path);
  } else if (entry.mode === SYMLINK_MODE) {
    omissions.symlinks.push(entry.path);
  } else if (entry.path.split("/").includes("node_modules")) {
    omissions.nodeModules.push(entry.path);
  } else if (!selects(entry.path)) {
    omissions.notAnalysisInput += 1;
  } else if (
    typeof entry.size !== "number" ||
    !Number.isSafeInteger(entry.size) ||
    entry.size < 0
  ) {
    throw new RepositoryAcquisitionError(
      "malformed-response",
      `GitHub's listing gives an invalid size for ${JSON.stringify(entry.path)}.`
    );
  } else if (entry.size > limits.maxFileBytes) {
    omissions.tooLarge.push({ path: entry.path, size: entry.size });
  } else {
    selected.push({ path: entry.path, sha: entry.sha, size: entry.size });
  }
}

function select(
  entries: readonly TreeEntry[],
  limits: GitHubAcquisitionLimits,
  selects: (path: string) => boolean
): Selection {
  const selection: Selection = {
    omissions: {
      binary: [],
      nodeModules: [],
      notAnalysisInput: 0,
      notUtf8: [],
      submodules: [],
      symlinks: [],
      tooLarge: [],
    },
    selected: [],
  };
  const seen = new Set<string>();
  for (const entry of entries) {
    const { path, sha } = entry;
    if (
      typeof path !== "string" ||
      path === "" ||
      typeof sha !== "string" ||
      !GIT_SHA.test(sha)
    ) {
      throw malformed("the file listing");
    }
    if (seen.has(path)) {
      throw new RepositoryAcquisitionError(
        "malformed-response",
        `GitHub's listing names ${JSON.stringify(path)} twice.`
      );
    }
    seen.add(path);
    classify({ ...entry, path, sha }, limits, selects, selection);
  }
  const { selected } = selection;

  const unsafe = selected.flatMap((file) => pathProblems(file.path));
  if (unsafe.length > 0) {
    throw new RepositoryAcquisitionError(
      "unsafe-path",
      `The listing has paths that cannot be placed safely: ${listed(unsafe)}.`
    );
  }
  const collisions = collisionProblems(new Set(selected.map((f) => f.path)));
  if (collisions.length > 0) {
    throw new RepositoryAcquisitionError(
      "collision",
      `The listing has paths that collide in a file map: ${listed(collisions)}.`
    );
  }
  if (selected.length > limits.maxFiles) {
    throw new RepositoryAcquisitionError(
      "limit-exceeded",
      `The revision has ${selected.length} analysis inputs, over the provisional ${limits.maxFiles}-file limit. Choose a smaller scope.`
    );
  }
  const total = selected.reduce((sum, file) => sum + file.size, 0);
  if (total > limits.maxTotalBytes) {
    throw new RepositoryAcquisitionError(
      "limit-exceeded",
      `The revision's analysis inputs total ${total} bytes, over the provisional ${limits.maxTotalBytes}-byte limit. Choose a smaller scope.`
    );
  }
  return selection;
}

async function boundedBody(
  response: Response,
  max: number
): Promise<Uint8Array | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return new Uint8Array();
  }
  const bytes = new Uint8Array(max);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return bytes.subarray(0, length);
    }
    if (length + value.byteLength > max) {
      await reader.cancel().catch(() => undefined);
      return;
    }
    bytes.set(value, length);
    length += value.byteLength;
  }
}

const fatalUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type Downloaded =
  | { kind: "text"; text: string }
  | { kind: "binary" }
  | { kind: "not-utf8" };

async function download(
  resolved: Resolved,
  scope: string | null,
  file: Selected,
  context: Context
): Promise<Downloaded> {
  const path = scope === null ? file.path : `${scope}/${file.path}`;
  const what = `${JSON.stringify(path)} at ${resolved.sha}`;
  const response = await fetchFromOrigin(
    RAW,
    "raw.githubusercontent.com",
    `${RAW}/${resolved.owner}/${resolved.repo}/${resolved.sha}/${encodedPath(path)}`,
    what,
    context
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const { status } = response;
    throw (
      rateLimited(
        status,
        (name) => response.headers.get(name),
        "raw.githubusercontent.com"
      ) ??
      new RepositoryAcquisitionError(
        status === 404 ? "missing-file" : "http-error",
        status === 404
          ? `${what} is listed but could not be downloaded (404); the revision cannot be loaded completely.`
          : `raw.githubusercontent.com answered ${status} for ${what}.`,
        { status }
      )
    );
  }
  let bytes: Uint8Array | undefined;
  try {
    bytes = await boundedBody(response, file.size);
  } catch (error) {
    if (context.signal?.aborted) {
      throw error;
    }
    throw networkFailure("raw.githubusercontent.com", what, error);
  }
  context.signal?.throwIfAborted();
  if (
    bytes === undefined ||
    bytes.byteLength !== file.size ||
    (await gitBlobSha(bytes)) !== file.sha
  ) {
    throw new RepositoryAcquisitionError(
      "integrity",
      `${what} does not match GitHub's listing (length or Git blob SHA-1).`
    );
  }
  if (bytes.includes(0)) {
    return { kind: "binary" };
  }
  try {
    return { kind: "text", text: fatalUtf8.decode(bytes) };
  } catch {
    return { kind: "not-utf8" };
  }
}

async function downloadAll(
  resolved: Resolved,
  scope: string | null,
  selected: readonly Selected[],
  context: Context,
  onProgress: GitHubLoadOptions["onProgress"]
): Promise<Downloaded[]> {
  const results: Downloaded[] = new Array(selected.length);
  const stop = new AbortController();
  const signal =
    context.signal === undefined
      ? stop.signal
      : AbortSignal.any([context.signal, stop.signal]);
  const inner: Context = { ...context, signal };
  const bytes = selected.reduce((sum, file) => sum + file.size, 0);
  let next = 0;
  let done = 0;
  const runner = async (): Promise<void> => {
    while (next < selected.length) {
      const index = next;
      next += 1;
      signal.throwIfAborted();
      try {
        results[index] = await download(
          resolved,
          scope,
          selected[index] as Selected,
          inner
        );
      } catch (error) {
        stop.abort(error);
        throw error;
      }
      done += 1;
      onProgress?.({
        bytes,
        done,
        files: selected.length,
        phase: "download",
        stage: "progress",
      });
    }
  };
  const settled = await Promise.allSettled(
    Array.from(
      { length: Math.min(context.limits.concurrency, selected.length) },
      runner
    )
  );
  context.signal?.throwIfAborted();
  if (settled.some((result) => result.status === "rejected")) {
    throw stop.signal.reason;
  }
  return results;
}

function limitsOf(
  overrides: Partial<GitHubAcquisitionLimits> | undefined
): GitHubAcquisitionLimits {
  const limits = { ...PROVISIONAL_GITHUB_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!(Number.isSafeInteger(value) && value > 0)) {
      throw new RangeError(`The ${name} limit must be a positive integer.`);
    }
  }
  return limits;
}

export async function loadGitHubRepository(
  request: GitHubRepositoryRequest,
  options: GitHubLoadOptions = {}
): Promise<LoadedGitHubRepository> {
  const { onProgress, signal } = options;
  const limits = limitsOf(options.limits);
  const fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const context: Context = { fetch, limits, signal };
  signal?.throwIfAborted();

  let at = performance.now();
  onProgress?.({ phase: "resolve", stage: "start" });
  const resolved = await resolveRevision(request, context);
  onProgress?.({ phase: "resolve", stage: "end" });
  const resolveMs = performance.now() - at;

  at = performance.now();
  onProgress?.({ phase: "list", stage: "start" });
  const entries = await scopedEntries(resolved, request.scope, context);
  const { omissions, selected } = select(
    entries,
    limits,
    options.readGeneratedJavaScript === true
      ? isAnalysisInput
      : (path) => isAnalysisInput(path) && !isGeneratedModule(path)
  );
  onProgress?.({ entries: entries.length, phase: "list", stage: "end" });
  const listMs = performance.now() - at;

  at = performance.now();
  const bytes = selected.reduce((sum, file) => sum + file.size, 0);
  const files = selected.length;
  onProgress?.({ bytes, done: 0, files, phase: "download", stage: "start" });
  const downloads = await downloadAll(
    resolved,
    request.scope,
    selected,
    context,
    onProgress
  );
  const map: Record<string, string> = {};
  let readBytes = 0;
  for (const [index, file] of selected.entries()) {
    const result = downloads[index];
    if (result?.kind === "text") {
      map[file.path] = result.text;
      readBytes += file.size;
    } else if (result?.kind === "binary") {
      omissions.binary.push(file.path);
    } else {
      omissions.notUtf8.push(file.path);
    }
  }
  onProgress?.({ bytes, done: files, files, phase: "download", stage: "end" });
  const downloadMs = performance.now() - at;

  const limitations: RepositoryAcquisitionLimitation[] = [
    "history-not-fetched",
    "integrity-is-listing-consistency",
    "dependencies-not-installed",
    "public-repositories-only",
    ...(request.scope === null ? [] : (["outside-scope-not-read"] as const)),
    ...(request.ref === null || GIT_SHA.test(request.ref.toLowerCase())
      ? []
      : (["named-ref-resolved-by-github"] as const)),
  ];
  return {
    acquisition: {
      integrity: "git-blob-sha1-matches-listing",
      limitations,
      limits: {
        concurrency: limits.concurrency,
        maxFileBytes: limits.maxFileBytes,
        maxFiles: limits.maxFiles,
        maxTotalBytes: limits.maxTotalBytes,
        maxTreeEntries: limits.maxTreeEntries,
      },
      omissions,
      origins: [API, RAW],
      read: { bytes: readBytes, files: Object.keys(map).length },
    },
    files: map,
    repository: {
      defaultBranch: resolved.defaultBranch,
      host: "github.com",
      owner: resolved.owner,
      refKind: refKindOf(request.ref),
      repo: resolved.repo,
      requestedRef: request.ref,
      resolvedCommit: resolved.sha,
      scope: request.scope,
    },
    root: githubRepositoryRoot(resolved.owner, resolved.repo, request.scope),
    timing: { downloadMs, listMs, resolveMs },
  };
}
