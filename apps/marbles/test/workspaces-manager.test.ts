import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, run, step, workspace } from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { expect, it } from "vitest";
import { releaseEngine, setHost } from "~/authoring/runtime";
import {
  ensureWorktreeDir,
  localWorkspaces,
  nodeGitAt,
} from "~/host/workspaces";
import { runInWorktree } from "~/lib/managers/scoped-worktrees";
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
      runInWorktree(manager.current.git, { base: "main" }, () =>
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
      runInWorktree(manager.current.git, { base: "main" }, (worktree) =>
        Promise.resolve({ root: worktree.root, store: current.getStore() })
      )
    );
    expect(seen.store?.bindings).toBe(own.bindings);
    expect(seen.store?.cwd).toBe(seen.root);
  } finally {
    await manager.close();
    rmSync(home, { force: true, recursive: true });
    rmSync(root, { force: true, recursive: true });
  }
});

it("exposes flattened workspace file helpers and keeps workspace.current as alias", async () => {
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

    await workspace.write("notes.md", "updated notes\n");
    await workspace.write("nested/bin.dat", new Uint8Array([0x00, 0xff, 0x42]));
    const updatedNotes = await workspace.readText("notes.md");
    const nestedBin = Array.from(
      (await workspace.readBytes("nested/bin.dat")) ?? []
    );
    const gitStatus = await git.status();

    return {
      aliasMatches,
      byPathKind: byPath.kind,
      bytesLength: bytes?.byteLength,
      dotfile,
      fileCount: files.length,
      gitKind: gitStatus.kind,
      missing,
      nestedBin,
      notes,
      readme,
      updatedNotes,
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
    expect(result.updatedNotes, "write() overwrites existing file").toBe(
      "updated notes\n"
    );
    expect(result.nestedBin, "write() creates nested binary file").toEqual([
      0x00, 0xff, 0x42,
    ]);
    expect(result.gitKind, "git exposes repository handle").toBe("repository");
  } finally {
    await engine.dispose();
    releaseEngine(engine);
    rmSync(root, { force: true, recursive: true });
  }
});
