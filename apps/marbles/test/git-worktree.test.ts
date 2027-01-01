import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createContainers } from "@foundry/sandbox/node";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createFakeDriver } from "@foundry/sandbox/testing";
import {
  type DomainEvent,
  git,
  observe,
  run,
  sandbox,
  step,
  type WorktreeEvent,
  workflow,
  workspace,
  worktree,
} from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { configOf } from "~/authoring/config";
import { dispose, setDefaultRuntime } from "~/authoring/runtime";
import { createEngine } from "~/create";
import { localWorkspaces } from "~/host/workspaces";
import { activeRunSandbox } from "~/lib/definitions/context";
import type { Engine } from "~/lib/engine";
import { startEngine } from "./helpers/engine";
import { seedRepository } from "./helpers/repository";

const execFileAsync = promisify(execFile);

async function createExternalWorktree(
  repoRoot: string,
  targetPath: string,
  branch: string
): Promise<string> {
  await mkdir(join(targetPath, ".."), { recursive: true });
  await execFileAsync("git", [
    "-C",
    repoRoot,
    "worktree",
    "add",
    "-b",
    branch,
    "--",
    targetPath,
    "HEAD",
  ]);
  return await realpath(targetPath);
}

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

      const bodyRoot = await worktree.create(
        { branch: featureBranch, reuse: true },
        async (wt) => {
          expect(run.cwd, "body run.cwd is the worktree").toBe(wt.root);
          expect(
            workspace.current.root,
            "body workspace.current is the worktree"
          ).toBe(wt.root);
          expect(git.root, "body ambient git is the worktree").toBe(wt.root);
          expect(await git.head(), "body ambient git reads its branch").toBe(
            reusedBranchHead
          );
          expect(
            worktree.current?.root,
            "body worktree.current is the created worktree"
          ).toBe(wt.root);
          expect(worktree.current?.branch, "body worktree branch").toBe(
            featureBranch
          );

          const innerRoot = await worktree.create((inner) => {
            expect(inner.root, "nested worktree is its own").not.toBe(wt.root);
            expect(workspace.current.root, "nested workspace.current").toBe(
              inner.root
            );
            expect(git.root, "nested ambient git").toBe(inner.root);
            expect(worktree.current?.root, "nested worktree.current").toBe(
              inner.root
            );
            return inner.root;
          });
          expect(existsSync(innerRoot), "nested worktree removed").toBe(false);
          expect(
            workspace.current.root,
            "outer body restored after nested body"
          ).toBe(wt.root);
          expect(
            worktree.current?.root,
            "outer worktree.current restored after nested body"
          ).toBe(wt.root);
          return wt.root;
        }
      );
      expect(existsSync(bodyRoot), "body worktree removed").toBe(false);
      expect(run.cwd, "run.cwd restored after body").toBe(root);
      expect(workspace.current.root, "workspace.current restored").toBe(root);
      expect(git.root, "ambient git restored").toBe(root);
      expect(await git.head(), "ambient git reads main again").toBe(
        initialHead
      );
      expect(worktree.current, "worktree.current restored").toBeNull();

      let failedRoot = "";
      await expect(
        worktree.create((wt) => {
          failedRoot = wt.root;
          expect(workspace.current.root, "failing body is switched").toBe(
            wt.root
          );
          throw new Error("body failed");
        }),
        "a body that throws rejects with its error"
      ).rejects.toThrow("body failed");
      expect(existsSync(failedRoot), "failed body worktree removed").toBe(
        false
      );
      expect(
        workspace.current.root,
        "workspace.current restored after a failed body"
      ).toBe(root);
      expect(
        worktree.current,
        "worktree.current restored after a failed body"
      ).toBeNull();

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

    const script = await startEngine({
      git: {},
      print: () => undefined,
      root,
      workspaces: catalogue,
    });
    setDefaultRuntime(() => Promise.resolve(script));
    try {
      const scriptWorkspace = workspace.current.root;
      const scriptGit = git.root;
      const scriptRoot = await worktree.create({ base: "main" }, (wt) => {
        expect(existsSync(wt.root), "script worktree exists in body").toBe(
          true
        );
        expect(
          workspace.current.root,
          "with no host the body keeps the script's workspace"
        ).toBe(scriptWorkspace);
        expect(git.root, "with no host ambient git stays put").toBe(scriptGit);
        expect(
          worktree.current,
          "with no host there is no active worktree"
        ).toBeNull();
        return Promise.resolve(wt.root);
      });
      expect(scriptRoot, "script worktree is cut beside the repo").not.toBe(
        root
      );
      expect(
        existsSync(scriptRoot),
        "worktree.create(options, body) with no host removes its worktree"
      ).toBe(false);
    } finally {
      await dispose();
    }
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
    }));

    const isolated = workflow("isolated-workflow")
      .config({ worktree: true })
      .next(inspect);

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

      const active = worktree.current;
      expect(active, "workflow worktree active").not.toBeNull();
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
      .next(inspect);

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

  it("connects externally created worktrees imperatively and via scoped callbacks without deleting them", async () => {
    const root = await seedRepository();
    dirs.push(root);
    const canonicalRoot = await realpath(root);
    const firstPath = join(root, ".worktrees", "feat-connect");
    const secondPath = join(root, ".worktrees", "feat-scoped");
    const canonicalSecond = await createExternalWorktree(
      root,
      secondPath,
      "feat/scoped"
    );
    await writeFile(join(canonicalSecond, "scoped.txt"), "from-scoped\n");

    const driver = createFakeDriver();
    const containers = createContainers({
      driver,
      instanceLabel: "worktree-connect-sweep",
      store: new MemoryContainerStore(),
    });
    const sharedBox = sandbox({ image: "img:connect-shared", mount: "." });

    const childInspect = step("child-inspect").do(async () => ({
      branch: worktree.current?.branch ?? null,
      cwd: run.cwd,
      file: await workspace.readText("scoped.txt"),
      gitRoot: git.root,
      workspaceRoot: workspace.root,
    }));

    let canonicalFirst = "";
    const setupExternal = step("setup-external")
      .config({ sandbox: false })
      .do(async () => {
        canonicalFirst = await createExternalWorktree(
          canonicalRoot,
          firstPath,
          "feat/connect"
        );
        await writeFile(join(canonicalFirst, "marker.txt"), "connected\n");

        const foundFirst = (await worktree.list()).find(
          (entry) => entry.branch === "feat/connect"
        );
        expect(foundFirst, "worktree.list finds external wt").toBeDefined();
        const connected = await worktree.connect(foundFirst ?? firstPath);
        expect(connected.root, "connect accepts worktree.list handle").toBe(
          canonicalFirst
        );
        expect(connected.branch, "connect preserves branch").toBe(
          "feat/connect"
        );
        await expect(
          connected.remove(),
          "connected worktree is borrowed and cannot be removed directly"
        ).rejects.toThrow("cannot remove borrowed worktree");

        const reconnected = await worktree.connect(canonicalFirst);
        expect(reconnected.root, "reconnecting same root is idempotent").toBe(
          canonicalFirst
        );

        expect(run.cwd, "same-step run.cwd updated immediately").toBe(
          canonicalFirst
        );
        expect(workspace.root, "same-step workspace.root updated").toBe(
          canonicalFirst
        );
        expect(git.root, "same-step git.root updated").toBe(canonicalFirst);
        expect(
          worktree.current?.root,
          "same-step worktree.current updated"
        ).toBe(canonicalFirst);
        return { root: connected.root };
      });

    const useConnected = step("use-connected").do(async () => {
      const hostPwd = await run.exec(["pwd"], { sandbox: false });
      const marker = await workspace.readText("marker.txt");
      const box = await activeRunSandbox();
      expect(box, "lazy shared sandbox boots after connect").not.toBeNull();
      const createdSpec = driver.handles.at(-1)?.spec;
      const mountPath =
        createdSpec?.mounts[0]?.source.kind === "host-directory"
          ? createdSpec.mounts[0].source.path
          : undefined;

      const secondEntry = (await worktree.list()).find(
        (entry) => entry.branch === "feat/scoped"
      );
      expect(
        secondEntry,
        "worktree.list finds second external wt"
      ).toBeDefined();
      let scopedMountPath: string | undefined;
      const scoped = await worktree.connect(
        secondEntry ?? canonicalSecond,
        async (wt) => {
          expect(wt.root, "scoped callback receives connected worktree").toBe(
            canonicalSecond
          );
          expect(run.cwd, "scoped callback rebinds run.cwd").toBe(
            canonicalSecond
          );
          expect(workspace.root, "scoped callback rebinds workspace.root").toBe(
            canonicalSecond
          );
          expect(git.root, "scoped callback rebinds git.root").toBe(
            canonicalSecond
          );
          expect(worktree.current?.root, "scoped worktree.current").toBe(
            canonicalSecond
          );
          const scopedBox = await activeRunSandbox();
          expect(
            scopedBox,
            "scoped connect preserves parent workflow sandbox"
          ).not.toBeNull();
          const scopedSpec = driver.handles.at(-1)?.spec;
          scopedMountPath =
            scopedSpec?.mounts[0]?.source.kind === "host-directory"
              ? scopedSpec.mounts[0].source.path
              : undefined;
          return await run.invoke(childInspect);
        }
      );

      expect(run.cwd, "outer run.cwd restored after scoped connect").toBe(
        canonicalFirst
      );

      const created = await worktree.create(async (wt) => {
        await expect(
          worktree.connect(canonicalSecond),
          "a create body refuses a bare connect to another worktree"
        ).rejects.toThrow("already owns a workflow worktree");
        await expect(
          worktree.connect(wt.root),
          "a create body refuses a bare connect to its own worktree"
        ).rejects.toThrow("already owns a workflow worktree");
        expect(
          worktree.current?.root,
          "a refused connect leaves the created worktree current"
        ).toBe(wt.root);
        expect(
          await worktree.connect(canonicalSecond, () => worktree.current?.root),
          "a scoped connect inside a create body binds its own worktree"
        ).toBe(canonicalSecond);
        expect(
          worktree.current?.root,
          "the created worktree is current again after a scoped connect"
        ).toBe(wt.root);
        expect(
          await activeRunSandbox(),
          "created worktree body keeps the workflow sandbox"
        ).not.toBeNull();
        const createdBodySpec = driver.handles.at(-1)?.spec;
        return {
          mountPath:
            createdBodySpec?.mounts[0]?.source.kind === "host-directory"
              ? createdBodySpec.mounts[0].source.path
              : undefined,
          root: wt.root,
        };
      });
      expect(
        created.mountPath,
        "sandbox in a created worktree body mounts that worktree"
      ).toBe(created.root);
      expect(
        worktree.current?.root,
        "outer worktree.current restored after scoped connect"
      ).toBe(canonicalFirst);

      return {
        cwd: run.cwd,
        hostPwd: hostPwd.stdout.trim(),
        marker,
        mountPath,
        scoped,
        scopedMountPath,
      };
    });

    const connectFlow = workflow("connect-flow")
      .config({ sandbox: sharedBox })
      .next(setupExternal)
      .next(useConnected);

    const engine = await startEngine({
      collect: [childInspect, setupExternal, useConnected, connectFlow],
      containers,
      git: {},
      print: () => undefined,
      root,
    });
    engines.push(engine);

    const result = (await engine.run("connect-flow", {})) as {
      readonly cwd: string;
      readonly hostPwd: string;
      readonly marker: string | null;
      readonly mountPath: string | undefined;
      readonly scoped: {
        readonly branch: string | null;
        readonly cwd: string | null;
        readonly file: string | null;
        readonly gitRoot: string;
        readonly workspaceRoot: string;
      };
      readonly scopedMountPath: string | undefined;
    };

    expect(result.cwd, "downstream step cwd aligned").toBe(canonicalFirst);
    expect(result.hostPwd, "downstream host exec cwd aligned").toBe(
      canonicalFirst
    );
    expect(result.marker, "downstream workspace read from connected wt").toBe(
      "connected\n"
    );
    expect(result.mountPath, "shared sandbox mounted connected worktree").toBe(
      canonicalFirst
    );
    expect(
      result.scopedMountPath,
      "scoped workflow sandbox mounted scoped connected worktree"
    ).toBe(canonicalSecond);
    expect(
      result.scoped,
      "nested run.invoke inherited scoped worktree"
    ).toEqual({
      branch: "feat/scoped",
      cwd: canonicalSecond,
      file: "from-scoped\n",
      gitRoot: canonicalSecond,
      workspaceRoot: canonicalSecond,
    });
    expect(
      existsSync(canonicalFirst),
      "imperatively connected external worktree preserved after settlement"
    ).toBe(true);
    expect(
      existsSync(canonicalSecond),
      "scoped connected external worktree preserved after settlement"
    ).toBe(true);
  });

  it("supports declarative worktree: { connect } with persistent sandboxes, validates config, and enforces connect guards", async () => {
    const root = await seedRepository();
    dirs.push(root);
    const staticWt = await createExternalWorktree(
      root,
      join(root, ".worktrees", "static-wt"),
      "feat/static"
    );
    const dynamicWt = await createExternalWorktree(
      root,
      join(root, ".worktrees", "dynamic-wt"),
      "feat/dynamic"
    );

    expect(
      configOf("marbles.ts", {
        worktree: { connect: ".worktrees/static-wt", sameRepository: false },
      }),
      "configOf preserves connected worktree path and sameRepository: false"
    ).toEqual({
      worktree: { connect: ".worktrees/static-wt", sameRepository: false },
    });
    expect(
      configOf("marbles.ts", {
        worktree: { connect: { root: `${staticWt} ` } },
      }),
      "configOf preserves worktree handle root without trimming"
    ).toEqual({
      worktree: { connect: { root: `${staticWt} ` } },
    });
    expect(
      () =>
        configOf("marbles.ts", {
          worktree: { cleanup: "always", connect: ".worktrees/static-wt" },
        }),
      "configOf rejects mixing connect and cleanup"
    ).toThrow("invalid Marbles config");
    expect(
      () =>
        configOf("marbles.ts", {
          worktree: { branch: "feat/x", connect: ".worktrees/static-wt" },
        }),
      "configOf rejects mixing connect and branch"
    ).toThrow("invalid Marbles config");

    const driver = createFakeDriver();
    const containers = createContainers({
      driver,
      instanceLabel: "worktree-connect-declarative",
      store: new MemoryContainerStore(),
    });
    const warmBox = sandbox({ image: "img:warm", mount: "." }).persistent({
      key: "connected-warm",
    });

    const inspectConnected = step("inspect-connected").do(async () => {
      const box = await activeRunSandbox();
      return {
        branch: worktree.current?.branch ?? null,
        cwd: run.cwd,
        hasBox: box !== null,
        root: worktree.current?.root ?? null,
      };
    });

    const staticFlow = workflow("static-connect")
      .config({
        sandbox: warmBox,
        worktree: { connect: ".worktrees/static-wt" },
      })
      .next(inspectConnected);

    const dynamicFlow = workflow("dynamic-connect")
      .input(z.object({ wtPath: z.string() }))
      .config({
        worktree: { connect: ({ input }) => String(input.wtPath) },
      })
      .next(inspectConnected);

    const afterSandboxStep = step("connect-after-sandbox").do(async () => {
      await activeRunSandbox();
      await worktree.connect(staticWt);
      return "unreachable";
    });
    const afterSandboxFlow = workflow("connect-after-sandbox-wf")
      .config({ sandbox: sandbox({ image: "img:early", mount: "." }) })
      .next(afterSandboxStep);

    const overOwnedStep = step("connect-over-owned").do(async () => {
      await worktree.connect(staticWt);
      return "unreachable";
    });
    const overOwnedFlow = workflow("connect-over-owned-wf")
      .config({ worktree: true })
      .next(overOwnedStep);

    const conflictStep = step("connect-conflict").do(async () => {
      await worktree.connect(staticWt);
      await worktree.connect(dynamicWt);
      return "unreachable";
    });
    const conflictFlow = workflow("connect-conflict-wf").next(conflictStep);

    const engine = await startEngine({
      collect: [
        inspectConnected,
        staticFlow,
        dynamicFlow,
        afterSandboxStep,
        afterSandboxFlow,
        overOwnedStep,
        overOwnedFlow,
        conflictStep,
        conflictFlow,
      ],
      containers,
      git: {},
      print: () => undefined,
      root,
    });
    engines.push(engine);

    const staticResult = (await engine.run("static-connect", {})) as {
      readonly branch: string | null;
      readonly cwd: string | null;
      readonly hasBox: boolean;
      readonly root: string | null;
    };
    expect(
      staticResult,
      "static declarative connect aligns env and permits persistent sandbox"
    ).toEqual({
      branch: "feat/static",
      cwd: staticWt,
      hasBox: true,
      root: staticWt,
    });

    const dynamicResult = (await engine.run("dynamic-connect", {
      wtPath: dynamicWt,
    })) as {
      readonly branch: string | null;
      readonly cwd: string | null;
      readonly hasBox: boolean;
      readonly root: string | null;
    };
    expect(dynamicResult, "input-driven declarative connect works").toEqual({
      branch: "feat/dynamic",
      cwd: dynamicWt,
      hasBox: false,
      root: dynamicWt,
    });

    await expect(
      engine.run("connect-after-sandbox-wf", {}),
      "rejects connect after sandbox already booted"
    ).rejects.toThrow("after a sandbox has already started");

    await expect(
      engine.run("connect-over-owned-wf", {}),
      "rejects connect when workflow already owns an ephemeral worktree"
    ).rejects.toThrow("already owns a workflow worktree");

    await expect(
      engine.run("connect-conflict-wf", {}),
      "rejects reconnecting to a different worktree on same environment"
    ).rejects.toThrow("already connected to");

    await expect(
      worktree.connect(staticWt),
      "rejects connect outside an active run"
    ).rejects.toThrow("worktree.connect() requires an active run");

    expect(existsSync(staticWt), "static connected worktree preserved").toBe(
      true
    );
    expect(existsSync(dynamicWt), "dynamic connected worktree preserved").toBe(
      true
    );
  });

  it("restores connected worktrees across suspend/resume and fails loudly if a connected worktree disappears", async () => {
    const root = await seedRepository();
    dirs.push(root);
    const keepWt = await createExternalWorktree(
      root,
      join(root, ".worktrees", "resume-keep"),
      "feat/resume-keep"
    );
    const vanishWt = await createExternalWorktree(
      root,
      join(root, ".worktrees", "resume-vanish"),
      "feat/resume-vanish"
    );

    let setupRuns = 0;
    const connectStep = step("connect-for-resume")
      .input(z.object({ target: z.string() }))
      .do(async ({ target }) => {
        setupRuns += 1;
        const wt = await worktree.connect(target);
        return { root: wt.root };
      });

    const waitAndRead = step("wait-and-read").do(async () => {
      const approval = await run.ask.approval({ title: "continue?" });
      return {
        approved: approval.approved,
        cwd: run.cwd,
        gitRoot: git.root,
        workspaceRoot: workspace.root,
        worktreeRoot: worktree.current?.root ?? null,
      };
    });

    const resumeFlow = workflow("connect-resume-wf")
      .input(z.object({ target: z.string() }))
      .next(connectStep)
      .next(waitAndRead);

    const engine = await startEngine({
      askable: true,
      collect: [connectStep, waitAndRead, resumeFlow],
      git: {},
      print: () => undefined,
      root,
    });
    engines.push(engine);

    const launched = await engine.launch("connect-resume-wf", {
      target: keepWt,
    });
    await vi.waitFor(async () => {
      const open = (await engine.feed()).filter(
        (entry) => entry.input?.status === "open"
      );
      expect(open.length).toBe(1);
    });
    const firstPrompt = (await engine.feed()).find(
      (entry) => entry.input?.status === "open"
    );
    if (firstPrompt === undefined) {
      throw new Error("expected open approval prompt");
    }
    await engine.answer(firstPrompt.id, "approve");

    const resumed = (await launched.result) as {
      readonly approved: boolean;
      readonly cwd: string | null;
      readonly gitRoot: string;
      readonly workspaceRoot: string;
      readonly worktreeRoot: string | null;
    };
    expect(setupRuns, "connect step ran only once before suspend").toBe(1);
    expect(resumed, "resumed step restored connected worktree").toEqual({
      approved: true,
      cwd: keepWt,
      gitRoot: keepWt,
      workspaceRoot: keepWt,
      worktreeRoot: keepWt,
    });
    expect(existsSync(keepWt), "connected worktree kept after resume").toBe(
      true
    );

    const vanishing = await engine.launch("connect-resume-wf", {
      target: vanishWt,
    });
    await vi.waitFor(async () => {
      const open = (await engine.feed()).filter(
        (entry) => entry.input?.status === "open"
      );
      expect(open.length).toBe(1);
    });
    await execFileAsync("git", [
      "-C",
      root,
      "worktree",
      "remove",
      "--force",
      "--",
      vanishWt,
    ]);
    const secondPrompt = (await engine.feed()).find(
      (entry) => entry.input?.status === "open"
    );
    if (secondPrompt === undefined) {
      throw new Error("expected second open approval prompt");
    }
    await engine.answer(secondPrompt.id, "approve");
    await expect(
      vanishing.result,
      "resume fails loudly when connected worktree disappeared"
    ).rejects.toThrow("is no longer available");
  });

  it("passes worktree and workspace handles directly into sandbox mounts and trusts verified sibling worktrees", async () => {
    const root = await seedRepository();
    dirs.push(root);
    const siblingBase = join(tmpdir(), `marbles-sibling-${Date.now()}`);
    dirs.push(siblingBase);
    const siblingWt = await createExternalWorktree(
      root,
      join(siblingBase, "feat-explicit-mount"),
      "feat/explicit-mount"
    );

    const trustedRoots: string[] = [];
    const driver = createFakeDriver();
    const containers = createContainers({
      driver,
      instanceLabel: "worktree-explicit-sandbox-mount",
      store: new MemoryContainerStore(),
    });
    const devbox = sandbox({ image: "img:devbox" });
    const persistentBox = sandbox({ image: "img:warm" }).persistent({
      key: "explicit-mount-warm",
    });
    const filesBox = sandbox({ files: { "a.txt": "hi" } });
    const noMountBox = sandbox({ image: "img:no-mount", mount: "none" });

    const mountTargetOf = (): string | undefined => {
      const mount = driver.handles.at(-1)?.spec.mounts[0];
      return mount?.source.kind === "host-directory"
        ? mount.source.path
        : undefined;
    };

    const explicitMountStep = step("explicit-sandbox-mounts").do(async () => {
      const listed = (await worktree.list()).find(
        (entry) => entry.branch === "feat/explicit-mount"
      );
      expect(
        listed,
        "sibling worktree appears in worktree.list()"
      ).toBeDefined();
      if (listed === undefined) {
        throw new Error("expected sibling worktree");
      }

      const directBox = await sandbox.start({
        image: "img:direct-wt",
        mount: listed,
      });
      const directMount = mountTargetOf();
      await directBox.close();

      const templatedBox = await sandbox.start(devbox, { mount: listed });
      const templatedMount = mountTargetOf();
      await templatedBox.close();

      const inlineTemplate = sandbox({ image: "img:inline", mount: listed });
      const inlineBox = await sandbox.start(inlineTemplate);
      const inlineMount = mountTargetOf();
      await inlineBox.close();

      const wsBox = await sandbox.start(noMountBox, {
        mount: workspace.current,
      });
      const wsMount = mountTargetOf();
      await wsBox.close();

      let createdWtMount: string | undefined;
      let createdWtRoot = "";
      {
        await using ephemeral = await worktree.create({ base: "HEAD" });
        createdWtRoot = ephemeral.root;
        const createdBox = await sandbox.start(devbox, { mount: ephemeral });
        createdWtMount = mountTargetOf();
        await createdBox.close();
      }

      await expect(
        worktree.create({ base: "HEAD" }, (throwaway) =>
          sandbox.start(persistentBox, { mount: throwaway })
        ),
        "persistent sandbox rejected on the worktree a create body is about to remove"
      ).rejects.toThrow(
        "persistent sandbox cannot bind-mount an ephemeral per-run worktree"
      );
      await expect(
        worktree.connect(listed, (connected) =>
          sandbox
            .start(persistentBox, { mount: connected })
            .then((box) => box.close())
        ),
        "persistent sandbox allowed on a worktree a connect body borrows"
      ).resolves.toBeUndefined();

      const warmExternalBox = await sandbox.start(persistentBox, {
        mount: listed,
      });
      const warmExternalMount = mountTargetOf();
      await warmExternalBox.close();

      await expect(
        sandbox.start(filesBox, { mount: listed }),
        "rejects mount override on a files sandbox"
      ).rejects.toThrow("cannot pass mount override with a files sandbox");

      return {
        createdWtMount,
        createdWtRoot,
        directMount,
        inlineMount,
        templatedMount,
        warmExternalMount,
        wsMount,
      };
    });

    const ownedGuardStep = step("owned-persistent-mount-guard").do(async () => {
      const active = worktree.current;
      if (active === null) {
        throw new Error("expected active workflow worktree");
      }
      await sandbox.start(persistentBox, { mount: active });
      return "unreachable";
    });
    const ownedGuardFlow = workflow("owned-persistent-mount-guard-wf")
      .config({ worktree: true })
      .next(ownedGuardStep);
    const createBodyGuardStep = step("create-body-persistent-guard")
      .config({
        sandbox: sandbox({
          image: "img:warm-workspace",
          mount: ".",
        }).persistent({ key: "create-body-warm" }),
      })
      .do(() =>
        worktree.create({ base: "HEAD" }, async () => {
          await activeRunSandbox();
          return "unreachable";
        })
      );

    const engine = await startEngine({
      collect: [
        explicitMountStep,
        ownedGuardStep,
        ownedGuardFlow,
        createBodyGuardStep,
      ],
      containers,
      git: {},
      onTrustWorktreeRoot: (dir) => {
        trustedRoots.push(dir);
      },
      print: () => undefined,
      root,
    });
    engines.push(engine);

    const mounts = (await engine.run("explicit-sandbox-mounts", {})) as {
      readonly createdWtMount: string | undefined;
      readonly createdWtRoot: string;
      readonly directMount: string | undefined;
      readonly inlineMount: string | undefined;
      readonly templatedMount: string | undefined;
      readonly warmExternalMount: string | undefined;
      readonly wsMount: string | undefined;
    };

    expect(mounts.directMount, "sandbox.start({ mount: wt }) mounts wt").toBe(
      siblingWt
    );
    expect(
      mounts.templatedMount,
      "sandbox.start(devbox, { mount: wt }) mounts wt"
    ).toBe(siblingWt);
    expect(
      mounts.inlineMount,
      "sandbox({ mount: wt }) normalizes and mounts wt"
    ).toBe(siblingWt);
    expect(
      mounts.wsMount,
      "sandbox.start(devbox, { mount: workspace.current }) mounts workspace"
    ).toBe(root);
    expect(
      mounts.createdWtMount,
      "sandbox.start(devbox, { mount: createdWt }) mounts imperative worktree"
    ).toBe(mounts.createdWtRoot);
    expect(
      mounts.warmExternalMount,
      "persistent sandbox allowed on non-owned external worktree"
    ).toBe(siblingWt);
    expect(
      trustedRoots,
      "explicitly mounted sibling worktree auto-verified and trusted"
    ).toContain(siblingWt);

    await expect(
      engine.run("owned-persistent-mount-guard-wf", {}),
      "persistent sandbox still rejected when explicitly mounting owned workflow worktree"
    ).rejects.toThrow("persistent sandbox cannot bind-mount");
    await expect(
      engine.run("create-body-persistent-guard", {}),
      "a step's persistent sandbox rejected inside the worktree a create body is about to remove"
    ).rejects.toThrow(
      "persistent sandbox cannot bind-mount an ephemeral per-run worktree"
    );
  });

  it("observes worktree.created, worktree.connected, and worktree.removed across declarative, imperative, and filtered observers", async () => {
    const root = await seedRepository();
    dirs.push(root);
    const externalBase = join(tmpdir(), `marbles-observe-wt-${Date.now()}`);
    dirs.push(externalBase);
    const externalWt = await createExternalWorktree(
      root,
      join(externalBase, "feat-observed"),
      "feat/observed"
    );

    const allEvents: DomainEvent<WorktreeEvent>[] = [];
    const connectedOnly: DomainEvent<WorktreeEvent>[] = [];

    const allObserver = observe(
      worktree,
      (event) => {
        allEvents.push(event);
      },
      { name: "all-worktree-events" }
    );
    const connectedObserver = observe(
      worktree,
      (event) => {
        connectedOnly.push(event);
      },
      { name: "connected-worktree-events", types: ["worktree.connected"] }
    );

    const cutStep = step("observed-cut-step").do(() => worktree.current?.root);
    const cutFlow = workflow("observed-cut-wf")
      .config({ worktree: { branch: "feat/obs-cut", cleanup: "always" } })
      .next(cutStep);

    const imperativeStep = step("observed-imperative-step").do(async () => {
      let createdRoot = "";
      {
        await using wt = await worktree.create({ branch: "feat/obs-create" });
        createdRoot = wt.root;
        await wt.remove();
        await wt.remove();
      }
      let withWtRoot = "";
      await worktree.create({ branch: "feat/obs-with" }, async (wt) => {
        withWtRoot = wt.root;
        await wt.head();
      });
      return { createdRoot, withWtRoot };
    });

    const connectStep = step("observed-connect-step").do(async () => {
      const first = await worktree.connect(externalWt);
      const second = await worktree.connect(externalWt);
      expect(second.root, "idempotent connect reuses same root").toBe(
        first.root
      );
      return first.root;
    });

    const scopedConnectStep = step("observed-scoped-connect-step").do(
      async () =>
        await worktree.connect(externalWt, (wt) => ({
          branch: wt.branch,
          root: wt.root,
        }))
    );

    const declarativeConnectStep = step("observed-decl-connect-step").do(
      () => worktree.current?.root
    );
    const declarativeConnectFlow = workflow("observed-decl-connect-wf")
      .config({ worktree: { connect: externalWt } })
      .next(declarativeConnectStep);

    const engine = await startEngine({
      collect: [
        allObserver,
        connectedObserver,
        cutStep,
        cutFlow,
        imperativeStep,
        connectStep,
        scopedConnectStep,
        declarativeConnectStep,
        declarativeConnectFlow,
      ],
      git: {},
      print: () => undefined,
      root,
    });
    engines.push(engine);

    const cutRoot = (await engine.run("observed-cut-wf", {})) as string;
    const { createdRoot, withWtRoot } = (await engine.run(
      "observed-imperative-step",
      {}
    )) as { readonly createdRoot: string; readonly withWtRoot: string };
    const imperativeLaunch = await engine.launch("observed-connect-step", {});
    await imperativeLaunch.result;
    const scopedLaunch = await engine.launch(
      "observed-scoped-connect-step",
      {}
    );
    await scopedLaunch.result;
    const declLaunch = await engine.launch("observed-decl-connect-wf", {});
    await declLaunch.result;

    await vi.waitFor(() => {
      expect(
        allEvents.length,
        "all 9 worktree lifecycle events delivered"
      ).toBe(9);
      expect(
        connectedOnly.length,
        "filtered observer received all 3 connected events"
      ).toBe(3);
    });

    const byRoot = (targetRoot: string) =>
      allEvents
        .filter((event) => event.data.root === targetRoot)
        .map((event) => ({
          branch: event.data.branch,
          hasRunId: typeof event.data.runId === "string",
          owned: event.data.owned,
          repository: event.data.repository,
          type: event.type,
        }));

    expect(
      byRoot(cutRoot),
      "declarative cut emits created and removed once each"
    ).toEqual([
      {
        branch: "feat/obs-cut",
        hasRunId: true,
        owned: true,
        repository: root,
        type: "worktree.created",
      },
      {
        branch: "feat/obs-cut",
        hasRunId: true,
        owned: true,
        repository: root,
        type: "worktree.removed",
      },
    ]);

    expect(
      byRoot(createdRoot),
      "worktree.create emits created and single removed despite duplicate remove/dispose"
    ).toEqual([
      {
        branch: "feat/obs-create",
        hasRunId: true,
        owned: true,
        repository: root,
        type: "worktree.created",
      },
      {
        branch: "feat/obs-create",
        hasRunId: true,
        owned: true,
        repository: root,
        type: "worktree.removed",
      },
    ]);

    expect(
      byRoot(withWtRoot),
      "worktree.create with a body emits created and removed"
    ).toEqual([
      {
        branch: "feat/obs-with",
        hasRunId: true,
        owned: true,
        repository: root,
        type: "worktree.created",
      },
      {
        branch: "feat/obs-with",
        hasRunId: true,
        owned: true,
        repository: root,
        type: "worktree.removed",
      },
    ]);

    expect(
      allEvents
        .filter((event) => event.data.root === externalWt)
        .map((event) => ({
          branch: event.data.branch,
          owned: event.data.owned,
          repository: event.data.repository,
          runId: event.data.runId,
          type: event.type,
        })),
      "connect emits connected once per distinct run (imperative, scoped, declarative) and never removed"
    ).toEqual([
      {
        branch: "feat/observed",
        owned: false,
        repository: root,
        runId: imperativeLaunch.id,
        type: "worktree.connected",
      },
      {
        branch: "feat/observed",
        owned: false,
        repository: root,
        runId: scopedLaunch.id,
        type: "worktree.connected",
      },
      {
        branch: "feat/observed",
        owned: false,
        repository: root,
        runId: declLaunch.id,
        type: "worktree.connected",
      },
    ]);

    expect(
      connectedOnly.every(
        (event) =>
          event.type === "worktree.connected" &&
          event.data.owned === false &&
          event.data.root === externalWt
      ),
      "types-filtered observer receives only worktree.connected"
    ).toBe(true);

    // SQLite-backed delivery within one engine lifetime + ManagedWorkspaceRecords + recordedSources("worktrees") check via createEngine.
    const stateDir = join(tmpdir(), `marbles-observe-sqlite-${Date.now()}`);
    dirs.push(stateDir);
    await mkdir(stateDir, { recursive: true });
    const sqliteEvents: DomainEvent<WorktreeEvent>[] = [];
    const warnings: string[] = [];
    const sqliteObserver = observe(
      worktree,
      (event) => {
        sqliteEvents.push(event);
      },
      { name: "sqlite-worktree-events" }
    );
    const sqliteStep = step("sqlite-worktree-step").do(async () => {
      await worktree.connect(externalWt);
      {
        await using ephemeral = await worktree.create({
          branch: "feat/obs-sqlite",
        });
        return ephemeral.root;
      }
    });
    const sqliteEngine = createEngine({
      catalog: Catalog.collect([sqliteObserver, sqliteStep]),
      dataDir: stateDir,
      print: (line) => {
        warnings.push(line);
      },
      root,
      workspaceId: "sqlite-wt-test",
    });
    engines.push(sqliteEngine);
    try {
      await sqliteEngine.start();
      const sqliteCreatedRoot = (await sqliteEngine.run(
        "sqlite-worktree-step",
        {}
      )) as string;
      await vi.waitFor(() => {
        expect(
          sqliteEvents.length,
          "SQLite observer received connected, created, and removed events"
        ).toBe(3);
      });
      expect(
        sqliteEvents.map((event) => ({
          owned: event.data.owned,
          root: event.data.root,
          type: event.type,
        })),
        "SQLite observer event sequence matches lifecycle"
      ).toEqual([
        { owned: false, root: externalWt, type: "worktree.connected" },
        { owned: true, root: sqliteCreatedRoot, type: "worktree.created" },
        { owned: true, root: sqliteCreatedRoot, type: "worktree.removed" },
      ]);
      expect(
        warnings.filter((line) => line.includes("unrecorded")),
        "worktrees observer emits no unrecorded-source warning"
      ).toEqual([]);
    } finally {
      await sqliteEngine.dispose();
    }
  });

  it("enforces monorepo trust boundaries, sameRepository: false, scoped env isolation, and ledger cleanup on replay", async () => {
    const root = await realpath(await seedRepository());
    dirs.push(root);
    const foreignRepo = await seedRepository();
    dirs.push(foreignRepo);
    const extraBase = join(tmpdir(), `marbles-hardening-${Date.now()}`);
    dirs.push(extraBase);
    const wtA = await createExternalWorktree(
      root,
      join(extraBase, "feat-a"),
      "feat/hardening-a"
    );
    const wtB = await createExternalWorktree(
      root,
      join(extraBase, "feat-b"),
      "feat/hardening-b"
    );

    const trustedRoots: string[] = [];
    const driver = createFakeDriver();
    const containers = createContainers({
      driver,
      instanceLabel: "worktree-hardening",
      store: new MemoryContainerStore(),
    });

    const foreignGuardStep = step("foreign-guard-step").do(async () => {
      await expect(
        worktree.connect(foreignRepo),
        "foreign repo rejected under default sameRepository: true"
      ).rejects.toThrow("different git repository");
      const connected = await worktree.connect(foreignRepo, {
        sameRepository: false,
      });
      return connected.root;
    });

    let nestedSawRoot = "";
    const nestedConnectStep = step("nested-connect-step").do(
      async () =>
        await worktree.connect(wtA, async (scoped) => {
          nestedSawRoot = scoped.root;
          await expect(
            worktree.connect(wtB),
            "inner connect targets scoped env and rejects mismatch instead of mutating workflow env"
          ).rejects.toThrow("already connected");
          return scoped.root;
        })
    );
    const afterScopedStep = step("after-scoped-step").do(
      () => worktree.current?.root ?? null
    );
    const scopedIsolationFlow = workflow("scoped-isolation-wf")
      .next(nestedConnectStep)
      .next(afterScopedStep);

    const noSandboxScopedStep = step("no-sandbox-scoped-step")
      .config({ sandbox: false })
      .do(
        async () =>
          await worktree.connect(wtA, async () => {
            const activeSandbox = await activeRunSandbox();
            return {
              handlesStarted: driver.handles.length,
              hasSandbox: activeSandbox !== null,
            };
          })
      );

    let scopedBeforeSuspendRuns = 0;
    const clearLedgerStep = step("clear-ledger-step").do(async () => {
      const target = scopedBeforeSuspendRuns === 0 ? wtB : wtA;
      scopedBeforeSuspendRuns += 1;
      const connectedRoot = await worktree.connect(target, (wt) => wt.root);
      const approval = await run.ask.approval({
        key: "after-scoped-connect",
        title: "Continue after scoped connect?",
      });
      return {
        approved: approval.approved,
        connectedRoot,
        cwd: run.cwd,
      };
    });

    // Sibling sandbox active guard: connecting workflow checkout while a parallel sibling has an active sandbox fails.
    let sandboxStarted!: () => void;
    const sandboxReady = new Promise<void>((resolve) => {
      sandboxStarted = resolve;
    });
    let releaseSibling!: () => void;
    const siblingDone = new Promise<void>((resolve) => {
      releaseSibling = resolve;
    });
    const siblingSandboxStep = step("sibling-sandbox-step")
      .config({ sandbox: { image: "img:sibling" } })
      .do(async () => {
        await activeRunSandbox();
        sandboxStarted();
        await siblingDone;
        return run.cwd;
      });
    const siblingConnectStep = step("sibling-connect-step").do(async () => {
      await sandboxReady;
      try {
        await worktree.connect(wtA);
        return "unexpected";
      } finally {
        releaseSibling();
      }
    });
    const siblingJoinStep = step("sibling-guard-join").do(() => "joined");
    const siblingGuardFlow = workflow("sibling-sandbox-guard-wf")
      .parallel({ a: siblingSandboxStep, b: siblingConnectStep })
      .next(siblingJoinStep);

    // Inherited connect after own sandbox started on matching cwd still binds worktree.current.
    const sameCwdAfterSandboxStep = step("same-cwd-after-sandbox-step")
      .config({ sandbox: { image: "img:same-cwd" } })
      .do(async () => {
        await activeRunSandbox();
        const connected = await worktree.connect(".");
        return {
          connectedRoot: connected.root,
          currentRoot: worktree.current?.root ?? null,
        };
      });
    const sameCwdAfterSandboxFlow = workflow("same-cwd-after-sandbox-wf").next(
      sameCwdAfterSandboxStep
    );

    const engine = await startEngine({
      askable: true,
      collect: [
        foreignGuardStep,
        nestedConnectStep,
        afterScopedStep,
        scopedIsolationFlow,
        noSandboxScopedStep,
        clearLedgerStep,
        siblingSandboxStep,
        siblingConnectStep,
        siblingJoinStep,
        siblingGuardFlow,
        sameCwdAfterSandboxStep,
        sameCwdAfterSandboxFlow,
      ],
      containers,
      defaults: { sandbox: true },
      git: {},
      onTrustWorktreeRoot: (dir) => {
        trustedRoots.push(dir);
      },
      print: () => undefined,
      root,
    });
    engines.push(engine);

    const canonicalForeign = await realpath(foreignRepo);
    const foreignRoot = (await engine.run("foreign-guard-step", {})) as string;
    expect(foreignRoot, "sameRepository: false connects foreign repo").toBe(
      canonicalForeign
    );
    expect(
      trustedRoots,
      "sameRepository: false does not trust foreign repo as mount root"
    ).not.toContain(canonicalForeign);

    const afterScopedRoot = await engine.run("scoped-isolation-wf", {});
    expect(nestedSawRoot, "scoped callback saw wtA").toBe(wtA);
    expect(
      afterScopedRoot,
      "outer workflow env stayed unconnected after scoped callback"
    ).toBeNull();

    const noSandboxRes = (await engine.run("no-sandbox-scoped-step", {})) as {
      readonly handlesStarted: number;
      readonly hasSandbox: boolean;
    };
    expect(
      noSandboxRes,
      "scoped worktree.connect preserves parent sandbox: false even when defaults.sandbox is true"
    ).toEqual({
      handlesStarted: 0,
      hasSandbox: false,
    });

    // Completed scoped connect clears its ledger entry so removing wtB before resume does not fail replay.
    const suspended = await engine.launch("clear-ledger-step", {});
    await vi.waitFor(async () => {
      const open = (await engine.feed()).filter(
        (entry) => entry.input?.status === "open"
      );
      expect(open.length).toBe(1);
    });
    await execFileAsync("git", [
      "-C",
      root,
      "worktree",
      "remove",
      "--force",
      "--",
      wtB,
    ]);
    const prompt = (await engine.feed()).find(
      (entry) => entry.input?.status === "open"
    );
    if (prompt === undefined) {
      throw new Error("expected approval prompt");
    }
    await engine.answer(prompt.id, "approve");
    expect(
      await suspended.result,
      "resuming after completed scoped connect clears stale wtB record and opens wtA"
    ).toEqual({
      approved: true,
      connectedRoot: wtA,
      cwd: root,
    });

    await expect(
      engine.run("sibling-sandbox-guard-wf", {}),
      "workflow connect rejected while an inheriting sibling step has an active sandbox"
    ).rejects.toThrow("after a sandbox has already started");

    expect(
      await engine.run("same-cwd-after-sandbox-wf", {}),
      "inherited connect on current cwd after own sandbox start still binds worktree.current"
    ).toEqual({
      connectedRoot: root,
      currentRoot: root,
    });

    // Monorepo subdirectory workspace: never trust enclosing repo root via connect or explicit mount,
    // while still trusting a separate verified linked checkout.
    const appDir = join(root, "packages", "app");
    const secretDir = join(root, "packages", "secret");
    await mkdir(appDir, { recursive: true });
    await mkdir(secretDir, { recursive: true });
    const subTrusted: string[] = [];
    const subDriver = createFakeDriver();
    const subContainers = createContainers({
      driver: subDriver,
      instanceLabel: "monorepo-subdir-guard",
      store: new MemoryContainerStore(),
    });
    const devbox = sandbox({ image: "img:sub" });
    const subStep = step("monorepo-subdir-step").do(async () => {
      await worktree.connect(".");
      const box = await sandbox.start(devbox, {
        mount: { root: secretDir },
      });
      await box.close();
      return worktree.current?.root;
    });
    const subLinkedStep = step("monorepo-subdir-linked-step").do(async () => {
      const linked = await worktree.connect(wtA);
      return linked.root;
    });
    const subEngine = await startEngine({
      collect: [subStep, subLinkedStep],
      containers: subContainers,
      git: {},
      onTrustWorktreeRoot: (dir) => {
        subTrusted.push(dir);
      },
      print: () => undefined,
      root: appDir,
    });
    engines.push(subEngine);
    await subEngine.run("monorepo-subdir-step", {});
    expect(
      subTrusted,
      "enclosing monorepo root is never trusted for a subdirectory workspace"
    ).toEqual([]);
    await subEngine.run("monorepo-subdir-linked-step", {});
    expect(
      subTrusted,
      "separate verified linked checkout is still trusted for a subdirectory workspace"
    ).toEqual([wtA]);
  });
});
