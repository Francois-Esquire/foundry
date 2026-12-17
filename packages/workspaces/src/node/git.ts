import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve as resolvePath, sep } from "node:path";
import { byCodeUnit } from "@foundry/lib/ordering";
import { errorCode } from "../errors";
import type { WorkspaceExtension } from "../extension";
import type {
  OpenWorktreeOptions,
  WorkspaceGit,
  WorkspaceWorktree,
  WorktreeOptions,
  WorktreeRemoveOptions,
} from "../git";
import type { GitPathStatus, GitSnapshot } from "../source-adapter";

export type {
  OpenWorktreeOptions,
  WorkspaceGit,
  WorkspaceWorktree,
  WorktreeOptions,
  WorktreeRemoveOptions,
} from "../git";
export type { GitPathStatus, GitSnapshot } from "../source-adapter";

const WORKTREE_PREFIX = "worktree ";
const BRANCH_REFS_HEADS_PREFIX = "branch refs/heads/";
const BRANCH_HEAD_PREFIX = "# branch.head ";
const LINE_BREAK = /\r?\n/;
const TRAILING_LINE_BREAK = /\r?\n$/;

function stripTrailingLineBreak(output: string): string {
  return output.replace(TRAILING_LINE_BREAK, "");
}
const UNSUPPORTED_Z_SWITCH =
  /unknown switch [`'"]?z|usage:\s*git worktree list/i;
const INVALID_BRANCH_CHARS = /[ ~^:?*[\\]/;
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
const DISABLED_HOOKS_PATH = process.platform === "win32" ? "NUL" : "/dev/null";
const SAFE_GIT_CONFIG_ARGS: readonly string[] = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  `core.hooksPath=${DISABLED_HOOKS_PATH}`,
];

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function assertValidBranchName(branch: string): void {
  if (
    branch === "" ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.includes("//") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    INVALID_BRANCH_CHARS.test(branch) ||
    hasControlChar(branch)
  ) {
    throw new Error(`Invalid branch name "${branch}"`);
  }
  for (const segment of branch.split("/")) {
    if (segment.startsWith(".") || segment.endsWith(".lock")) {
      throw new Error(`Invalid branch name "${branch}"`);
    }
  }
}

export type GitRun = (cwd: string, args: readonly string[]) => Promise<string>;

export interface GitOptions {
  readonly run?: GitRun;
}

export class GitExecError extends Error {
  readonly code: string | undefined;
  readonly exitCode: number | null;
  readonly stderr: string;

  constructor(
    message: string,
    options: {
      readonly cause: unknown;
      readonly code?: string;
      readonly exitCode: number | null;
      readonly stderr: string;
    }
  ) {
    super(message, { cause: options.cause });
    this.name = "GitExecError";
    this.code = options.code;
    this.exitCode = options.exitCode;
    this.stderr = options.stderr;
  }
}

const REPOSITORY_LOCATION_VARIABLES = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_WORK_TREE",
]);

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !REPOSITORY_LOCATION_VARIABLES.has(name)
      )
    ),
    LC_ALL: "C",
  };
}

function execGit(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...SAFE_GIT_CONFIG_ARGS, ...args],
      {
        cwd,
        encoding: "utf8",
        env: gitEnv(),
        maxBuffer: MAX_GIT_OUTPUT_BYTES,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve(stdout);
          return;
        }
        const errno = typeof error.code === "string" ? error.code : undefined;
        const exitCode = typeof error.code === "number" ? error.code : null;
        reject(
          new GitExecError(stderr.trim() || error.message, {
            cause: error,
            ...(errno === undefined ? {} : { code: errno }),
            exitCode,
            stderr,
          })
        );
      }
    );
  });
}

const cut = new WeakSet<Worktree>();

export class Git implements WorkspaceGit {
  readonly root: string;
  protected readonly run: GitRun;

  protected constructor(root: string, options: GitOptions) {
    this.root = root;
    this.run = options.run ?? execGit;
  }

  static at(root: string, options: GitOptions = {}): Git {
    return new Git(root, options);
  }

  static async open(
    root: string,
    options: GitOptions = {}
  ): Promise<Git | null> {
    if (!(await Git.isRepository(root, options))) {
      return null;
    }
    return new Git(root, options);
  }

  static async isRepository(
    root: string,
    options: GitOptions = {}
  ): Promise<boolean> {
    const run = options.run ?? execGit;
    try {
      const output = await run(root, ["rev-parse", "--is-inside-work-tree"]);
      return output.trim() === "true";
    } catch {
      return false;
    }
  }

  async #readStatus(): Promise<{
    readonly cause?: unknown;
    readonly snapshot: GitSnapshot;
  }> {
    let toplevel: string;
    try {
      const output = await this.run(this.root, [
        "rev-parse",
        "--is-inside-work-tree",
        "--show-toplevel",
      ]);
      const [inside, rootLine] = output.trim().split("\n");
      if (inside !== "true" || !rootLine) {
        return { snapshot: { kind: "none" } };
      }
      toplevel = rootLine;
    } catch (error) {
      return (await isOutsideRepository(this.root, error))
        ? { snapshot: { kind: "none" } }
        : { cause: error, snapshot: unavailable(error) };
    }

    try {
      const [repositoryRoot, workspaceRoot, porcelain] = await Promise.all([
        realpath(toplevel),
        realpath(this.root),
        this.run(this.root, [
          "status",
          "--porcelain=v2",
          "-z",
          "--branch",
          "--untracked-files=all",
        ]),
      ]);
      const parsed = parsePorcelainV2Status(porcelain);
      return {
        snapshot: {
          branch: parsed.detached ? null : parsed.branch,
          detached: parsed.detached,
          kind: "repository",
          paths: confine(repositoryRoot, workspaceRoot, parsed.files),
        },
      };
    } catch (error) {
      return { cause: error, snapshot: unavailable(error) };
    }
  }

  async status(): Promise<GitSnapshot> {
    return (await this.#readStatus()).snapshot;
  }

  async head(): Promise<string> {
    const output = await this.run(this.root, ["rev-parse", "--verify", "HEAD"]);
    return output.trim();
  }

  async isDirty(): Promise<boolean> {
    const { cause, snapshot } = await this.#readStatus();
    if (snapshot.kind === "repository") {
      return snapshot.paths.length > 0;
    }
    if (snapshot.kind === "unavailable") {
      throw new Error(
        snapshot.reason,
        cause === undefined ? undefined : { cause }
      );
    }
    throw new Error(`${this.root} is not a git repository`);
  }

  async hasBranch(name: string): Promise<boolean> {
    assertValidBranchName(name);
    try {
      await this.run(this.root, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${name}`,
      ]);
      return true;
    } catch (error) {
      if (isExitCodeOne(error)) {
        return false;
      }
      throw error;
    }
  }

  async #listWorktreeEntries(
    cwd: string
  ): Promise<
    readonly { readonly branch: string | null; readonly root: string }[]
  > {
    let listing: string;
    let delimiter: string | RegExp = "\0";
    try {
      listing = await this.run(cwd, ["worktree", "list", "--porcelain", "-z"]);
    } catch (error) {
      if (!isUnsupportedZFlagError(error)) {
        throw error;
      }
      delimiter = LINE_BREAK;
      listing = await this.run(cwd, ["worktree", "list", "--porcelain"]);
    }
    return parseWorktreeList(listing, delimiter);
  }

  async #resolveBranch(
    root: string,
    listedBranch: string | null
  ): Promise<string | null> {
    if (listedBranch !== null) {
      return listedBranch;
    }
    try {
      const output = await this.run(root, [
        "symbolic-ref",
        "--quiet",
        "--short",
        "HEAD",
      ]);
      const branch = output.trim();
      return branch === "" ? null : branch;
    } catch (error) {
      if (isExitCodeOne(error)) {
        return null;
      }
      throw error;
    }
  }

  async #primaryRepositoryRoot(
    entries: readonly { readonly root: string }[]
  ): Promise<string> {
    const primaryRoot = entries[0]?.root;
    if (primaryRoot === undefined) {
      return this.root;
    }
    const [canonicalSelf, canonicalPrimary] = await Promise.all([
      realpath(this.root).catch(() => this.root),
      realpath(primaryRoot).catch(() => primaryRoot),
    ]);
    return canonicalSelf === canonicalPrimary ? this.root : canonicalPrimary;
  }

  async worktrees(): Promise<readonly Worktree[]> {
    const entries = await this.#listWorktreeEntries(this.root);
    const repository = await this.#primaryRepositoryRoot(entries);
    return entries
      .slice(1)
      .map(
        (entry) =>
          new Worktree(entry.root, repository, entry.branch, { run: this.run })
      );
  }

  async openWorktree(
    path: string,
    options: OpenWorktreeOptions = {}
  ): Promise<Worktree> {
    if (path.trim() === "") {
      throw new Error("Worktree path cannot be blank");
    }
    const resolved = resolvePath(this.root, path);
    let canonicalTarget: string;
    try {
      canonicalTarget = await realpath(resolved);
    } catch (error) {
      throw new Error(`Worktree path "${path}" does not exist`, {
        cause: error,
      });
    }
    if (!(await directoryExists(canonicalTarget))) {
      throw new Error(`Worktree path "${path}" is not a directory`);
    }

    let toplevel: string;
    let targetCommonDir: string;
    try {
      const inside = stripTrailingLineBreak(
        await this.run(canonicalTarget, ["rev-parse", "--is-inside-work-tree"])
      );
      if (inside !== "true") {
        throw new Error(`"${path}" is not inside a git worktree`);
      }
      const [topOutput, commonOutput] = await Promise.all([
        this.run(canonicalTarget, ["rev-parse", "--show-toplevel"]),
        this.run(canonicalTarget, ["rev-parse", "--git-common-dir"]),
      ]);
      toplevel = stripTrailingLineBreak(topOutput);
      targetCommonDir = stripTrailingLineBreak(commonOutput);
      if (!(toplevel && targetCommonDir)) {
        throw new Error(`"${path}" is not inside a git worktree`);
      }
    } catch (error) {
      if (await isOutsideRepository(canonicalTarget, error)) {
        throw new Error(`"${path}" is not inside a git worktree`, {
          cause: error,
        });
      }
      throw error;
    }

    const [canonicalToplevel, canonicalTargetCommon] = await Promise.all([
      realpath(toplevel),
      realpath(resolvePath(canonicalTarget, targetCommonDir)),
    ]);

    if (options.sameRepository !== false) {
      const ownCommonOutput = await this.run(this.root, [
        "rev-parse",
        "--git-common-dir",
      ]);
      const canonicalOwnCommon = await realpath(
        resolvePath(this.root, stripTrailingLineBreak(ownCommonOutput))
      );
      if (canonicalOwnCommon !== canonicalTargetCommon) {
        throw new Error(
          `Worktree at "${canonicalToplevel}" belongs to a different git repository than "${this.root}"`
        );
      }
    }

    const entries = await this.#listWorktreeEntries(canonicalToplevel);
    const canonicalEntries = await Promise.all(
      entries.map(async (entry) => ({
        branch: entry.branch,
        root: await realpath(entry.root).catch(() => entry.root),
      }))
    );
    const matched = canonicalEntries.find(
      (entry) => entry.root === canonicalToplevel
    );
    if (matched === undefined) {
      throw new Error(
        `Directory "${canonicalToplevel}" is not a registered git worktree`
      );
    }
    const repository = await this.#primaryRepositoryRoot(canonicalEntries);
    const branch = await this.#resolveBranch(canonicalToplevel, matched.branch);
    return new Worktree(canonicalToplevel, repository, branch, {
      run: this.run,
    });
  }

  async worktree(options: WorktreeOptions = {}): Promise<Worktree> {
    if (options.branch !== undefined) {
      assertValidBranchName(options.branch);
    }
    const base = options.base ?? "HEAD";
    const exists =
      options.branch !== undefined && (await this.hasBranch(options.branch));
    if (exists && !options.reuse) {
      throw new Error(
        `branch "${options.branch}" already exists; pass a new branch, set reuse: true, or check it out with worktree({ base: "${options.branch}" })`
      );
    }
    const root = await realpath(
      await mkdtemp(join(options.home ?? tmpdir(), "worktree-"))
    );
    let args: string[];
    if (options.branch === undefined) {
      args = ["worktree", "add", "--detach", "--", root, base];
    } else if (exists) {
      args = ["worktree", "add", "--", root, options.branch];
    } else {
      args = ["worktree", "add", "-b", options.branch, "--", root, base];
    }
    try {
      await this.run(this.root, args);
    } catch (error) {
      await rm(root, { force: true, recursive: true }).catch(() => undefined);
      throw error;
    }
    const worktree = new Worktree(root, this.root, options.branch ?? null, {
      run: this.run,
    });
    cut.add(worktree);
    return worktree;
  }

  async withWorktree<T>(
    options: WorktreeOptions,
    body: (worktree: Worktree) => Promise<T>
  ): Promise<T> {
    const worktree = await this.worktree(options);
    let bodyFailed = false;
    try {
      return await body(worktree);
    } catch (error) {
      bodyFailed = true;
      throw error;
    } finally {
      if (bodyFailed) {
        await worktree.remove().catch(() => undefined);
      } else {
        await worktree.remove();
      }
    }
  }
}

export class Worktree extends Git implements WorkspaceWorktree {
  readonly repository: string;
  readonly branch: string | null;
  #removal: Promise<void> | undefined;

  constructor(
    root: string,
    repository: string,
    branch: string | null,
    options: GitOptions
  ) {
    super(root, options);
    this.repository = repository;
    this.branch = branch;
  }

  remove(options?: WorktreeRemoveOptions): Promise<void> {
    if (this.#removal !== undefined) {
      return this.#removal;
    }
    const force = options?.force ?? cut.has(this);
    const pending = this.#removeOnce(force).catch((error: unknown) => {
      if (this.#removal === pending) {
        this.#removal = undefined;
      }
      throw error;
    });
    this.#removal = pending;
    return pending;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.remove();
  }

  async #removeOnce(force: boolean): Promise<void> {
    await this.run(this.repository, [
      "worktree",
      "remove",
      ...(force ? ["--force"] : []),
      "--",
      this.root,
    ]);
    if (force) {
      await rm(this.root, { force: true, recursive: true });
    }
  }
}

export interface GitCapabilities {
  readonly git: Git;
}

export function git(
  options: GitOptions = {}
): WorkspaceExtension<never, unknown, Partial<GitCapabilities>> {
  return {
    applies: (registration) =>
      Git.isRepository(registration.source.path, options),
    attach: ({ registration }) => ({
      capabilities: { git: Git.at(registration.source.path, options) },
    }),
    name: "git",
  };
}

function isExitCodeOne(error: unknown): boolean {
  if (error instanceof GitExecError) {
    return error.exitCode === 1;
  }
  return (
    typeof error === "object" &&
    error !== null &&
    "exitCode" in error &&
    (error as { readonly exitCode: unknown }).exitCode === 1
  );
}

function stringField(
  value: object,
  key: "code" | "stderr"
): string | undefined {
  if (!(key in value)) {
    return undefined;
  }
  const field: unknown = Reflect.get(value, key);
  return typeof field === "string" ? field : undefined;
}

async function isOutsideRepository(
  root: string,
  error: unknown
): Promise<boolean> {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const code =
    error instanceof GitExecError ? error.code : stringField(error, "code");
  const stderr =
    error instanceof GitExecError
      ? error.stderr
      : (stringField(error, "stderr") ?? "");
  if (code === "ENOTDIR") {
    return true;
  }
  if (code === "ENOENT") {
    return !(await directoryExists(root));
  }
  const lower = stderr.toLowerCase();
  return (
    lower.includes("not a git repository") ||
    lower.includes("must be run in a work tree")
  );
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

interface ParsedPorcelainStatus {
  readonly branch: string | null;
  readonly detached: boolean;
  readonly files: readonly RawFileStatus[];
}

function afterSpaces(line: string, count: number): string | undefined {
  let cursor = 0;
  for (let seen = 0; seen < count; seen += 1) {
    const space = line.indexOf(" ", cursor);
    if (space === -1) {
      return;
    }
    cursor = space + 1;
  }
  return line.slice(cursor);
}

const PORCELAIN_PATH_SPACES: Readonly<Record<string, number>> = {
  "1": 8,
  "2": 9,
  u: 10,
};

function parsePorcelainV2Entry(
  token: string,
  nextToken: string | undefined
):
  | { readonly consumedNext: boolean; readonly file: RawFileStatus }
  | undefined {
  if (token.startsWith("? ")) {
    return {
      consumedNext: false,
      file: { index: "?", path: token.slice(2), worktree: "?" },
    };
  }
  const [kind] = token;
  const spaces = kind === undefined ? undefined : PORCELAIN_PATH_SPACES[kind];
  const path = spaces === undefined ? undefined : afterSpaces(token, spaces);
  if (path === undefined) {
    return;
  }
  const consumedNext = kind === "2";
  return {
    consumedNext,
    file: {
      from: consumedNext ? nextToken : undefined,
      index: token[2] ?? ".",
      path,
      worktree: token[3] ?? ".",
    },
  };
}

function parsePorcelainV2Status(output: string): ParsedPorcelainStatus {
  const tokens = output.split("\0");
  if (tokens.at(-1) === "") {
    tokens.pop();
  }
  let branch: string | null = null;
  let detached = false;
  const files: RawFileStatus[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) {
      continue;
    }
    if (token.startsWith(BRANCH_HEAD_PREFIX)) {
      const head = token.slice(BRANCH_HEAD_PREFIX.length);
      detached = head === "(detached)";
      branch = detached ? null : head;
      continue;
    }
    if (token.startsWith("# ")) {
      continue;
    }
    const parsed = parsePorcelainV2Entry(token, tokens[index + 1]);
    if (!parsed) {
      continue;
    }
    files.push(parsed.file);
    if (parsed.consumedNext) {
      index += 1;
    }
  }

  return { branch, detached, files };
}

function isUnsupportedZFlagError(error: unknown): boolean {
  if (error instanceof GitExecError) {
    return (
      error.exitCode === 129 ||
      UNSUPPORTED_Z_SWITCH.test(error.stderr) ||
      UNSUPPORTED_Z_SWITCH.test(error.message)
    );
  }
  return error instanceof Error && UNSUPPORTED_Z_SWITCH.test(error.message);
}

function parseWorktreeList(
  listing: string,
  delimiter: string | RegExp = "\0"
): readonly { root: string; branch: string | null }[] {
  if (listing === "") {
    return [];
  }
  const entries: { root: string; branch: string | null }[] = [];
  let root: string | undefined;
  let branch: string | null = null;
  for (const token of listing.split(delimiter)) {
    if (token === "") {
      if (root !== undefined) {
        entries.push({ branch, root });
        root = undefined;
        branch = null;
      }
      continue;
    }
    if (token.startsWith(WORKTREE_PREFIX)) {
      root = token.slice(WORKTREE_PREFIX.length);
    } else if (token.startsWith(BRANCH_REFS_HEADS_PREFIX)) {
      branch = token.slice(BRANCH_REFS_HEADS_PREFIX.length);
    }
  }
  if (root !== undefined) {
    entries.push({ branch, root });
  }
  return entries;
}

function unavailable(error: unknown): GitSnapshot {
  return {
    kind: "unavailable",
    reason: `Could not read Git state (${errorCode(error)})`,
  };
}

interface RawFileStatus {
  readonly from?: string | undefined;
  readonly index: string;
  readonly path: string;
  readonly worktree: string;
}

function confine(
  repositoryRoot: string,
  workspaceRoot: string,
  files: readonly RawFileStatus[]
): readonly GitPathStatus[] {
  const nested = relative(repositoryRoot, workspaceRoot);
  if (nested === ".." || nested.startsWith(`..${sep}`)) {
    return [];
  }
  const prefix = nested === "" ? "" : `${nested.split(sep).join("/")}/`;

  const byPath = new Map<string, GitPathStatus>();
  const record = (candidate: string, status: Omit<GitPathStatus, "path">) => {
    const within = strip(prefix, candidate);
    if (within === null) {
      return;
    }
    const existing = byPath.get(within);
    byPath.set(within, {
      path: within,
      staged: status.staged || existing?.staged === true,
      unstaged: status.unstaged || existing?.unstaged === true,
      untracked: status.untracked || existing?.untracked === true,
    });
  };

  for (const file of files) {
    const staged = isChanged(file.index);
    const unstaged = isChanged(file.worktree);
    record(file.path, {
      staged,
      unstaged,
      untracked: file.index === "?" && file.worktree === "?",
    });
    if (file.from === undefined) {
      continue;
    }
    record(file.from, { staged, unstaged: false, untracked: false });
  }
  return [...byPath.values()].sort(byCodeUnit((entry) => entry.path));
}

function strip(prefix: string, path: string): string | null {
  if (prefix !== "" && !path.startsWith(prefix)) {
    return null;
  }
  const within = prefix === "" ? path : path.slice(prefix.length);
  if (within === "" || within.startsWith("/")) {
    return null;
  }
  return within.split("/").includes("..") ? null : within;
}

function isChanged(column: string): boolean {
  return column !== "." && column !== " " && column !== "?" && column !== "";
}
