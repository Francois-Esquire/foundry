import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, step, workspace } from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { expect, it } from "vitest";
import { releaseEngine, setHost } from "~/authoring/runtime";
import {
  ensureWorktreeDir,
  localWorkspaces,
  nodeGitAt,
} from "~/host/workspaces";
import { WorkspacesManager } from "~/lib/managers/workspaces";
import type { ExecutionContext } from "~/lib/runs/context";
import { activeContext } from "~/lib/runs/context";
import type { Current } from "~/lib/runs/scope";
import { current } from "~/lib/runs/scope";
import { startEngine } from "./helpers/engine";
import { openFeed } from "./helpers/feed";
import { seedRepository } from "./helpers/repository";

const contextOf = (workspaceId: string, cwd: string): ExecutionContext => ({
  cwd,
  environment: {},
  workspaceId,
});

it("runs a worktree callback as its own engine's work inside another engine's run", async () => {
  const root = await seedRepository();
  const home = mkdtempSync(join(tmpdir(), "marbles-worktrees-"));
  const mine = contextOf("mine", root);
  const theirs = contextOf("theirs", "/elsewhere");
  const manager = new WorkspacesManager({
    catalogue: localWorkspaces({}),
    context: mine,
    ensureDir: ensureWorktreeDir,
    gitAt: nodeGitAt(),
    root,
    worktreeHome: home,
  });
  const foreign = { bindings: { context: theirs }, cwd: "/elsewhere" };
  try {
    const seen = await current.run(foreign as unknown as Current, () =>
      manager.current.git.withWorktree({ base: "main" }, () =>
        Promise.resolve({
          context: activeContext(),
          store: current.getStore(),
        })
      )
    );
    expect(seen.store).toBeUndefined();
    expect(seen.context).toBe(mine);
  } finally {
    await manager.close();
    rmSync(home, { force: true, recursive: true });
    rmSync(root, { force: true, recursive: true });
  }
});

it("keeps its own run and moves it into the worktree", async () => {
  const root = await seedRepository();
  const home = mkdtempSync(join(tmpdir(), "marbles-worktrees-"));
  const mine = contextOf("mine", root);
  const manager = new WorkspacesManager({
    catalogue: localWorkspaces({}),
    context: mine,
    ensureDir: ensureWorktreeDir,
    gitAt: nodeGitAt(),
    root,
    worktreeHome: home,
  });
  const own = { bindings: { context: mine }, cwd: root };
  try {
    const seen = await current.run(own as unknown as Current, () =>
      manager.current.git.withWorktree({ base: "main" }, (worktree) =>
        Promise.resolve({ root: worktree.root, store: current.getStore() })
      )
    );
    expect(seen.store?.bindings).toBe(own.bindings);
    expect(seen.store?.cwd).toBe(seen.root);
    expect(seen.store?.workspace?.root).toBe(seen.root);
    expect(seen.store?.worktree?.root).toBe(seen.root);
  } finally {
    await manager.close();
    rmSync(home, { force: true, recursive: true });
    rmSync(root, { force: true, recursive: true });
  }
});

it("exposes flattened workspace file helpers and scopes ambient workspace, run, and git inside withWorktree", async () => {
  const root = realpathSync(await seedRepository());
  mkdirSync(join(root, ".foundry"), { recursive: true });
  writeFileSync(join(root, ".foundry", "briefing.json"), '{"ok":true}\n');
  writeFileSync(join(root, "notes.md"), "initial notes\n");
  writeFileSync(join(root, "pixel.bin"), new Uint8Array([0x00, 0x01, 0x02]));

  const inspect = step("inspect-workspace").do(async () => {
    const outerRoot = workspace.root;
    const aliasMatches = workspace.current.root === outerRoot;
    const files = await workspace.files();
    const readme = await workspace.readText("README.md");
    const notes = await workspace.readText("notes.md");
    const dotfile = await workspace.readText(".foundry/briefing.json");
    const missing = await workspace.readText("does-not-exist.md");
    const bytes = await workspace.readBytes("pixel.bin");
    const byPath = await workspace.read("notes.md");

    const zeroOptions = await workspace.withWorktree(async (wt) => {
      await wt.write("notes.md", "worktree edit\n");
      await wt.write("nested/bin.dat", new Uint8Array([0x00, 0xff, 0x42]));
      const execRoot = realpathSync(
        (await run.exec(["git", "rev-parse", "--show-toplevel"])).stdout.trim()
      );
      return {
        ambientMatchesWt: workspace.root === wt.root,
        ambientNotes: await workspace.readText("notes.md"),
        branch: wt.branch,
        currentMatchesWt: workspace.current.root === wt.root,
        dirty: await wt.git.isDirty(),
        execRootMatchesWt: execRoot === wt.root,
        head: await wt.git.head(),
        nestedBin: Array.from(
          (await workspace.readBytes("nested/bin.dat")) ?? []
        ),
        repoMatchesOuter: realpathSync(wt.repository) === outerRoot,
        runCwdMatchesWt: run.cwd === wt.root,
        runWorkspaceMatchesWt: run.workspace?.root === wt.root,
        runWorktreeMatchesWt: run.worktree?.root === wt.root,
        wtNotes: await wt.readText("notes.md"),
      };
    });

    const firstPass = await workspace.withWorktree(
      { branch: "feat/revise", reuse: true },
      async (wt) => {
        await wt.write("feature.txt", "pass 1\n");
        await run.exec(["git", "add", "feature.txt"]);
        await run.exec(["git", "commit", "-m", "pass 1"]);
        return { branch: wt.branch, head: await wt.git.head() };
      }
    );

    const secondPass = await workspace.withWorktree(
      { branch: "feat/revise", reuse: true },
      async (wt) => {
        const status = await wt.git.status();
        return {
          branch: wt.branch,
          detached: status.kind === "repository" ? status.detached : null,
          featureText: await workspace.readText("feature.txt"),
          head: await wt.git.head(),
        };
      }
    );

    return {
      aliasMatches,
      byPathKind: byPath.kind,
      bytesLength: bytes?.byteLength,
      dotfile,
      fileCount: files.length,
      firstPass,
      missing,
      notes,
      outerNotesAfter: await workspace.readText("notes.md"),
      outerRootAfter: workspace.root === outerRoot,
      readme,
      secondPass,
      zeroOptions,
    };
  });

  const catalog = Catalog.collect([inspect]);
  const store = openFeed(undefined, { id: "ws-ergonomics", root });
  const engine = await startEngine({
    artifacts: store.artifacts,
    catalog,
    git: {},
    root,
    workspaceId: "ws-ergonomics",
  });
  setHost(engine, catalog);
  try {
    const result = await run.invoke(inspect);
    expect(result.aliasMatches, "workspace.current aliases workspace").toBe(
      true
    );
    expect(result.fileCount, "files() lists workspace files").toBeGreaterThan(
      0
    );
    expect(result.readme, "readText README.md").toBeTruthy();
    expect(result.notes, "readText notes.md").toBe("initial notes\n");
    expect(result.dotfile, "readText reads ignored .foundry file").toBe(
      '{"ok":true}\n'
    );
    expect(result.missing, "readText returns null when missing").toBeNull();
    expect(result.bytesLength, "readBytes returns raw bytes").toBe(3);
    expect(result.byPathKind, "read() accepts repo-relative path").toBe("text");
    expect(result.zeroOptions, "withWorktree without options").toMatchObject({
      ambientMatchesWt: true,
      ambientNotes: "worktree edit\n",
      branch: null,
      currentMatchesWt: true,
      dirty: true,
      execRootMatchesWt: true,
      nestedBin: [0x00, 0xff, 0x42],
      repoMatchesOuter: true,
      runCwdMatchesWt: true,
      runWorkspaceMatchesWt: true,
      runWorktreeMatchesWt: true,
      wtNotes: "worktree edit\n",
    });
    expect(result.firstPass.branch, "first reuse pass creates branch").toBe(
      "feat/revise"
    );
    expect(result.secondPass, "second reuse pass checks out branch").toEqual({
      branch: "feat/revise",
      detached: false,
      featureText: "pass 1\n",
      head: result.firstPass.head,
    });
    expect(result.outerRootAfter, "ambient workspace reverts after exit").toBe(
      true
    );
    expect(
      result.outerNotesAfter,
      "worktree edit did not mutate main checkout"
    ).toBe("initial notes\n");
  } finally {
    await engine.dispose();
    releaseEngine(engine);
    rmSync(root, { force: true, recursive: true });
  }
});
