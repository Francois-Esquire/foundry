import { mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  GitPathStatus,
  GitSnapshot,
  WorkspaceGit,
  WorkspaceWorktree,
} from "@foundry/workspaces";
import { Workspace, WorkspaceCatalog, Workspaces } from "@foundry/workspaces";
import { directory, directorySource } from "@foundry/workspaces/node";
import { Git, GitExecError, git, Worktree } from "@foundry/workspaces/node/git";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { describe, expect, expectTypeOf, it, onTestFinished, vi } from "vitest";
import { makeRoot, tempDirectory, writeTree } from "./helpers/disk";
import { makeRepository, runGit } from "./helpers/git";
import { registration, seed } from "./helpers/records";

const UNAVAILABLE_REASON = /^Could not read Git state \(.+\)$/;

type Flag = "staged" | "unstaged" | "untracked";

function change(path: string, ...flags: Flag[]): GitPathStatus {
  return {
    path,
    staged: flags.includes("staged"),
    unstaged: flags.includes("unstaged"),
    untracked: flags.includes("untracked"),
  };
}

function onMain(...paths: GitPathStatus[]): GitSnapshot {
  return { branch: "main", detached: false, kind: "repository", paths };
}

function recordingRunner() {
  const calls: string[] = [];
  return {
    calls,
    run: (cwd: string, args: readonly string[]) => {
      calls.push(`${cwd}: git ${args.join(" ")}`);
      if (args[0] === "rev-parse") {
        return Promise.resolve("true\n");
      }
      if (args[0] === "show-ref") {
        return Promise.reject(
          Object.assign(new Error("missing ref"), { exitCode: 1 })
        );
      }
      return Promise.resolve("");
    },
  };
}

describe("Git status", () => {
  it("reads a repository root through every kind of change, a rename, and a detached HEAD", async () => {
    const root = await makeRepository({
      "both.md": "both before",
      "old-name.md": "renamed content",
      "staged.md": "staged before",
      "unstaged.md": "unstaged before",
    });
    const repo = Git.at(root);

    expect(await repo.status(), "clean").toEqual(onMain());
    expect(await repo.isDirty(), "clean isDirty").toBe(false);
    expect(await repo.head(), "head matches rev-parse").toBe(
      (await runGit(root, "rev-parse", "HEAD")).trim()
    );

    await writeTree(root, {
      "both.md": "both staged",
      "fresh.md": "new",
      "staged.md": "staged after",
      "unstaged.md": "unstaged after",
    });
    await runGit(root, "add", "staged.md", "both.md");
    await writeTree(root, { "both.md": "both staged and then edited again" });
    await runGit(root, "mv", "old-name.md", "new-name.md");

    expect(await repo.isDirty(), "dirty isDirty").toBe(true);

    expect(await repo.status(), "after changes and a rename").toEqual(
      onMain(
        change("both.md", "staged", "unstaged"),
        change("fresh.md", "untracked"),
        change("new-name.md", "staged"),
        change("old-name.md", "staged"),
        change("staged.md", "staged"),
        change("unstaged.md", "unstaged")
      )
    );

    await writeTree(root, { "new-name.md": "renamed content, edited after" });
    const edited = await repo.status();
    expect(edited, "after editing the renamed file").toEqual(
      onMain(
        change("both.md", "staged", "unstaged"),
        change("fresh.md", "untracked"),
        change("new-name.md", "staged", "unstaged"),
        change("old-name.md", "staged"),
        change("staged.md", "staged"),
        change("unstaged.md", "unstaged")
      )
    );
    expect(JSON.stringify(edited), "no absolute path").not.toContain(root);

    await runGit(root, "checkout", "-q", "--detach", "HEAD");
    expect(await repo.status(), "detached").toEqual({
      ...edited,
      branch: null,
      detached: true,
    });
  });

  it("confines a nested Workspace to its own paths, keeping odd filenames literally", async () => {
    const repository = await makeRepository({
      "..leading/kept.md": "hello",
      "inside/nested/kept.md": "hello",
      "outside/other.md": "hello",
    });
    await writeTree(repository, {
      "..leading/kept.md": "changed",
      "inside/C:notes.md": "colon after a letter",
      "inside/D:": "a name that is only a drive letter",
      [join("inside", String.raw`..\..\secretdir\pwned.txt`)]: "hostile name",
      [join("inside", String.raw`a\b.md`)]: "backslashes",
      "inside/fresh.md": "new",
      "inside/nested/kept.md": "changed",
      "inside/notes:2026.md": "colon in the middle",
      "outside/fresh.md": "new",
      "outside/other.md": "changed",
      "untracked-ancestor/sub/fresh.md": "new",
    });

    const inside = await Git.at(join(repository, "inside")).status();
    expect(inside, "inside").toEqual(
      onMain(
        change(String.raw`..\..\secretdir\pwned.txt`, "untracked"),
        change("C:notes.md", "untracked"),
        change("D:", "untracked"),
        change(String.raw`a\b.md`, "untracked"),
        change("fresh.md", "untracked"),
        change("nested/kept.md", "unstaged"),
        change("notes:2026.md", "untracked")
      )
    );
    const serialized = JSON.stringify(inside);
    expect(serialized, "inside names nothing outside").not.toContain("outside");
    expect(serialized, "inside has no absolute path").not.toContain(repository);

    expect(
      await Git.at(join(repository, "..leading")).status(),
      "directory whose name begins with dots"
    ).toEqual(onMain(change("kept.md", "unstaged")));

    expect(
      await Git.at(join(repository, "untracked-ancestor", "sub")).status(),
      "under a wholly untracked ancestor"
    ).toEqual(onMain(change("fresh.md", "untracked")));
  });

  it("reports no repository outside a working tree and unavailable when Git refuses the repository", async () => {
    const plain = await makeRoot({ "README.md": "hello" });
    const gone = await tempDirectory();
    await rm(gone, { force: true, recursive: true });
    const elsewhere = await makeRepository({ "README.md": "hello" });

    expect(await Git.at(plain).status(), "plain directory").toEqual({
      kind: "none",
    });
    await expect(
      Git.at(plain).isDirty(),
      "plain directory isDirty"
    ).rejects.toThrow("is not a git repository");
    expect(await Git.at(gone).status(), "directory that is gone").toEqual({
      kind: "none",
    });
    const previousGitDir = process.env.GIT_DIR;
    vi.stubEnv("GIT_DIR", join(elsewhere, ".git"));
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    try {
      expect(
        await Git.at(plain).status(),
        "inherited GIT_DIR pointing at another repository"
      ).toEqual({ kind: "none" });
    } finally {
      vi.stubEnv("GIT_DIR", previousGitDir);
    }

    const refusals: readonly [string, (root: string) => Promise<unknown>][] = [
      [
        "config Git refuses",
        (root) =>
          writeFile(
            join(root, ".git", "config"),
            "[core]\n\tbare = notabool\n"
          ),
      ],
      [
        "format Git cannot handle",
        (root) => runGit(root, "config", "core.repositoryformatversion", "99"),
      ],
      [
        "index that cannot be parsed",
        (root) => writeFile(join(root, ".git", "index"), "not an index"),
      ],
    ];
    for (const [label, breakRepository] of refusals) {
      const root = await makeRepository({ "README.md": "hello" });
      await breakRepository(root);
      const snapshot = await Git.at(root).status();
      expect(snapshot, label).toEqual({
        kind: "unavailable",
        reason: expect.stringMatching(UNAVAILABLE_REASON),
      });
      expect(JSON.stringify(snapshot), `${label} names no path`).not.toContain(
        root
      );
      await expect(
        Git.at(root)
          .isDirty()
          .catch((error: unknown) => {
            expect(error, `${label} isDirty error`).toBeInstanceOf(Error);
            expect(
              (error as Error).cause,
              `${label} isDirty preserves cause`
            ).toBeInstanceOf(Error);
            throw error;
          }),
        `${label} isDirty`
      ).rejects.toThrow(UNAVAILABLE_REASON);
    }
  });

  it("opens only a working tree, never a plain directory or a resource URI", async () => {
    const root = await makeRepository({ "README.md": "hello" });
    const plain = await makeRoot({ "a.md": "hi" });

    expect(await Git.isRepository(root), "repository").toBe(true);
    expect((await Git.open(root))?.root, "open repository").toBe(root);
    const refused: readonly [string, string][] = [
      ["plain directory", plain],
      ["resource URI", "foundry://abc.artifact"],
    ];
    for (const [label, path] of refused) {
      expect(await Git.isRepository(path), label).toBe(false);
      expect(await Git.open(path), `open ${label}`).toBeNull();
    }
  });
});

describe("git extension", () => {
  it("attaches to working-tree Workspaces, reads live status without writing, and carries its runner", async () => {
    const root = await makeRepository({ "README.md": "hello" });
    const plain = await makeRoot({ "README.md": "hello" });
    const store = new MemoryWorkspaceStore();
    const workspaces = new Workspaces({ store })
      .extend(directory())
      .extend(git());
    const tracked = await workspaces.load({ path: root });
    const untracked = await workspaces.load({ path: plain });

    expect(untracked.git, "plain directory").toBeUndefined();

    await writeFile(join(root, "README.md"), "changed outside the workspace");
    const entriesBefore = await store.listEntries(tracked.id);
    const registrationBefore = await store.getWorkspace(tracked.id);
    expect(await tracked.git?.status(), "live status").toEqual(
      onMain(change("README.md", "unstaged"))
    );
    expect(await store.listEntries(tracked.id), "entries after status").toEqual(
      entriesBefore
    );
    expect(
      await store.getWorkspace(tracked.id),
      "registration after status"
    ).toEqual(registrationBefore);
    expect(
      (await tracked.files()).map((file) => file.path),
      "files"
    ).toEqual(["README.md"]);

    await writeFile(join(root, "arrived.md"), "new file");
    await tracked.refresh();
    expect(
      (await store.listEntries(tracked.id)).map((entry) => entry.path).sort(),
      "entries after refresh"
    ).toEqual(["README.md", "arrived.md"]);
    await workspaces.closeAll();

    const runner = recordingRunner();
    const injected = new Workspaces().extend(directory()).extend(git(runner));
    const carried = await injected.load({ path: root });
    expect(await carried.git?.worktrees(), "worktrees by runner").toEqual([]);
    expect(runner.calls, "runner calls").toEqual([
      `${await realpath(root)}: git rev-parse --is-inside-work-tree`,
      `${await realpath(root)}: git worktree list --porcelain -z`,
    ]);
    await injected.closeAll();
  });

  it("composes a Git workspace by hand from directorySource, Workspace, and Git.at", async () => {
    const root = await realpath(await makeRepository({ "README.md": "hello" }));
    const store = new MemoryWorkspaceStore();
    const record = registration({ path: root });
    await seed(store, record);

    const workspace = new Workspace(
      record,
      {
        catalog: new WorkspaceCatalog(store, () => undefined),
        clock: Date.now,
        close: () => Promise.resolve(),
        id: () => crypto.randomUUID(),
        report: () => undefined,
        serialize: (_workspaceId, task) => task(),
      },
      directorySource(root)
    );

    expect(Git.at(workspace.source.path).root, "root").toBe(root);
    expect(
      (await workspace.refresh()).entries.map((entry) => entry.path),
      "refreshed entries"
    ).toEqual(["README.md"]);
  });
});

describe("Git worktrees", () => {
  it("cuts detached and branched worktrees, lists them, and removes them", async () => {
    const repository = await makeRepository({ "README.md": "hello" });
    const home = await tempDirectory("worktree-home");
    const repo = Git.at(repository);

    const detached = await repo.worktree({ base: "main", home });
    expect(detached.repository, "detached repository").toBe(repository);
    expect(detached.branch, "detached branch").toBeNull();
    expect(detached.root.startsWith(home), "detached under home").toBe(true);
    expect(await detached.status(), "detached status").toEqual({
      branch: null,
      detached: true,
      kind: "repository",
      paths: [],
    });

    const branched = await repo.worktree({
      base: "main",
      branch: "review/1",
      home,
    });
    expect(branched.branch, "branched branch").toBe("review/1");
    expect(await branched.status(), "branched status").toMatchObject({
      branch: "review/1",
      detached: false,
    });
    expect(
      (await repo.worktrees()).map((tree) => [tree.root, tree.branch]),
      "listed"
    ).toEqual(
      expect.arrayContaining([
        [detached.root, null],
        [branched.root, "review/1"],
      ])
    );
    expect((await repo.worktrees()).length, "listed count").toBe(2);
    expect(await repo.hasBranch("review/1"), "branch created").toBe(true);

    await detached.remove();
    await expect(
      detached.remove(),
      "second remove is idempotent"
    ).resolves.toBeUndefined();
    await expect(
      detached[Symbol.asyncDispose](),
      "dispose after remove is idempotent"
    ).resolves.toBeUndefined();
    await branched[Symbol.asyncDispose]();
    expect(await repo.worktrees(), "after remove").toEqual([]);
    expect(await readdir(home), "home after remove").toEqual([]);

    const defaulted = await repo.worktree();
    expect(defaulted.branch, "default worktree is detached").toBeNull();
    expect(await defaulted.head(), "default worktree base is HEAD").toBe(
      await repo.head()
    );
    expect(
      defaulted.root.startsWith(repository),
      "default home outside the repository"
    ).toBe(false);
    expect(
      defaulted.root.startsWith(await realpath(tmpdir())),
      "default home in the temp directory"
    ).toBe(true);
    await defaulted.remove();

    await runGit(repository, "branch", "existing/feature");
    const reused = await repo.worktree({
      branch: "existing/feature",
      home,
      reuse: true,
    });
    expect(reused.branch, "reused branch").toBe("existing/feature");
    expect(await reused.status(), "reused branch status (attached)").toEqual({
      branch: "existing/feature",
      detached: false,
      kind: "repository",
      paths: [],
    });
    await reused.remove();

    const createdWithReuse = await repo.worktree({
      branch: "fresh/feature",
      home,
      reuse: true,
    });
    expect(createdWithReuse.branch, "created branch with reuse: true").toBe(
      "fresh/feature"
    );
    expect(await repo.hasBranch("fresh/feature"), "fresh branch exists").toBe(
      true
    );
    await createdWithReuse.remove();

    const seen = await repo.withWorktree({ base: "main", home }, (tree) =>
      Promise.resolve(tree.root)
    );
    expect(seen.startsWith(home), "withWorktree body ran in home").toBe(true);
    await expect(
      repo.withWorktree({ base: "main", home }, () =>
        Promise.reject(new Error("body failed"))
      ),
      "withWorktree body throws"
    ).rejects.toThrow("body failed");
    expect(await repo.worktrees(), "after withWorktree").toEqual([]);
    expect(await readdir(home), "home after withWorktree").toEqual([]);
  });

  it.each([
    {
      expected: "invalid reference: --lock",
      label: "a base that looks like an option",
      options: { base: "--lock" },
    },
    {
      expected: 'branch "taken" already exists',
      label: "a branch that already exists",
      options: { base: "main", branch: "taken" },
    },
    {
      expected: 'Invalid branch name "-D"',
      label: "a branch name starting with a dash",
      options: { base: "main", branch: "-D" },
    },
    {
      expected: 'Invalid branch name "   "',
      label: "a blank branch name",
      options: { base: "main", branch: "   " },
    },
    {
      expected: 'Invalid branch name "bad..name"',
      label: "a branch name with double dots",
      options: { base: "main", branch: "bad..name" },
    },
  ])(
    "refuses $label and leaves no directory behind",
    async ({ expected, label, options }) => {
      const repository = await makeRepository({ "README.md": "hello" });
      await runGit(repository, "branch", "taken");
      const home = await tempDirectory("worktree-home");
      const repo = Git.at(repository);

      await expect(repo.worktree({ ...options, home }), label).rejects.toThrow(
        expected
      );
      expect(await readdir(home), `${label} home`).toEqual([]);
      expect(await repo.worktrees(), `${label} worktrees`).toEqual([]);
      expect(
        await repo.hasBranch("taken"),
        `${label} leaves existing branches untouched`
      ).toBe(true);
    }
  );

  it("routes isRepository, status, and hasBranch through the injected runner and rejects outside a repository", async () => {
    const repository = await makeRepository({ "README.md": "hello" });
    const calls: string[][] = [];
    const run = (_cwd: string, args: readonly string[]): Promise<string> => {
      calls.push([...args]);
      if (args[0] === "rev-parse" && args.includes("--show-toplevel")) {
        return Promise.resolve(`true\n${repository}\n`);
      }
      if (args[0] === "rev-parse") {
        return Promise.resolve("true\n");
      }
      if (args[0] === "status") {
        return Promise.resolve("# branch.head custom\0");
      }
      if (
        args[0] === "show-ref" &&
        args.includes("refs/heads/design/palette")
      ) {
        return Promise.resolve("");
      }
      if (args[0] === "show-ref") {
        return Promise.reject(
          Object.assign(new Error("missing"), { exitCode: 1 })
        );
      }
      return Promise.resolve("");
    };

    expect(await Git.isRepository(repository, { run }), "isRepository").toBe(
      true
    );
    const repo = Git.at(repository, { run });
    expectTypeOf(repo).toExtend<WorkspaceGit>();
    expect(await repo.hasBranch("design/palette"), "existing").toBe(true);
    expect(await repo.hasBranch("design/other"), "missing").toBe(false);
    expect(await repo.status(), "status").toEqual({
      branch: "custom",
      detached: false,
      kind: "repository",
      paths: [],
    });
    expect(
      calls.map((args) => args[0]),
      "injected commands"
    ).toEqual(["rev-parse", "show-ref", "show-ref", "rev-parse", "status"]);
    await expect(
      Git.at(await makeRoot({ "a.md": "hi" })).hasBranch("main"),
      "outside a repository"
    ).rejects.toThrow();
  });

  it("routes every command through the injected runner and deletes only directories it cut", async () => {
    const repository = await makeRepository({ "README.md": "hello" });
    const runner = recordingRunner();
    const repo = Git.at(repository, runner);

    const branched = await repo.worktree({ base: "main", branch: "b" });
    expectTypeOf(branched).toExtend<WorkspaceWorktree>();
    await branched.remove();
    const home = await tempDirectory("worktree-home");
    const seen = await repo.withWorktree({ base: "HEAD", home }, (tree) =>
      Promise.resolve(tree.root)
    );

    expect(runner.calls, "runner calls").toEqual([
      `${repository}: git show-ref --verify --quiet refs/heads/b`,
      `${repository}: git worktree add -b b -- ${branched.root} main`,
      `${repository}: git worktree remove --force -- ${branched.root}`,
      `${repository}: git worktree add --detach -- ${seen} HEAD`,
      `${repository}: git worktree remove --force -- ${seen}`,
    ]);
    expect(seen.startsWith(home), "cut under home").toBe(true);
    expect(await readdir(home), "pretended cut removed").toEqual([]);
    await expect(
      readdir(branched.root),
      "pretended branch cut removed"
    ).rejects.toThrow();

    const existing = await makeRoot({ "existing.txt": "kept" });
    await new Worktree(existing, repository, null, runner).remove();
    expect(await readdir(existing), "existing checkout kept").toEqual([
      "existing.txt",
    ]);
    expect(runner.calls.at(-1), "existing checkout removal").toBe(
      `${repository}: git worktree remove -- ${existing}`
    );

    let removeAttempts = 0;
    const flaky = new Worktree(existing, repository, null, {
      run: (_cwd, args) => {
        if (args[0] === "worktree" && args[1] === "remove") {
          removeAttempts += 1;
          if (removeAttempts === 1) {
            return Promise.reject(new Error("transient lock"));
          }
        }
        return Promise.resolve("");
      },
    });
    await expect(flaky.remove(), "transient remove failure").rejects.toThrow(
      "transient lock"
    );
    await expect(flaky.remove(), "retry succeeds").resolves.toBeUndefined();
    await expect(
      flaky.remove(),
      "cached after success"
    ).resolves.toBeUndefined();
    expect(removeAttempts, "only two remove attempts total").toBe(2);
  });

  it("hardens hasBranch, disables repo fsmonitor, protects dirty unmanaged worktrees, and preserves primary body error in withWorktree", async () => {
    const repository = await makeRepository({ "README.md": "hello" });
    const repo = Git.at(repository);

    await expect(
      repo.hasBranch("-D"),
      "hasBranch rejects option-like name"
    ).rejects.toThrow('Invalid branch name "-D"');
    await expect(
      repo.hasBranch("bad..name"),
      "hasBranch rejects double-dot name"
    ).rejects.toThrow('Invalid branch name "bad..name"');

    const marker = join(repository, "fsmonitor-ran.txt");
    await runGit(
      repository,
      "config",
      "core.fsmonitor",
      `touch ${JSON.stringify(marker)}`
    );
    await repo.status();
    await expect(
      readdir(repository).then((names) => names.includes("fsmonitor-ran.txt")),
      "core.fsmonitor is disabled in execGit"
    ).resolves.toBe(false);

    const unmanagedDir = await tempDirectory("unmanaged-wt");
    const unmanagedRoot = join(unmanagedDir, "dirty-wt");
    await runGit(
      repository,
      "worktree",
      "add",
      "--detach",
      "--",
      unmanagedRoot,
      "HEAD"
    );
    await writeFile(join(unmanagedRoot, "unsaved.txt"), "important work");

    const resolvedUnmanaged = await realpath(unmanagedRoot);
    const listed = await repo.worktrees();
    expect(
      listed.map((wt) => wt.root),
      "worktrees() still lists unmanaged worktrees"
    ).toContain(resolvedUnmanaged);
    const listedUnmanaged = listed.find((wt) => wt.root === resolvedUnmanaged);
    expect(listedUnmanaged, "unmanaged worktree present").toBeDefined();
    await expect(
      listedUnmanaged?.remove(),
      "unmanaged dirty worktree is not force-deleted"
    ).rejects.toThrow();
    expect(
      await readdir(unmanagedRoot),
      "unmanaged dirty file preserved"
    ).toContain("unsaved.txt");

    await listedUnmanaged?.remove({ force: true });
    expect(
      (await repo.worktrees()).map((wt) => wt.root),
      "explicit force removes owned listed worktree"
    ).not.toContain(resolvedUnmanaged);

    const runner = recordingRunner();
    const failRemoveRepo = Git.at(repository, {
      run: (cwd, args) => {
        if (args[0] === "worktree" && args[1] === "remove") {
          return Promise.reject(new Error("remove failed"));
        }
        return runner.run(cwd, args);
      },
    });
    const home = await tempDirectory("with-wt-err");
    await expect(
      failRemoveRepo.withWorktree({ home }, () =>
        Promise.reject(new Error("primary body error"))
      ),
      "withWorktree preserves primary body error when remove also fails"
    ).rejects.toThrow("primary body error");

    const oldGitCalls: string[][] = [];
    const oldGitRepo = Git.at("/repo", {
      run: (_cwd, args) => {
        oldGitCalls.push([...args]);
        if (args.includes("-z")) {
          return Promise.reject(
            new GitExecError("error: unknown switch `z'", {
              cause: new Error("exit 129"),
              exitCode: 129,
              stderr: "error: unknown switch `z'\nusage: git worktree list",
            })
          );
        }
        return Promise.resolve(
          [
            "worktree /repo",
            "HEAD 1111111",
            "branch refs/heads/main",
            "",
            "worktree /repo-wt",
            "HEAD 2222222",
            "branch refs/heads/feature",
            "",
          ].join("\n")
        );
      },
    });
    const fallbackWorktrees = await oldGitRepo.worktrees();
    expect(
      fallbackWorktrees.map((wt) => ({ branch: wt.branch, root: wt.root })),
      "falls back to newline-delimited porcelain on Git < 2.36"
    ).toEqual([{ branch: "feature", root: "/repo-wt" }]);
    expect(oldGitCalls, "tried -z then fell back").toEqual([
      ["worktree", "list", "--porcelain", "-z"],
      ["worktree", "list", "--porcelain"],
    ]);
  });

  it("opens and verifies existing worktrees (linked, subdirectory, primary, detached, unborn) and enforces repository boundaries", async () => {
    const repository = await makeRepository({ "README.md": "seed\n" });
    const canonicalRepo = await realpath(repository);
    const repo = Git.at(repository);
    const head = await repo.head();

    const wtParent = await tempDirectory("open-wt-linked");
    const linkedPath = join(wtParent, "feature-wt");
    await runGit(
      repository,
      "worktree",
      "add",
      "-b",
      "feat/connected",
      "--",
      linkedPath,
      "HEAD"
    );
    const nestedDir = join(linkedPath, "nested", "sub");
    await mkdir(nestedDir, { recursive: true });
    await writeFile(join(linkedPath, "unsaved.txt"), "keep me\n");
    const canonicalLinked = await realpath(linkedPath);

    const openedLinked = await repo.openWorktree(linkedPath);
    expect(openedLinked.root, "canonical linked root").toBe(canonicalLinked);
    expect(openedLinked.repository, "primary repository root").toBe(
      canonicalRepo
    );
    expect(openedLinked.branch, "linked branch").toBe("feat/connected");
    expect(await openedLinked.head(), "linked head matches").toBe(head);
    const listedFromLinked = await openedLinked.worktrees();
    expect(
      listedFromLinked.find((entry) => entry.root === canonicalLinked)
        ?.repository,
      "worktrees() called from a linked worktree still reports canonical primary repository"
    ).toBe(canonicalRepo);

    const openedFromSubdir = await repo.openWorktree(nestedDir);
    expect(
      openedFromSubdir.root,
      "subdirectory resolves to worktree root"
    ).toBe(canonicalLinked);
    expect(openedFromSubdir.branch, "subdirectory keeps branch").toBe(
      "feat/connected"
    );

    await expect(
      openedLinked.remove(),
      "non-owned opened worktree refuses implicit force removal when dirty"
    ).rejects.toThrow();
    expect(
      await readdir(linkedPath),
      "dirty file preserved after failed non-owned remove"
    ).toContain("unsaved.txt");

    const detachedPath = join(wtParent, "detached-wt");
    await runGit(
      repository,
      "worktree",
      "add",
      "--detach",
      "--",
      detachedPath,
      "HEAD"
    );
    const openedDetached = await repo.openWorktree(detachedPath);
    expect(
      openedDetached.branch,
      "detached worktree has null branch"
    ).toBeNull();
    expect(openedDetached.root, "detached worktree root").toBe(
      await realpath(detachedPath)
    );

    const openedPrimary = await repo.openWorktree(".");
    expect(openedPrimary.root, "primary worktree opens via relative path").toBe(
      canonicalRepo
    );
    expect(openedPrimary.repository, "primary repository is itself").toBe(
      canonicalRepo
    );
    expect(openedPrimary.branch, "primary branch").toBe("main");

    const otherRepo = await makeRepository({ "README.md": "other\n" });
    const canonicalOther = await realpath(otherRepo);
    await expect(
      repo.openWorktree(otherRepo),
      "cross-repository worktree rejected by default"
    ).rejects.toThrow("belongs to a different git repository");

    const openedOther = await repo.openWorktree(otherRepo, {
      sameRepository: false,
    });
    expect(openedOther.root, "sameRepository: false opens other repo").toBe(
      canonicalOther
    );
    expect(openedOther.repository, "other repo is its own repository").toBe(
      canonicalOther
    );

    const unbornRepo = await tempDirectory("open-wt-unborn");
    await runGit(unbornRepo, "init", "-b", "unborn-main");
    const openedUnborn = await Git.at(unbornRepo).openWorktree(".");
    expect(openedUnborn.branch, "unborn branch resolved via symbolic-ref").toBe(
      "unborn-main"
    );

    const plainDir = await tempDirectory("open-wt-plain");
    await expect(
      repo.openWorktree(""),
      "empty worktree path rejected"
    ).rejects.toThrow("cannot be blank");
    await expect(
      repo.openWorktree("   "),
      "whitespace-only worktree path rejected"
    ).rejects.toThrow("cannot be blank");
    await expect(
      repo.openWorktree(plainDir),
      "plain non-git directory rejected"
    ).rejects.toThrow("not inside a git worktree");

    await expect(
      repo.openWorktree(join(plainDir, "missing")),
      "missing directory rejected"
    ).rejects.toThrow("does not exist");

    const filePath = join(linkedPath, "unsaved.txt");
    await expect(
      repo.openWorktree(filePath),
      "file path rejected"
    ).rejects.toThrow("not a directory");

    if (process.platform !== "win32") {
      const newlineParent = await tempDirectory("open-wt-newline");
      const newlinePath = join(newlineParent, "wt\nx");
      await runGit(
        canonicalRepo,
        "worktree",
        "add",
        "-b",
        "feat/newline-path",
        "--",
        newlinePath,
        "HEAD"
      );
      const openedNewline = await repo.openWorktree(newlinePath);
      expect(
        openedNewline.root,
        "worktree path containing a newline is preserved"
      ).toBe(await realpath(newlinePath));
      expect(openedNewline.branch, "newline worktree branch").toBe(
        "feat/newline-path"
      );
    }
  });
});
