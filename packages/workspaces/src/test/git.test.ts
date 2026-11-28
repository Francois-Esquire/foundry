import { execFile as execFileCallback } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterAll, describe, expect, it } from "vitest";
import { WorkspaceCatalog } from "../catalog";
import { directorySource } from "../node";
import type { GitPathStatus } from "../node/git";
import { Git, git as gitExtension, Worktree } from "../node/git";
import { MemoryWorkspaceStore } from "../store/memory";
import { hostWorkspace, seed } from "../testing/records";
import { Workspace } from "../workspace";
import { interceptCommits } from "./helpers/commits";
import { directoryWorkspaces } from "./helpers/directory-workspaces";

const inspectGit = (root: string) => Git.at(root).status();

const execFile = promisify(execFileCallback);
const roots: string[] = [];

afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { force: true, recursive: true }))
  );
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_AUTHOR_NAME: "Workspace Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Workspace Fixture",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    },
  });
  return stdout.trim();
}

async function makeDirectory(
  tree: Record<string, string> = {}
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "foundry-workspace-git-"));
  roots.push(root);
  await write(root, tree);
  return root;
}

async function write(root: string, tree: Record<string, string>) {
  for (const [relativePath, contents] of Object.entries(tree)) {
    const absolute = join(root, relativePath);
    await mkdir(join(absolute, ".."), { recursive: true });
    await writeFile(absolute, contents);
  }
}

async function makeRepository(tree: Record<string, string>): Promise<string> {
  const root = await makeDirectory(tree);
  await git(root, "init", "-b", "main");
  await git(root, "add", "-A");
  await git(root, "commit", "-m", "first");
  return root;
}

function statusFor(
  paths: readonly GitPathStatus[],
  path: string
): GitPathStatus | undefined {
  return paths.find((entry) => entry.path === path);
}

describe("Git.status outside a repository", () => {
  it("reports no capability for an ordinary directory", async () => {
    const root = await makeDirectory({ "README.md": "hello" });

    expect(await inspectGit(root)).toEqual({ kind: "none" });
  });

  it("ignores an inherited GIT_DIR that points at another repository", async () => {
    const repository = await makeRepository({ "README.md": "hello" });
    const plain = await makeDirectory({ "notes.md": "plain" });
    const inherited = process.env.GIT_DIR;
    process.env.GIT_DIR = join(repository, ".git");
    try {
      expect(await inspectGit(plain)).toEqual({ kind: "none" });
    } finally {
      if (inherited === undefined) {
        Reflect.deleteProperty(process.env, "GIT_DIR");
      } else {
        process.env.GIT_DIR = inherited;
      }
    }
  });

  it("reports no capability for a directory that is gone", async () => {
    const root = await makeDirectory();
    await rm(root, { force: true, recursive: true });

    expect(await inspectGit(root)).toEqual({ kind: "none" });
  });
});

describe("Git.status at a repository root", () => {
  it("names the current branch and reports a clean tree as no paths", async () => {
    const root = await makeRepository({ "README.md": "hello" });

    expect(await inspectGit(root)).toEqual({
      branch: "main",
      detached: false,
      kind: "repository",
      paths: [],
    });
  });

  it("distinguishes staged, unstaged, and untracked paths", async () => {
    const root = await makeRepository({
      "staged.md": "before",
      "unstaged.md": "before",
    });
    await write(root, {
      "fresh.md": "new",
      "staged.md": "after",
      "unstaged.md": "after",
    });
    await git(root, "add", "staged.md");

    const snapshot = await inspectGit(root);
    if (snapshot.kind !== "repository") {
      throw new Error("expected a repository");
    }

    expect(statusFor(snapshot.paths, "staged.md")).toEqual({
      path: "staged.md",
      staged: true,
      unstaged: false,
      untracked: false,
    });
    expect(statusFor(snapshot.paths, "unstaged.md")).toEqual({
      path: "unstaged.md",
      staged: false,
      unstaged: true,
      untracked: false,
    });
    expect(statusFor(snapshot.paths, "fresh.md")).toEqual({
      path: "fresh.md",
      staged: false,
      unstaged: false,
      untracked: true,
    });
  });

  it("reports a path edited after staging as both staged and unstaged", async () => {
    const root = await makeRepository({ "both.md": "before" });
    await write(root, { "both.md": "staged" });
    await git(root, "add", "both.md");
    await write(root, { "both.md": "and then edited again" });

    const snapshot = await inspectGit(root);
    if (snapshot.kind !== "repository") {
      throw new Error("expected a repository");
    }

    expect(statusFor(snapshot.paths, "both.md")).toEqual({
      path: "both.md",
      staged: true,
      unstaged: true,
      untracked: false,
    });
  });

  it("reports both ends of a rename", async () => {
    const root = await makeRepository({ "old-name.md": "hello" });
    await git(root, "mv", "old-name.md", "new-name.md");

    const snapshot = await inspectGit(root);
    if (snapshot.kind !== "repository") {
      throw new Error("expected a repository");
    }

    expect(snapshot.paths.map((entry) => entry.path)).toEqual([
      "new-name.md",
      "old-name.md",
    ]);
    expect(snapshot.paths.every((entry) => entry.staged)).toBe(true);
  });

  it("gives a rename's origin the index column alone", async () => {
    const root = await makeRepository({ "old-name.md": "hello" });
    await git(root, "mv", "old-name.md", "new-name.md");
    await write(root, { "new-name.md": "hello, edited afterwards" });

    const snapshot = await inspectGit(root);
    if (snapshot.kind !== "repository") {
      throw new Error("expected a repository");
    }

    expect(statusFor(snapshot.paths, "old-name.md")).toEqual({
      path: "old-name.md",
      staged: true,
      unstaged: false,
      untracked: false,
    });
    expect(statusFor(snapshot.paths, "new-name.md")).toEqual({
      path: "new-name.md",
      staged: true,
      unstaged: true,
      untracked: false,
    });
  });

  it("names no branch on a detached HEAD", async () => {
    const root = await makeRepository({ "README.md": "hello" });
    const head = await git(root, "rev-parse", "HEAD");
    await git(root, "checkout", "--detach", head);

    const snapshot = await inspectGit(root);
    if (snapshot.kind !== "repository") {
      throw new Error("expected a repository");
    }

    expect(snapshot.detached).toBe(true);
    expect(snapshot.branch).toBeNull();
  });
});

describe("Git.status inside a repository", () => {
  it("publishes only paths within the Workspace root, re-based onto it", async () => {
    const repository = await makeRepository({
      "inside/nested/kept.md": "hello",
      "outside/other.md": "hello",
    });
    await write(repository, {
      "inside/fresh.md": "new",
      "inside/nested/kept.md": "changed",
      "outside/fresh.md": "new",
      "outside/other.md": "changed",
    });

    const snapshot = await inspectGit(join(repository, "inside"));
    if (snapshot.kind !== "repository") {
      throw new Error("expected a repository");
    }

    expect(snapshot.branch).toBe("main");
    expect(snapshot.paths.map((entry) => entry.path)).toEqual([
      "fresh.md",
      "nested/kept.md",
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("outside");
  });

  it("keeps a backslash in a filename, which POSIX allows and Git reports literally", async () => {
    const repository = await makeRepository({ "inside/kept.md": "hello" });
    await write(repository, {
      [join("inside", String.raw`a\b.md`)]: "backslashes",
      [join("inside", String.raw`..\..\secretdir\pwned.txt`)]: "hostile name",
    });

    const snapshot = await inspectGit(join(repository, "inside"));
    if (snapshot.kind !== "repository") {
      throw new Error("expected a repository");
    }

    expect(snapshot.paths.map((entry) => entry.path)).toEqual([
      String.raw`..\..\secretdir\pwned.txt`,
      String.raw`a\b.md`,
    ]);
    expect(
      snapshot.paths.every((entry) => !entry.path.split("/").includes(".."))
    ).toBe(true);
  });

  it("keeps a colon in a filename, which POSIX allows and no Git path ever means as a drive", async () => {
    const repository = await makeRepository({ "inside/kept.md": "hello" });
    await write(repository, {
      [join("inside", "C:notes.md")]: "colon after a letter",
      [join("inside", "D:")]: "a name that is only a drive letter",
      [join("inside", "notes:2026.md")]: "colon in the middle",
    });

    const snapshot = await inspectGit(join(repository, "inside"));
    if (snapshot.kind !== "repository") {
      throw new Error("expected a repository");
    }

    expect(snapshot.paths.map((entry) => entry.path)).toEqual([
      "C:notes.md",
      "D:",
      "notes:2026.md",
    ]);
  });

  it("publishes the changes of a Workspace directory whose name begins with dots", async () => {
    const repository = await makeRepository({ "..leading/kept.md": "hello" });
    await write(repository, { "..leading/kept.md": "changed" });

    const snapshot = await inspectGit(join(repository, "..leading"));
    if (snapshot.kind !== "repository") {
      throw new Error("expected a repository");
    }

    expect(snapshot.paths.map((entry) => entry.path)).toEqual(["kept.md"]);
  });

  it("reports untracked files inside a nested workspace under a wholly untracked ancestor", async () => {
    const repository = await makeRepository({ "README.md": "hello" });
    await write(repository, {
      "untracked-ancestor/sub/fresh.md": "new",
    });

    const snapshot = await inspectGit(
      join(repository, "untracked-ancestor", "sub")
    );
    if (snapshot.kind !== "repository") {
      throw new Error("expected a repository");
    }

    expect(snapshot.paths).toEqual([
      {
        path: "fresh.md",
        staged: false,
        unstaged: false,
        untracked: true,
      },
    ]);
  });

  it("returns no absolute path anywhere in the snapshot", async () => {
    const repository = await makeRepository({ "inside/kept.md": "hello" });
    await write(repository, { "inside/kept.md": "changed" });

    const snapshot = await inspectGit(join(repository, "inside"));

    expect(JSON.stringify(snapshot)).not.toContain(repository);
  });
});

describe("Git.status failures", () => {
  it("reports a repository whose config Git refuses as unavailable", async () => {
    const root = await makeRepository({ "README.md": "hello" });
    await writeFile(
      join(root, ".git", "config"),
      "[core]\n\tbare = notabool\n"
    );

    expect(await inspectGit(root)).toMatchObject({ kind: "unavailable" });
  });

  it("reports a repository format Git cannot handle as unavailable", async () => {
    const root = await makeRepository({ "README.md": "hello" });
    await git(root, "config", "core.repositoryformatversion", "99");

    expect(await inspectGit(root)).toMatchObject({ kind: "unavailable" });
  });

  it("reports a repository whose index cannot be parsed as unavailable", async () => {
    const root = await makeRepository({ "README.md": "hello" });
    await writeFile(join(root, ".git", "index"), "not an index");

    expect(await inspectGit(root)).toMatchObject({ kind: "unavailable" });
  });

  it("names no absolute path in an unavailable reason", async () => {
    const root = await makeRepository({ "README.md": "hello" });
    await writeFile(
      join(root, ".git", "config"),
      "[core]\n\tbare = notabool\n"
    );

    expect(JSON.stringify(await inspectGit(root))).not.toContain(root);
  });

  it("still reports a plain directory as no repository, not as unavailable", async () => {
    expect(await inspectGit(await makeDirectory({ "a.md": "hi" }))).toEqual({
      kind: "none",
    });
  });
});

describe("Git.isRepository and Git.open", () => {
  it("answers for a working tree root and never for a resource URI", async () => {
    const root = await makeRepository({ "README.md": "hello" });

    expect(await Git.isRepository(root)).toBe(true);
    expect(await Git.isRepository("foundry://abc.artifact")).toBe(false);
    expect((await Git.open(root))?.root).toBe(root);
    expect(await Git.open("foundry://abc.artifact")).toBeNull();
  });

  it("is false for a plain directory, so open returns null there", async () => {
    const root = await makeDirectory({ "a.md": "hi" });
    expect(await Git.isRepository(root)).toBe(false);
    expect(await Git.open(root)).toBeNull();
  });
});

describe("git extension", () => {
  it("applies to a directory Workspace inside a working tree and reads live status", async () => {
    const root = await makeRepository({ "README.md": "hello" });
    const workspaces = directoryWorkspaces().extend(gitExtension());
    const added = await workspaces.load({ path: root });

    await writeFile(join(root, "README.md"), "changed outside the workspace");
    const snapshot = await added.git?.status();

    expect(snapshot).toEqual({
      branch: "main",
      detached: false,
      kind: "repository",
      paths: [
        { path: "README.md", staged: false, unstaged: true, untracked: false },
      ],
    });
    expect((await added.files()).map((file) => file.path)).toEqual([
      "README.md",
    ]);
  });

  it("does not apply to an ordinary directory", async () => {
    const root = await makeDirectory({ "README.md": "hello" });
    const workspaces = directoryWorkspaces().extend(gitExtension());
    const added = await workspaces.load({ path: root });

    expect(added.git).toBeUndefined();
  });

  it("carries the injected runner into worktrees and repository checks", async () => {
    const root = await makeRepository({ "README.md": "hello" });
    const runs: string[][] = [];
    const workspaces = directoryWorkspaces().extend(
      gitExtension({
        run: (cwd, args) => {
          runs.push([cwd, ...args]);
          return Promise.resolve(args[0] === "rev-parse" ? "true\n" : "");
        },
      })
    );
    const added = await workspaces.load({ path: root });

    await added.git?.worktrees();

    expect(runs).toEqual([
      [await realpath(root), "rev-parse", "--is-inside-work-tree"],
      [await realpath(root), "worktree", "list", "--porcelain"],
    ]);
  });

  it("removes the directory it cut, even when the runner only pretends", async () => {
    const root = await makeRepository({ "README.md": "hello" });
    const home = await mkdtemp(join(tmpdir(), "worktree-home-"));
    const runs: string[][] = [];
    const echoed = Git.at(root, {
      run: (_cwd, args) => {
        runs.push([...args]);
        return Promise.resolve("");
      },
    });
    try {
      const cut = await echoed.withWorktree({ base: "HEAD", home }, (tree) =>
        Promise.resolve(tree.root)
      );

      expect(runs.map((args) => args.slice(0, 2))).toEqual([
        ["worktree", "add"],
        ["worktree", "remove"],
      ]);
      expect(await readdir(home)).toEqual([]);
      expect(cut.startsWith(await realpath(home))).toBe(true);
    } finally {
      await rm(home, { force: true, recursive: true });
    }
  });

  it("leaves an existing checkout alone when the runner only pretends", async () => {
    const root = await makeRepository({ "README.md": "hello" });
    const existing = await mkdtemp(join(tmpdir(), "existing-checkout-"));
    await writeFile(join(existing, "existing.txt"), "kept");
    try {
      const checkout = new Worktree(existing, root, null, {
        run: () => Promise.resolve(""),
      });
      await checkout.remove();

      expect(await readdir(existing)).toEqual(["existing.txt"]);
    } finally {
      await rm(existing, { force: true, recursive: true });
    }
  });

  it("composes by hand with directorySource and Git.at", async () => {
    const root = await realpath(await makeRepository({ "README.md": "hello" }));
    const store = new MemoryWorkspaceStore();
    const record = hostWorkspace({ path: root });
    await seed(store, record);

    const workspace = new Workspace(
      record,
      {
        catalog: new WorkspaceCatalog(store, () => undefined),
        clock: () => new Date(),
        close: () => Promise.resolve(),
        id: () => crypto.randomUUID(),
        report: () => undefined,
        serialize: (_workspaceId, task) => task(),
      },
      directorySource(root)
    );
    const repo = Git.at(workspace.source.path);

    expect(repo.root).toBe(root);
    expect((await workspace.refresh()).entries.map((f) => f.path)).toEqual([
      "README.md",
    ]);
  });

  it("does not write while answering", async () => {
    const root = await makeRepository({ "README.md": "hello" });
    const store = new MemoryWorkspaceStore();
    const workspaces = directoryWorkspaces({ store }).extend(gitExtension());
    const added = await workspaces.load({ path: root });
    const { intercept } = interceptCommits(store);

    await added.git?.status();
    expect(intercept).not.toHaveBeenCalled();

    await writeFile(join(root, "arrived.md"), "new file");
    await added.refresh();
    expect(intercept).toHaveBeenCalledOnce();
  });
});

describe("Git worktrees", () => {
  it("checks a base out detached, lists it, and removes it", async () => {
    const repository = await makeRepository({ "README.md": "hello" });
    const home = await makeDirectory();
    const repo = Git.at(repository);

    const worktree = await repo.worktree({ base: "main", home });
    roots.push(worktree.root);
    expect(worktree.repository).toBe(repository);
    expect(worktree.branch).toBeNull();
    expect(await worktree.status()).toMatchObject({
      detached: true,
      kind: "repository",
      paths: [],
    });
    expect((await repo.worktrees()).map((entry) => entry.root)).toEqual([
      worktree.root,
    ]);

    await worktree.remove();
    expect(await repo.worktrees()).toEqual([]);
  });

  it("lands outside the repository by default", async () => {
    const repository = await makeRepository({ "README.md": "hello" });
    const worktree = await Git.at(repository).worktree({ base: "main" });
    expect(worktree.root.startsWith(repository)).toBe(false);
    await worktree.remove();
  });

  it("creates a branch at the base when asked", async () => {
    const repository = await makeRepository({ "README.md": "hello" });
    const home = await makeDirectory();

    const worktree = await Git.at(repository).worktree({
      base: "main",
      branch: "review/1",
      home,
    });
    expect(worktree.branch).toBe("review/1");
    expect(await worktree.status()).toMatchObject({ branch: "review/1" });
    expect((await Git.at(repository).worktrees())[0]?.branch).toBe("review/1");
    await worktree.remove();
  });

  it("withWorktree removes the checkout even when the body throws", async () => {
    const repository = await makeRepository({ "README.md": "hello" });
    const home = await makeDirectory();
    const repo = Git.at(repository);

    await expect(
      repo.withWorktree({ base: "main", home }, () =>
        Promise.reject(new Error("body failed"))
      )
    ).rejects.toThrow("body failed");
    expect(await repo.worktrees()).toEqual([]);
  });

  it("routes every command through the injected runner", async () => {
    const repository = await makeRepository({ "README.md": "hello" });
    const calls: string[] = [];
    const repo = Git.at(repository, {
      run: (cwd, args) => {
        calls.push(`${cwd}: git ${args.join(" ")}`);
        if (args[0] === "show-ref") {
          return Promise.reject(
            Object.assign(new Error("missing ref"), { exitCode: 1 })
          );
        }
        return Promise.resolve("");
      },
    });

    const worktree = await repo.worktree({ base: "main", branch: "b" });
    roots.push(worktree.root);
    await worktree.remove();
    expect(calls).toEqual([
      `${repository}: git show-ref --verify --quiet refs/heads/b`,
      `${repository}: git worktree add -b b -- ${worktree.root} main`,
      `${repository}: git worktree remove --force ${worktree.root}`,
    ]);
  });

  it("passes the revision after `--`, so a base is never read as an option", async () => {
    const repository = await makeRepository({ "README.md": "hello" });
    const home = await makeDirectory();
    const repo = Git.at(repository);

    await expect(repo.worktree({ base: "--lock", home })).rejects.toThrow(
      "invalid reference: --lock"
    );
    expect(await repo.worktrees()).toEqual([]);
  });

  it("removes the directory it cut when Git refuses the checkout", async () => {
    const repository = await makeRepository({ "README.md": "hello" });
    const home = await makeDirectory();

    await expect(
      Git.at(repository).worktree({ base: "--lock", home })
    ).rejects.toThrow("invalid reference: --lock");
    expect(await readdir(home)).toEqual([]);
  });

  it("routes isRepository, status, and hasBranch through the injected runner", async () => {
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

    expect(await Git.isRepository(repository, { run })).toBe(true);
    const repo = Git.at(repository, { run });
    expect(await repo.hasBranch("design/palette")).toBe(true);
    expect(await repo.hasBranch("design/other")).toBe(false);
    expect(await repo.status()).toEqual({
      branch: "custom",
      detached: false,
      kind: "repository",
      paths: [],
    });
    expect(calls.map((args) => args[0])).toEqual([
      "rev-parse",
      "show-ref",
      "show-ref",
      "rev-parse",
      "status",
    ]);
  });

  it("propagates unexpected Git failures from hasBranch outside a repository", async () => {
    const plain = await makeDirectory({ "a.md": "hi" });
    await expect(Git.at(plain).hasBranch("main")).rejects.toThrow();
  });

  it("refuses a branch that exists before cutting a directory", async () => {
    const repository = await makeRepository({ "README.md": "hello" });
    await git(repository, "branch", "taken");
    const home = await makeDirectory();
    await expect(
      Git.at(repository).worktree({ base: "main", branch: "taken", home })
    ).rejects.toThrow('branch "taken" already exists');
    expect(await readdir(home)).toEqual([]);
  });
});
