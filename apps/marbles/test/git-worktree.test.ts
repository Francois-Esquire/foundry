import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createContainers } from "@foundry/sandbox/node";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createFakeDriver } from "@foundry/sandbox/testing";
import {
  git,
  run,
  sandbox,
  step,
  workflow,
  worktree,
} from "@foundry.sh/marbles";
import { afterEach, describe, expect, it } from "vitest";
import { localWorkspaces } from "~/host/workspaces";
import type { Engine } from "~/lib/engine";
import { startEngine } from "./helpers/engine";
import { seedRepository } from "./helpers/repository";

const engines: Engine[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

describe("top-level git and worktree resources", () => {
  it("sweeps git reads, worktree.create with await using, reuse, exec, workspace files, and idempotent remove", async () => {
    const root = await seedRepository();
    dirs.push(root);

    let disposedRoot = "";
    let reusedBranchHead = "";
    let escapedWorktree:
      | Awaited<ReturnType<typeof worktree.create>>
      | undefined;

    const sweep = step("git-worktree-sweep").do(async () => {
      const initialHead = await git.head();
      expect(git.root, "ambient git root").toBe(root);
      expect(await git.isDirty(), "initial repo clean").toBe(false);
      expect(await git.hasBranch("main"), "has main branch").toBe(true);
      expect(await git.hasBranch("feat/missing"), "missing branch").toBe(false);
      expect(await git.status(), "initial status").toMatchObject({
        branch: "main",
        detached: false,
        kind: "repository",
        paths: [],
      });
      expect(
        await git.listWorktrees(),
        "no active worktrees initially"
      ).toEqual([]);
      expect(worktree.current, "no declarative worktree").toBeNull();
      expect(await worktree.list(), "worktree.list initially empty").toEqual(
        []
      );

      {
        await using wt = await worktree.create();
        disposedRoot = wt.root;
        expect(wt.branch, "default worktree is detached").toBeNull();
        expect(wt.repository, "worktree repository").toBe(root);
        expect(await wt.git.head(), "default base is HEAD").toBe(initialHead);
        expect(await wt.git.isDirty(), "fresh worktree clean").toBe(false);
        expect(
          (await worktree.list()).map((entry) => entry.root),
          "listed while open"
        ).toContain(wt.root);
        expect(
          (await git.listWorktrees()).map((entry) => entry.root),
          "git.listWorktrees matches"
        ).toContain(wt.root);

        const pwd = await wt.exec(["pwd"]);
        expect(pwd.stdout.trim(), "wt.exec runs in wt.root").toBe(wt.root);

        const files = await wt.files();
        expect(
          files.map((file) => file.path),
          "wt.files() reads worktree"
        ).toContain("README.md");
        const readme = files.find((file) => file.path === "README.md");
        expect(readme, "README entry exists").toBeDefined();
        if (readme !== undefined) {
          expect(
            await wt.read(readme.id),
            "wt.read() reads worktree file"
          ).toMatchObject({ kind: "text", text: "seed\n" });
        }

        await writeFile(join(wt.root, "scratch.txt"), "dirty\n");
        expect(await wt.git.isDirty(), "worktree dirty after write").toBe(true);
        expect(await git.isDirty(), "main repo stays clean").toBe(false);
      }

      expect(
        existsSync(disposedRoot),
        "disposed worktree directory removed"
      ).toBe(false);
      expect(
        await worktree.list(),
        "worktree.list empty after dispose"
      ).toEqual([]);

      const featureBranch = "feat/marbles-worktree";
      {
        await using wt = await worktree.create({ branch: featureBranch });
        expect(wt.branch, "created branch").toBe(featureBranch);
        await writeFile(join(wt.root, "feature.txt"), "hello\n");
        await wt.exec(["git", "add", "feature.txt"]);
        await wt.exec(["git", "commit", "-m", "add feature"]);
        reusedBranchHead = await wt.git.head();
        expect(reusedBranchHead, "commit moved HEAD").not.toBe(initialHead);
        expect(await wt.git.isDirty(), "clean after commit").toBe(false);
      }
      expect(
        await git.hasBranch(featureBranch),
        "branch persists after worktree cleanup"
      ).toBe(true);

      {
        await using wt = await worktree.create({
          branch: featureBranch,
          reuse: true,
        });
        expect(wt.branch, "reused branch name").toBe(featureBranch);
        expect(
          await wt.git.status(),
          "reused branch is attached"
        ).toMatchObject({
          branch: featureBranch,
          detached: false,
          kind: "repository",
        });
        expect(await wt.git.head(), "reused branch sees prior commit").toBe(
          reusedBranchHead
        );
      }

      const manual = await worktree.create({ base: initialHead });
      try {
        escapedWorktree = manual;
        const manualRoot = manual.root;
        expect(existsSync(manualRoot), "manual worktree exists").toBe(true);
        await manual.remove();
        expect(existsSync(manualRoot), "manual worktree removed").toBe(false);
        await expect(
          manual.remove(),
          "second manual remove is idempotent"
        ).resolves.toBeUndefined();
        await expect(
          manual[Symbol.asyncDispose](),
          "dispose after manual remove is idempotent"
        ).resolves.toBeUndefined();
      } finally {
        await manual.remove();
      }

      return { initialHead, reusedBranchHead };
    });

    const catalogue = localWorkspaces({});
    const engine = await startEngine({
      collect: [sweep],
      git: {},
      print: () => undefined,
      root,
      workspaces: catalogue,
    });
    engines.push(engine);

    const result = (await engine.run("git-worktree-sweep", {})) as {
      readonly initialHead: string;
      readonly reusedBranchHead: string;
    };
    expect(result.reusedBranchHead).not.toBe(result.initialHead);
    expect(
      (await catalogue.listRegistrations()).items.map(
        (item) => item.source.path
      ),
      "disposed worktree not leaked in workspace catalogue"
    ).not.toContain(disposedRoot);
    await expect(
      escapedWorktree?.exec(["pwd"]),
      "wt.exec outside a run names worktree.exec()"
    ).rejects.toThrow("worktree.exec() requires an active run");
  });

  it("cleans up an await using worktree when the scope throws", async () => {
    const root = await seedRepository();
    dirs.push(root);

    let createdRoot = "";
    const failing = step("failing-worktree").do(async () => {
      await using wt = await worktree.create();
      createdRoot = wt.root;
      expect(existsSync(createdRoot), "worktree exists before throw").toBe(
        true
      );
      throw new Error("boom inside worktree");
    });

    const engine = await startEngine({
      collect: [failing],
      git: {},
      print: () => undefined,
      root,
    });
    engines.push(engine);

    await expect(engine.run("failing-worktree", {})).rejects.toThrow(
      "boom inside worktree"
    );
    expect(existsSync(createdRoot), "worktree directory removed on throw").toBe(
      false
    );
    expect(
      await engine.workspaces.current.git.worktrees(),
      "no worktrees left after throw"
    ).toEqual([]);
  });

  it("exposes the active workflow worktree via worktree.current and binds git to it", async () => {
    const root = await seedRepository();
    dirs.push(root);

    const inspect = step("inspect-active-worktree").do(async () => ({
      currentRoot: worktree.current?.root ?? null,
      gitHead: await git.head(),
      gitRoot: git.root,
      matchesRun: worktree.current === run.worktree,
    }));

    const isolated = workflow("isolated-workflow")
      .config({ worktree: true })
      .build(() => inspect());

    const engine = await startEngine({
      collect: [inspect, isolated],
      git: {},
      print: () => undefined,
      root,
    });
    engines.push(engine);

    const seen = (await engine.run("isolated-workflow", {})) as {
      readonly currentRoot: string | null;
      readonly gitHead: string;
      readonly gitRoot: string;
      readonly matchesRun: boolean;
    };
    expect(seen.currentRoot, "worktree.current is active").not.toBeNull();
    expect(seen.currentRoot, "worktree is distinct from repo root").not.toBe(
      root
    );
    expect(seen.matchesRun, "worktree.current matches run.worktree").toBe(true);
    expect(seen.gitRoot, "git.root points to active worktree").toBe(
      seen.currentRoot
    );
    expect(seen.gitHead.length, "git.head returned SHA").toBeGreaterThanOrEqual(
      40
    );
  });

  it("guards disposal of borrowed worktrees and rejects WorktreeHandle.exec after remove or with an explicit unmounted sandbox", async () => {
    const root = await seedRepository();
    dirs.push(root);

    const driver = createFakeDriver();
    const containers = createContainers({
      driver,
      instanceLabel: "worktree-exec-guard",
      store: new MemoryContainerStore(),
    });
    const extraBox = sandbox({ image: "img:unmounted" });

    let externalWorktreeRoot = "";
    const inspect = step("worktree-safety").do(async () => {
      const external = await worktree.create();
      externalWorktreeRoot = external.root;

      const listed = await worktree.list();
      const listedEntry = listed.find((e) => e.root === external.root);
      expect(listedEntry, "external worktree appears in list").toBeDefined();
      if (listedEntry !== undefined) {
        await using _borrowed = listedEntry;
        expect(_borrowed.root).toBe(external.root);
        await expect(
          listedEntry.remove(),
          "worktree.list() entry rejects direct remove()"
        ).rejects.toThrow("cannot remove borrowed worktree");
      }
      expect(
        existsSync(external.root),
        "disposing worktree.list() entry does not remove unmanaged worktree"
      ).toBe(true);

      const gitListed = await git.listWorktrees();
      const gitEntry = gitListed.find((e) => e.root === external.root);
      if (gitEntry !== undefined) {
        await using _borrowedGit = gitEntry;
        expect(_borrowedGit.root).toBe(external.root);
      }
      expect(
        existsSync(external.root),
        "disposing git.listWorktrees() entry does not remove unmanaged worktree"
      ).toBe(true);

      const active = worktree.current;
      expect(active, "workflow worktree active").not.toBeNull();
      expect(
        active === run.worktree && active === workflow.worktree,
        "worktree.current, run.worktree, and workflow.worktree stay referentially equal"
      ).toBe(true);
      if (active !== null) {
        await using _borrowedCurrent = active;
        expect(_borrowedCurrent.root).toBe(active.root);
        await expect(
          active.remove(),
          "worktree.current rejects direct remove()"
        ).rejects.toThrow("cannot remove borrowed worktree");
      }
      await expect(
        (external.git as { remove?: () => Promise<void> }).remove?.(),
        "WorktreeHandle.git rejects direct remove() so removal state cannot be bypassed"
      ).rejects.toThrow("cannot remove borrowed worktree");
      expect(
        active !== null && existsSync(active.root),
        "disposing worktree.current does not remove workflow worktree"
      ).toBe(true);

      await expect(
        external.exec(["pwd"], { sandbox: extraBox }),
        "exec rejects explicit SandboxInstance"
      ).rejects.toThrow("not mounted in that sandbox");

      const handle = await sandbox.start({ image: "img:explicit-handle" });
      await expect(
        external.exec(["pwd"], { sandbox: handle }),
        "exec rejects explicit SandboxHandle"
      ).rejects.toThrow("not mounted in that sandbox");

      await external.remove();
      expect(existsSync(external.root), "explicit remove still removes").toBe(
        false
      );
      await expect(
        external.exec(["pwd"]),
        "exec after remove rejects"
      ).rejects.toThrow("has been removed");
      return "ok";
    });

    const wf = workflow("worktree-safety-wf")
      .config({ sandbox: false, worktree: true })
      .build(() => inspect());

    const engine = await startEngine({
      collect: [extraBox, inspect, wf],
      containers,
      git: {},
      print: () => undefined,
      root,
    });
    engines.push(engine);

    await expect(engine.run("worktree-safety-wf", {})).resolves.toBe("ok");
    expect(existsSync(externalWorktreeRoot)).toBe(false);
  });
});
