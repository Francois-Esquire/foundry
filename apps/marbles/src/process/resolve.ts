import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { fileURLToPath } from "node:url";
import { containsPath, nearestEnclosingWorkspace } from "~/lib/events/paths";
import { sha256HexSync } from "~/lib/shared/hash";
import type { WorkspaceState } from "~/model/connection";
import { realPathOf, workspaceStorage } from "~/storage/workspace";
import { resolveSource, sourceFiles, sourceRoot } from "~/workspace/source";

const GITDIR_LINE = /^gitdir:\s*(.+)$/m;
const PATH_SEP = /[\\/]/;
const PATH_SEPS = /[\\/]+/;

export interface WorkspaceInventoryEntry {
  readonly config: string | null;
  readonly hosted: boolean;
  readonly id: string;
  readonly root: string;
  readonly state: WorkspaceState;
}

interface WorkspaceResolutionInput {
  readonly cwd?: string;
  readonly homeDir?: string;
  readonly marblesDir?: string;
  readonly roots?: readonly string[];
  readonly selector?: string;
  readonly source?: string;
  readonly workspacesDir?: string;
}

type MatchKind =
  | "basename"
  | "cwd"
  | "id"
  | "path"
  | "roots"
  | "sole_hosted"
  | "sole_recorded"
  | "source";

export type ResolvedWorkspace =
  | {
      readonly entry: WorkspaceInventoryEntry;
      readonly kind: "recorded";
      readonly matchedBy: MatchKind;
    }
  | {
      readonly config: string | null;
      readonly id: string;
      readonly kind: "discovered";
      readonly matchedBy: MatchKind;
      readonly root: string;
    };

interface WorkspaceCandidate {
  readonly id: string;
  readonly root: string;
}

interface WorkspaceResolutionError {
  readonly candidates?: readonly WorkspaceCandidate[];
  readonly code: "ambiguous_workspace" | "not_found" | "workspace_required";
  readonly hint?: string;
  readonly message: string;
}

type WorkspaceResolutionResult =
  | { readonly ok: true; readonly workspace: ResolvedWorkspace }
  | { readonly error: WorkspaceResolutionError; readonly ok: false };

interface WalkOpts {
  readonly homeDir: string;
  readonly marblesDir?: string;
  readonly workspacesDir?: string;
}
interface Worktree {
  readonly primaryRoot: string;
  readonly root: string;
}
interface Indexed {
  readonly depth: number;
  readonly entry: WorkspaceInventoryEntry;
  readonly id: string;
  readonly root: string;
}
interface Ctx extends WalkOpts {
  readonly indexed: readonly Indexed[];
  readonly inventory: readonly WorkspaceInventoryEntry[];
}

const canon = (p: string): string => realPathOf(resolve(p));
const stat = (p: string) => statSync(p, { throwIfNoEntry: false });
const depthOf = (p: string): number =>
  resolve(p).split(PATH_SEPS).filter(Boolean).length;
const toPrimary = (wt: Worktree, p: string): string =>
  join(wt.primaryRoot, relative(wt.root, p));
const withinPrimary = (wt: Worktree, p: string): boolean =>
  p === wt.primaryRoot || containsPath(wt.primaryRoot, p);

function safePrimaryTarget(wt: Worktree, start: string): string {
  for (const dir of ancestors(toPrimary(wt, start), wt.primaryRoot)) {
    const mapped = canon(dir);
    if (withinPrimary(wt, mapped)) {
      return mapped;
    }
  }
  return wt.primaryRoot;
}
const rec = (
  entry: WorkspaceInventoryEntry,
  matchedBy: MatchKind
): ResolvedWorkspace => ({ entry, kind: "recorded", matchedBy });
const ok = (workspace: ResolvedWorkspace): WorkspaceResolutionResult => ({
  ok: true,
  workspace,
});

function disc(
  root: string,
  config: string | null,
  matchedBy: MatchKind
): ResolvedWorkspace {
  const c = canon(root);
  const id = existsSync(c)
    ? workspaceStorage("", c).id
    : sha256HexSync(c).slice(0, 12);
  return { config, id, kind: "discovered", matchedBy, root: c };
}

function fail(
  code: WorkspaceResolutionError["code"],
  message: string,
  hint: string,
  candidates?: readonly WorkspaceCandidate[]
): WorkspaceResolutionResult {
  return {
    error: { ...(candidates ? { candidates } : {}), code, hint, message },
    ok: false,
  };
}

function* ancestors(start: string, stopAt?: string): Generator<string> {
  let cur = resolve(start);
  const limit = stopAt === undefined ? undefined : resolve(stopAt);
  while (limit === undefined || cur !== limit) {
    yield cur;
    const parent = dirname(cur);
    if (parent === cur) {
      return;
    }
    cur = parent;
  }
}

const walkOpts = (i?: {
  readonly homeDir?: string;
  readonly marblesDir?: string;
  readonly workspacesDir?: string;
}): WalkOpts => ({
  homeDir: canon(i?.homeDir ?? homedir()),
  ...(i?.marblesDir ? { marblesDir: canon(i.marblesDir) } : {}),
  ...(i?.workspacesDir ? { workspacesDir: canon(i.workspacesDir) } : {}),
});

const isMachineDir = (p: string, o: WalkOpts): boolean => {
  const c = canon(p);
  return (
    c === join(o.homeDir, ".foundry", "marbles") ||
    c === join(o.homeDir, ".foundry", "workspaces") ||
    c === o.marblesDir ||
    c === o.workspacesDir
  );
};

function detectSourceAt(dir: string, o: WalkOpts): string | undefined {
  const def = join(dir, ".foundry", "marbles");
  if (existsSync(def) && !isMachineDir(def, o)) {
    return def;
  }
  const legacy = join(dir, "marbles.config.ts");
  return stat(legacy)?.isFile() ? legacy : undefined;
}

function readUtf8(p: string): string | undefined {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

function detectWorktree(dir: string): Worktree | undefined {
  for (const cur of ancestors(canon(dir))) {
    const s = stat(join(cur, ".git"));
    if (s?.isDirectory()) {
      return undefined;
    }
    if (!s?.isFile()) {
      continue;
    }
    const m = GITDIR_LINE.exec(readUtf8(join(cur, ".git")) ?? "");
    const gitDir = m?.[1] ? canon(resolve(cur, m[1].trim())) : undefined;
    const commonPath = gitDir ? join(gitDir, "commondir") : undefined;
    const common =
      commonPath && stat(commonPath)?.isFile()
        ? readUtf8(commonPath)?.trim()
        : undefined;
    if (!(gitDir && common)) {
      return undefined;
    }
    const commonGit = canon(resolve(gitDir, common));
    const primaryRoot = canon(dirname(commonGit));
    return basename(commonGit) === ".git" && primaryRoot !== cur
      ? { primaryRoot, root: cur }
      : undefined;
  }
  return undefined;
}

export function canonicalWorkspacePlacement(
  source: string,
  root: string | undefined,
  options?: {
    readonly exactSource?: boolean;
    readonly homeDir?: string;
    readonly marblesDir?: string;
    readonly workspacesDir?: string;
  }
): {
  readonly config: string | null;
  readonly configPath: string;
  readonly root: string;
} {
  if (!isAbsolute(source) && root === undefined) {
    throw new Error(`the source to attach must be absolute, not "${source}"`);
  }
  const o = walkOpts(options);
  const configPath = resolveSource(source, root ?? dirname(source));
  const canonicalConfigPath = canon(configPath);
  const config =
    !isMachineDir(canonicalConfigPath, o) &&
    sourceFiles(configPath) !== undefined
      ? configPath
      : null;
  const derived = canon(
    config === null ? (root ?? sourceRoot(configPath)) : sourceRoot(configPath)
  );
  if (options?.exactSource) {
    return { config, configPath, root: derived };
  }
  const wt = detectWorktree(derived);
  if (!wt) {
    return { config, configPath, root: derived };
  }
  const pRoot = canon(toPrimary(wt, derived));
  const pPath =
    canonicalConfigPath === wt.root ||
    containsPath(wt.root, canonicalConfigPath)
      ? canon(toPrimary(wt, canonicalConfigPath))
      : configPath;
  const pCfg =
    !isMachineDir(pPath, o) && sourceFiles(pPath) !== undefined
      ? pPath
      : detectSourceAt(pRoot, o);
  if (config === null || pCfg !== undefined) {
    return { config: pCfg ?? null, configPath: pCfg ?? pPath, root: pRoot };
  }
  return { config, configPath, root: derived };
}

function resolvePrimary(
  target: string,
  matchedBy: MatchKind,
  ctx: Ctx
):
  | { readonly depth: number; readonly workspace: ResolvedWorkspace }
  | undefined {
  const exact = ctx.indexed.find((i) => i.root === target);
  const encId = exact
    ? undefined
    : nearestEnclosingWorkspace(target, ctx.indexed);
  const reg =
    exact ?? (encId ? ctx.indexed.find((i) => i.id === encId) : undefined);
  let found: { readonly config: string; readonly root: string } | undefined;
  for (const dir of ancestors(target, ctx.homeDir)) {
    const config = detectSourceAt(dir, ctx);
    if (config !== undefined) {
      found = { config, root: canon(dir) };
      break;
    }
  }
  const foundDepth = found ? depthOf(found.root) : -1;
  if (reg && reg.depth >= foundDepth) {
    return { depth: reg.depth, workspace: rec(reg.entry, matchedBy) };
  }
  return found
    ? {
        depth: foundDepth,
        workspace: disc(found.root, found.config, matchedBy),
      }
    : undefined;
}

function resolveDir(
  dir: string,
  matchedBy: MatchKind,
  ctx: Ctx
): ResolvedWorkspace | undefined {
  const c = canon(dir);
  const start = stat(c)?.isFile() ? dirname(c) : c;
  const wt = detectWorktree(start);
  if (!wt) {
    return resolvePrimary(start, matchedBy, ctx)?.workspace;
  }
  const primary = resolvePrimary(safePrimaryTarget(wt, start), matchedBy, ctx);
  for (const cur of ancestors(start)) {
    const config = detectSourceAt(cur, ctx);
    if (config !== undefined) {
      const lexical = toPrimary(wt, cur);
      const mapped = canon(lexical);
      const inPrimary =
        withinPrimary(wt, mapped) &&
        (ctx.indexed.some((i) => i.root === mapped) ||
          detectSourceAt(mapped, ctx) !== undefined);
      if (!inPrimary && (!primary || depthOf(lexical) > primary.depth)) {
        const wtRoot = canon(cur);
        const existing = ctx.indexed.find((i) => i.root === wtRoot);
        return existing
          ? rec(existing.entry, matchedBy)
          : disc(wtRoot, config, matchedBy);
      }
      break;
    }
    if (cur === wt.root) {
      break;
    }
  }
  return primary?.workspace;
}

function resolveSelectorPath(
  trimmed: string,
  cwd: string | undefined,
  ctx: Ctx
): WorkspaceResolutionResult | undefined {
  let raw: string | undefined;
  if (isAbsolute(trimmed)) {
    raw = resolve(trimmed);
  } else if (cwd !== undefined) {
    raw = resolve(cwd, trimmed);
  }
  if (!raw) {
    return undefined;
  }
  const c = canon(raw);
  const exact = ctx.indexed.find((i) => i.root === c);
  if (exact) {
    return ok(rec(exact.entry, "path"));
  }
  if (!existsSync(c)) {
    return undefined;
  }
  const resolved = resolveDir(c, "path", ctx);
  return resolved ? ok(resolved) : undefined;
}

function resolveSelector(
  selector: string,
  cwd: string | undefined,
  ctx: Ctx
): WorkspaceResolutionResult {
  const trimmed = selector.trim();
  if (!trimmed) {
    return fail(
      "not_found",
      'No workspace matched "".',
      "Provide a workspace ID, directory path, or unique workspace name."
    );
  }
  const byId = ctx.inventory.find((e) => e.id === trimmed);
  if (byId) {
    return ok(rec(byId, "id"));
  }
  const notFound = () =>
    fail(
      "not_found",
      `No workspace "${trimmed}".`,
      "Run `marbles workspaces` to see known workspace IDs and roots."
    );
  if (
    isAbsolute(trimmed) ||
    PATH_SEP.test(trimmed) ||
    trimmed === "." ||
    trimmed === ".."
  ) {
    return resolveSelectorPath(trimmed, cwd, ctx) ?? notFound();
  }
  const matches = ctx.inventory.filter((e) => basename(e.root) === trimmed);
  const [sole] = matches;
  if (matches.length === 1 && sole) {
    return ok(rec(sole, "basename"));
  }
  if (matches.length > 1) {
    return fail(
      "ambiguous_workspace",
      `Workspace selector "${trimmed}" matched ${String(matches.length)} workspaces.`,
      "Pass a workspace ID or full path to disambiguate.",
      matches.map(({ id, root }) => ({ id, root }))
    );
  }
  return resolveSelectorPath(trimmed, cwd, ctx) ?? notFound();
}

function resolveRoots(
  roots: readonly string[],
  ctx: Ctx
): WorkspaceResolutionResult | undefined {
  const unique = new Map<string, ResolvedWorkspace>();
  for (const raw of roots) {
    let p = raw;
    if (raw.startsWith("file://")) {
      try {
        p = fileURLToPath(raw);
      } catch {
        p = raw;
      }
    }
    const w = isAbsolute(p) ? resolveDir(p, "roots", ctx) : undefined;
    if (w) {
      const key = w.kind === "recorded" ? w.entry.id : w.id;
      if (!unique.has(key)) {
        unique.set(key, w);
      }
    }
  }
  const sole = unique.values().next().value;
  if (unique.size === 1 && sole) {
    return ok(sole);
  }
  if (unique.size > 1) {
    return fail(
      "ambiguous_workspace",
      `Multiple workspaces matched the provided roots (${String(unique.size)} found).`,
      "Pass an explicit workspace selector to choose one workspace.",
      [...unique.values()].map((w) =>
        w.kind === "recorded"
          ? { id: w.entry.id, root: w.entry.root }
          : { id: w.id, root: w.root }
      )
    );
  }
  return undefined;
}

function resolveSole(
  inventory: readonly WorkspaceInventoryEntry[]
): WorkspaceResolutionResult {
  const hosted = inventory.filter((e) => e.hosted);
  const [soleHosted] = hosted;
  if (hosted.length === 1 && soleHosted) {
    return ok(rec(soleHosted, "sole_hosted"));
  }
  const [sole] = inventory;
  if (hosted.length === 0 && inventory.length === 1 && sole) {
    return ok(rec(sole, "sole_recorded"));
  }
  return fail(
    "workspace_required",
    inventory.length === 0
      ? "No workspace found for the current directory and no workspaces are registered."
      : `Could not determine which workspace to use (${String(inventory.length)} registered).`,
    inventory.length === 0
      ? "Run from a directory with .foundry/marbles or start a workspace first."
      : "Pass an explicit workspace ID, path, or name.",
    inventory.length > 0
      ? inventory.map(({ id, root }) => ({ id, root }))
      : undefined
  );
}

export function resolveWorkspace(
  inventory: readonly WorkspaceInventoryEntry[],
  input: WorkspaceResolutionInput
): WorkspaceResolutionResult {
  if (input.cwd !== undefined && !isAbsolute(input.cwd)) {
    return fail(
      "not_found",
      `Working directory "${input.cwd}" must be an absolute path.`,
      "Pass an absolute path for cwd."
    );
  }
  const ctx: Ctx = {
    ...walkOpts(input),
    indexed: inventory.map((entry) => {
      const root = canon(entry.root);
      return { depth: depthOf(root), entry, id: entry.id, root };
    }),
    inventory,
  };
  if (input.selector !== undefined) {
    return resolveSelector(input.selector, input.cwd, ctx);
  }
  if (input.source !== undefined) {
    if (!isAbsolute(input.source) && input.cwd === undefined) {
      return fail(
        "not_found",
        `Relative source "${input.source}" requires a working directory.`,
        "Pass an absolute source path or provide cwd."
      );
    }
    const placed = canonicalWorkspacePlacement(input.source, input.cwd, {
      ...ctx,
      exactSource: true,
    });
    const existing = ctx.indexed.find((i) => i.root === placed.root);
    return ok(
      existing
        ? rec(existing.entry, "source")
        : disc(placed.root, placed.config, "source")
    );
  }
  const rootsResult = input.roots?.length
    ? resolveRoots(input.roots, ctx)
    : undefined;
  if (rootsResult) {
    return rootsResult;
  }
  const cwdMatch =
    input.cwd === undefined ? undefined : resolveDir(input.cwd, "cwd", ctx);
  return cwdMatch ? ok(cwdMatch) : resolveSole(inventory);
}
