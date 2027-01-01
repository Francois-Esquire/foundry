import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { sha256HexSync } from "~/lib/shared/hash";
import {
  canonicalWorkspacePlacement,
  resolveWorkspace,
  type WorkspaceInventoryEntry,
} from "~/process/resolve";
import { realPathOf, workspaceStorage } from "~/storage/workspace";
import { DEFAULT_SOURCE } from "~/workspace/source";

const tempRoots: string[] = [];

function makeTempDir(prefix = "marbles-resolve-"): string {
  const dir = realPathOf(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

function idFor(root: string): string {
  return sha256HexSync(realPathOf(root)).slice(0, 12);
}

function makeProject(
  root: string,
  kind: "default" | "legacy" = "default"
): string {
  mkdirSync(root, { recursive: true });
  if (kind === "legacy") {
    const file = join(root, "marbles.config.ts");
    writeFileSync(file, "export default {};\n");
    return realPathOf(file);
  }
  const sourceDir = join(root, ".foundry", "marbles");
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, "index.ts"), "export default {};\n");
  return realPathOf(sourceDir);
}

function entryFor(
  root: string,
  overrides: Partial<WorkspaceInventoryEntry> = {}
): WorkspaceInventoryEntry {
  const canonical = realPathOf(root);
  return {
    config: null,
    hosted: true,
    id: idFor(canonical),
    root: canonical,
    state: "ready",
    ...overrides,
  };
}

function git(cwd: string, args: readonly string[]): void {
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_AUTHOR_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
    },
    stdio: "pipe",
  });
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      rmSync(dir, { force: true, recursive: true });
    }
  }
});

describe("resolveWorkspace", () => {
  it("resolves explicit selectors by id, path, and basename without inventing workspaces or hijacking bare names", () => {
    const base = makeTempDir();
    const alphaRoot = join(base, "team-a", "alpha");
    const alphaConfig = makeProject(alphaRoot);
    const alphaSub = join(alphaRoot, "packages", "web");
    const alphaSrcDir = join(alphaRoot, "src");
    mkdirSync(alphaSub, { recursive: true });
    mkdirSync(alphaSrcDir, { recursive: true });

    const namedSrcRoot = join(base, "other", "src");
    makeProject(namedSrcRoot);

    const betaOneRoot = join(base, "team-a", "beta");
    const betaTwoRoot = join(base, "team-b", "beta");
    makeProject(betaOneRoot);
    makeProject(betaTwoRoot);

    const deletedRoot = join(base, "deleted-repo");
    const legacyWorktreeRoot = join(base, "legacy", ".worktrees", "old-branch");
    const plainDir = join(base, "plain-dir");
    mkdirSync(plainDir, { recursive: true });

    const alpha = entryFor(alphaRoot, { config: alphaConfig });
    const namedSrc = entryFor(namedSrcRoot);
    const betaOne = entryFor(betaOneRoot);
    const betaTwo = entryFor(betaTwoRoot, { hosted: false, state: "stopped" });
    const deleted = entryFor(deletedRoot, {
      hosted: false,
      id: "deadbeef0001",
      state: "stopped",
    });
    const legacyWt = entryFor(legacyWorktreeRoot, {
      hosted: false,
      id: "legacywt0001",
      state: "stopped",
    });
    const inventory = [alpha, namedSrc, betaOne, betaTwo, deleted, legacyWt];

    expect(
      resolveWorkspace(inventory, { cwd: alphaRoot, selector: legacyWt.id }),
      "exact legacy worktree id"
    ).toEqual({
      ok: true,
      workspace: {
        entry: legacyWt,
        kind: "recorded",
        matchedBy: "id",
      },
    });

    expect(
      resolveWorkspace(inventory, { selector: alphaSub }),
      "absolute path inside workspace"
    ).toEqual({
      ok: true,
      workspace: {
        entry: alpha,
        kind: "recorded",
        matchedBy: "path",
      },
    });

    expect(
      resolveWorkspace(inventory, {
        cwd: join(base, "team-a"),
        selector: "./alpha/packages/web",
      }),
      "relative path resolved against cwd"
    ).toEqual({
      ok: true,
      workspace: {
        entry: alpha,
        kind: "recorded",
        matchedBy: "path",
      },
    });

    expect(
      resolveWorkspace(inventory, { selector: deletedRoot }),
      "deleted recorded root path"
    ).toEqual({
      ok: true,
      workspace: {
        entry: deleted,
        kind: "recorded",
        matchedBy: "path",
      },
    });

    expect(
      resolveWorkspace(inventory, { selector: plainDir }),
      "unrelated directory returns not_found instead of inventing a workspace"
    ).toMatchObject({
      error: { code: "not_found" },
      ok: false,
    });

    expect(
      resolveWorkspace(inventory, { cwd: alphaRoot, selector: "src" }),
      "bare selector picks recorded workspace named src even when ./src exists under cwd"
    ).toEqual({
      ok: true,
      workspace: {
        entry: namedSrc,
        kind: "recorded",
        matchedBy: "basename",
      },
    });

    expect(
      resolveWorkspace(inventory, { cwd: alphaRoot, selector: "./src" }),
      "explicit path selector ./src resolves against cwd"
    ).toEqual({
      ok: true,
      workspace: {
        entry: alpha,
        kind: "recorded",
        matchedBy: "path",
      },
    });

    expect(
      resolveWorkspace(inventory, { selector: "alpha" }),
      "unique basename match"
    ).toEqual({
      ok: true,
      workspace: {
        entry: alpha,
        kind: "recorded",
        matchedBy: "basename",
      },
    });

    expect(
      resolveWorkspace(inventory, { selector: "beta" }),
      "duplicate basename ambiguity"
    ).toMatchObject({
      error: {
        candidates: [
          { id: betaOne.id, root: betaOneRoot },
          { id: betaTwo.id, root: betaTwoRoot },
        ],
        code: "ambiguous_workspace",
      },
      ok: false,
    });

    expect(
      resolveWorkspace([alpha], {
        cwd: alphaRoot,
        roots: [alphaRoot],
        selector: "does-not-exist",
      }),
      "invalid selector never falls back to cwd, roots, or sole workspace"
    ).toMatchObject({
      error: { code: "not_found" },
      ok: false,
    });

    expect(
      resolveWorkspace([alpha], { cwd: alphaRoot, selector: "   " }),
      "blank selector never falls back"
    ).toMatchObject({
      error: { code: "not_found" },
      ok: false,
    });

    expect(
      resolveWorkspace([alpha], { cwd: "relative/dir" }),
      "relative cwd is rejected"
    ).toMatchObject({
      error: { code: "not_found" },
      ok: false,
    });
  });

  it("enforces deepest-root precedence before hosting/readiness and resolves explicit sources", () => {
    const base = makeTempDir();
    const repoRoot = join(base, "repo");
    const repoConfig = makeProject(repoRoot);
    const nestedUnregistered = join(repoRoot, "docs");
    const nestedConfig = makeProject(nestedUnregistered);
    const nestedSrc = join(nestedUnregistered, "src");
    mkdirSync(nestedSrc, { recursive: true });

    const legacyNested = join(repoRoot, "legacy-app");
    const legacyConfig = makeProject(legacyNested, "legacy");
    const legacySub = join(legacyNested, "lib");
    mkdirSync(legacySub, { recursive: true });

    const stoppedNested = join(repoRoot, "stopped-pkg");
    mkdirSync(join(stoppedNested, "src"), { recursive: true });

    const repoEntry = entryFor(repoRoot, {
      config: repoConfig,
      hosted: true,
      state: "ready",
    });
    const stoppedEntry = entryFor(stoppedNested, {
      config: null,
      hosted: false,
      state: "stopped",
    });
    const inventory = [repoEntry, stoppedEntry];

    expect(
      resolveWorkspace(inventory, { cwd: nestedSrc }),
      "unregistered nested .foundry/marbles beats hosted parent"
    ).toEqual({
      ok: true,
      workspace: {
        config: nestedConfig,
        id: idFor(nestedUnregistered),
        kind: "discovered",
        matchedBy: "cwd",
        root: nestedUnregistered,
      },
    });

    expect(
      resolveWorkspace(inventory, { cwd: legacySub }),
      "unregistered nested marbles.config.ts beats hosted parent"
    ).toEqual({
      ok: true,
      workspace: {
        config: legacyConfig,
        id: idFor(legacyNested),
        kind: "discovered",
        matchedBy: "cwd",
        root: legacyNested,
      },
    });

    expect(
      resolveWorkspace(inventory, { cwd: join(stoppedNested, "src") }),
      "stopped registered nested workspace beats hosted parent"
    ).toEqual({
      ok: true,
      workspace: {
        entry: stoppedEntry,
        kind: "recorded",
        matchedBy: "cwd",
      },
    });

    expect(
      resolveWorkspace(inventory, {
        cwd: legacyNested,
        source: DEFAULT_SOURCE,
      }),
      "explicit DEFAULT_SOURCE resolves legacy marbles.config.ts"
    ).toEqual({
      ok: true,
      workspace: {
        config: legacyConfig,
        id: idFor(legacyNested),
        kind: "discovered",
        matchedBy: "source",
        root: legacyNested,
      },
    });

    expect(
      resolveWorkspace(inventory, { source: join(repoConfig, "index.ts") }),
      "explicit source file inside .foundry/marbles maps to workspace root"
    ).toEqual({
      ok: true,
      workspace: {
        entry: repoEntry,
        kind: "recorded",
        matchedBy: "source",
      },
    });

    expect(
      resolveWorkspace(inventory, { source: "./.foundry/marbles" }),
      "relative source without cwd returns not_found"
    ).toMatchObject({
      error: { code: "not_found" },
      ok: false,
    });
  });

  it("ignores daemon state dir under homeDir and stateRoot during upward source discovery", () => {
    const base = makeTempDir();
    const fakeHome = join(base, "home");
    makeProject(fakeHome);
    const subdir = join(fakeHome, "notes", "scratch");
    mkdirSync(subdir, { recursive: true });

    const realRepo = join(fakeHome, "projects", "app");
    const realConfig = makeProject(realRepo);
    const realEntry = entryFor(realRepo, { config: realConfig });

    expect(
      resolveWorkspace([realEntry], { cwd: subdir, homeDir: fakeHome }),
      "cwd under fake home with ~/.foundry/marbles falls through to sole hosted workspace"
    ).toEqual({
      ok: true,
      workspace: {
        entry: realEntry,
        kind: "recorded",
        matchedBy: "sole_hosted",
      },
    });

    expect(
      resolveWorkspace([], { cwd: subdir, homeDir: fakeHome }),
      "cwd under fake home with empty inventory returns workspace_required"
    ).toMatchObject({
      error: { code: "workspace_required" },
      ok: false,
    });

    const customStateParent = join(base, "custom-state-parent");
    const customStateDir = makeProject(customStateParent);
    const customSub = join(customStateParent, "nested");
    mkdirSync(customSub, { recursive: true });

    expect(
      resolveWorkspace([], {
        cwd: customSub,
        homeDir: fakeHome,
        marblesDir: customStateDir,
      }),
      "custom stateRoot is skipped during upward discovery"
    ).toMatchObject({
      error: { code: "workspace_required" },
      ok: false,
    });
  });

  it("maps internal and external Git worktrees consistently in resolveWorkspace and canonicalWorkspacePlacement", () => {
    const base = makeTempDir();
    const primaryRoot = join(base, "deep", "nested", "repo");
    const primaryConfig = makeProject(primaryRoot);
    const sharedNestedPrimary = join(primaryRoot, "packages", "docs");
    const sharedNestedConfig = makeProject(sharedNestedPrimary);
    mkdirSync(join(primaryRoot, "src"), { recursive: true });
    writeFileSync(join(primaryRoot, "src", "main.ts"), "export const x = 1;\n");

    git(primaryRoot, ["init", "-b", "main"]);
    git(primaryRoot, ["add", "."]);
    git(primaryRoot, ["commit", "-m", "initial"]);

    const internalWt = join(primaryRoot, ".worktrees", "feat-internal");
    git(primaryRoot, ["worktree", "add", "-b", "feat-internal", internalWt]);

    const externalWt = join(base, "wt-ext");
    git(primaryRoot, ["worktree", "add", "-b", "feat-external", externalWt]);

    const stateDir = join(base, "state");
    const expectedPrimaryId = workspaceStorage(stateDir, primaryRoot).id;
    const primaryEntry = entryFor(primaryRoot, {
      config: primaryConfig,
      id: expectedPrimaryId,
    });
    const legacyInternalWtEntry = entryFor(internalWt, {
      hosted: false,
      id: "oldwt1234567",
      state: "stopped",
    });
    const inventory = [primaryEntry, legacyInternalWtEntry];

    expect(
      resolveWorkspace(inventory, { cwd: join(internalWt, "src") }),
      "internal worktree cwd maps to primary checkout"
    ).toEqual({
      ok: true,
      workspace: {
        entry: primaryEntry,
        kind: "recorded",
        matchedBy: "cwd",
      },
    });

    expect(
      resolveWorkspace(inventory, { cwd: join(externalWt, "src") }),
      "external worktree cwd maps to primary checkout"
    ).toEqual({
      ok: true,
      workspace: {
        entry: primaryEntry,
        kind: "recorded",
        matchedBy: "cwd",
      },
    });

    expect(
      resolveWorkspace(inventory, {
        cwd: internalWt,
        selector: legacyInternalWtEntry.id,
      }),
      "explicit legacy worktree id still resolves directly"
    ).toEqual({
      ok: true,
      workspace: {
        entry: legacyInternalWtEntry,
        kind: "recorded",
        matchedBy: "id",
      },
    });

    expect(
      resolveWorkspace(inventory, {
        cwd: join(externalWt, "packages", "docs"),
      }),
      "nested project present in primary maps to primary nested root"
    ).toEqual({
      ok: true,
      workspace: {
        config: sharedNestedConfig,
        id: idFor(sharedNestedPrimary),
        kind: "discovered",
        matchedBy: "cwd",
        root: sharedNestedPrimary,
      },
    });

    const wtOnlyNested = join(externalWt, "new-feature");
    const wtOnlyConfig = makeProject(wtOnlyNested);
    const wtOnlySub = join(wtOnlyNested, "sub");
    mkdirSync(wtOnlySub, { recursive: true });

    expect(
      resolveWorkspace(inventory, { cwd: wtOnlySub }),
      "worktree-only nested project is preserved and beats hosted primary root"
    ).toEqual({
      ok: true,
      workspace: {
        config: wtOnlyConfig,
        id: idFor(wtOnlyNested),
        kind: "discovered",
        matchedBy: "cwd",
        root: wtOnlyNested,
      },
    });

    const outsideRoot = join(base, "outside-project");
    makeProject(outsideRoot);
    symlinkSync(outsideRoot, join(primaryRoot, "linked-outside"));
    const wtLinkedDir = join(externalWt, "linked-outside");
    mkdirSync(wtLinkedDir, { recursive: true });
    expect(
      resolveWorkspace(inventory, { cwd: wtLinkedDir }),
      "primary checkout symlink escaping primaryRoot never redirects worktree resolution outside the repo"
    ).toEqual({
      ok: true,
      workspace: {
        entry: primaryEntry,
        kind: "recorded",
        matchedBy: "cwd",
      },
    });

    symlinkSync(outsideRoot, join(sharedNestedPrimary, "linked-outside"));
    const wtNestedLinkedDir = join(
      externalWt,
      "packages",
      "docs",
      "linked-outside"
    );
    mkdirSync(wtNestedLinkedDir, { recursive: true });
    expect(
      resolveWorkspace(inventory, { cwd: wtNestedLinkedDir }),
      "escaping symlink below a shared nested project resolves to the nested project, not primaryRoot or the symlink target"
    ).toEqual({
      ok: true,
      workspace: {
        config: sharedNestedConfig,
        id: idFor(sharedNestedPrimary),
        kind: "discovered",
        matchedBy: "cwd",
        root: sharedNestedPrimary,
      },
    });

    const internalWtSource = join(internalWt, ".foundry", "marbles");
    expect(
      canonicalWorkspacePlacement(internalWtSource, undefined),
      "canonicalWorkspacePlacement maps implicit internal worktree source to primary"
    ).toEqual({
      config: primaryConfig,
      configPath: primaryConfig,
      root: primaryRoot,
    });
    expect(
      canonicalWorkspacePlacement(internalWtSource, undefined, {
        exactSource: true,
      }),
      "canonicalWorkspacePlacement preserves explicit internal worktree source"
    ).toEqual({
      config: internalWtSource,
      configPath: internalWtSource,
      root: internalWt,
    });
    expect(
      resolveWorkspace(inventory, { source: internalWtSource }),
      "resolveWorkspace honors explicit internal worktree source"
    ).toEqual({
      ok: true,
      workspace: {
        entry: legacyInternalWtEntry,
        kind: "recorded",
        matchedBy: "source",
      },
    });
    expect(
      resolveWorkspace(inventory, { selector: internalWt }),
      "resolveWorkspace honors explicit registered worktree path selector"
    ).toEqual({
      ok: true,
      workspace: {
        entry: legacyInternalWtEntry,
        kind: "recorded",
        matchedBy: "path",
      },
    });

    const externalWtSource = join(externalWt, ".foundry", "marbles");
    expect(
      canonicalWorkspacePlacement(externalWtSource, undefined),
      "canonicalWorkspacePlacement maps implicit external worktree source to primary"
    ).toEqual({
      config: primaryConfig,
      configPath: primaryConfig,
      root: primaryRoot,
    });
    expect(
      canonicalWorkspacePlacement(externalWtSource, undefined, {
        exactSource: true,
      }),
      "canonicalWorkspacePlacement preserves explicit external worktree source"
    ).toEqual({
      config: externalWtSource,
      configPath: externalWtSource,
      root: externalWt,
    });
    expect(
      resolveWorkspace(inventory, { source: externalWtSource }),
      "resolveWorkspace discovers explicit external worktree source instead of redirecting to primary"
    ).toEqual({
      ok: true,
      workspace: {
        config: externalWtSource,
        id: idFor(externalWt),
        kind: "discovered",
        matchedBy: "source",
        root: externalWt,
      },
    });

    expect(
      canonicalWorkspacePlacement(wtOnlyConfig, undefined),
      "canonicalWorkspacePlacement preserves worktree-only nested project"
    ).toEqual({
      config: wtOnlyConfig,
      configPath: wtOnlyConfig,
      root: wtOnlyNested,
    });
    expect(
      resolveWorkspace(inventory, { source: wtOnlyConfig }),
      "resolveWorkspace agrees with canonicalWorkspacePlacement for worktree-only nested project"
    ).toEqual({
      ok: true,
      workspace: {
        config: wtOnlyConfig,
        id: idFor(wtOnlyNested),
        kind: "discovered",
        matchedBy: "source",
        root: wtOnlyNested,
      },
    });
  });

  it("deduplicates MCP roots, reports multi-root ambiguity, and applies sole-workspace fallbacks", () => {
    const base = makeTempDir();
    const repoA = join(base, "repo-a");
    const repoAConfig = makeProject(repoA);
    const repoASub1 = join(repoA, "pkg-1");
    const repoASub2 = join(repoA, "pkg-2");
    mkdirSync(repoASub1, { recursive: true });
    mkdirSync(repoASub2, { recursive: true });

    const repoB = join(base, "repo-b");
    makeProject(repoB);

    const unrelated = join(base, "scratch");
    mkdirSync(unrelated, { recursive: true });

    const entryA = entryFor(repoA, {
      config: repoAConfig,
      hosted: true,
      state: "ready",
    });
    const entryBHosted = entryFor(repoB, { hosted: true, state: "ready" });
    const entryBStopped = entryFor(repoB, { hosted: false, state: "stopped" });
    const entryAStopped = entryFor(repoA, {
      config: repoAConfig,
      hosted: false,
      state: "stopped",
    });

    expect(
      resolveWorkspace([entryA, entryBHosted], {
        cwd: unrelated,
        roots: [pathToFileURL(repoASub1).href, repoASub2, unrelated],
      }),
      "multiple roots in the same workspace deduplicate to one workspace"
    ).toEqual({
      ok: true,
      workspace: {
        entry: entryA,
        kind: "recorded",
        matchedBy: "roots",
      },
    });

    expect(
      resolveWorkspace([entryA, entryBHosted], {
        cwd: unrelated,
        roots: [repoA, repoB],
      }),
      "roots matching distinct workspaces return ambiguous_workspace"
    ).toMatchObject({
      error: {
        candidates: [
          { id: entryA.id, root: repoA },
          { id: entryBHosted.id, root: repoB },
        ],
        code: "ambiguous_workspace",
      },
      ok: false,
    });

    expect(
      resolveWorkspace([entryA, entryBStopped], {
        cwd: unrelated,
        roots: [unrelated],
      }),
      "sole hosted fallback when unmatched by roots and cwd"
    ).toEqual({
      ok: true,
      workspace: {
        entry: entryA,
        kind: "recorded",
        matchedBy: "sole_hosted",
      },
    });

    expect(
      resolveWorkspace([entryAStopped], { cwd: unrelated }),
      "sole recorded fallback when 0 hosted and 1 recorded"
    ).toEqual({
      ok: true,
      workspace: {
        entry: entryAStopped,
        kind: "recorded",
        matchedBy: "sole_recorded",
      },
    });

    expect(
      resolveWorkspace([entryA, entryBHosted], { cwd: unrelated }),
      "workspace_required when multiple hosted workspaces exist"
    ).toMatchObject({
      error: {
        candidates: [
          { id: entryA.id, root: repoA },
          { id: entryBHosted.id, root: repoB },
        ],
        code: "workspace_required",
      },
      ok: false,
    });

    expect(
      resolveWorkspace([entryAStopped, entryBStopped], { cwd: unrelated }),
      "workspace_required when 0 hosted and multiple recorded workspaces exist"
    ).toMatchObject({
      error: { code: "workspace_required" },
      ok: false,
    });

    expect(
      resolveWorkspace([], { cwd: unrelated }),
      "workspace_required when no workspaces exist"
    ).toMatchObject({
      error: { code: "workspace_required" },
      ok: false,
    });
  });
});
