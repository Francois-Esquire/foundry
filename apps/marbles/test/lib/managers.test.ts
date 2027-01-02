import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSkill } from "@foundry/agents/skills";
import type { ArtifactId, ContentId } from "@foundry/artifacts";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { createContainers } from "@foundry/sandbox/node";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { workspaces as createWorkspaces } from "@foundry/workspaces/node";
import { git } from "@foundry/workspaces/node/git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { skills } from "~/authoring/resources";
import { workspaceStores } from "~/database/stores";
import { allowedMountRoots } from "~/host/mounts";
import { skillResolver } from "~/host/skills";
import {
  ensureWorktreeDir,
  nodeGitAt,
  repositoryRoot,
} from "~/host/workspaces";
import type { Bindings, ManagerArgs } from "~/lib/definitions/bindings";
import { ArtifactsManager, artifactIdFor } from "~/lib/managers/artifacts";
import {
  constraintsFor,
  SandboxesManager,
  sandboxFiles,
} from "~/lib/managers/sandboxes";
import { WorkspacesManager } from "~/lib/managers/workspaces";
import { current, RunScope } from "~/lib/runs/scope";
import { testMachine } from "./../helpers/records";
import { seedRepository } from "./../helpers/repository";

const NOT_A_REPOSITORY = /not a git repository/;
const UNKNOWN_SKILL = /unknown skill nope/;

let tmp: string;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "marbles-managers-"));
});

afterEach(async () => {
  await rm(tmp, { force: true, recursive: true });
});

const NO_BINDINGS = {} as Bindings;

function args(
  cwd = tmp
): ManagerArgs & { readonly written: unknown[]; run(): Promise<never> } {
  const scope = new RunScope(`run-${Math.random()}`, cwd);
  const frame = scope.frame(["root"]);
  const written: unknown[] = [];
  return {
    frame,
    async run() {
      throw new Error("No definition runner in this manager test");
    },
    scope,
    write: (value) => written.push(value),
    written,
  };
}

async function skill(dir: string, name: string, description = name) {
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\nUse ${name}.\n`
  );
}

describe("skills", () => {
  it("keeps binary skill files as bytes and takes skills defined in code", async () => {
    const workspace = join(tmp, "ws-bytes");
    const dir = join(workspace, "skills", "brand");
    await skill(dir, "brand");
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]);
    await writeFile(join(dir, "logo.png"), png);
    await writeFile(join(dir, "notes.md"), "Use the logo.");
    const resolve = skillResolver({ home: join(tmp, "none"), workspace });

    const [brand] = await resolve(skills.load());
    expect(brand?.files?.["logo.png"]).toEqual(png);
    expect(brand?.files?.["notes.md"]).toBe("Use the logo.");

    const tone = defineSkill({
      manifest:
        "---\nname: tone\ndescription: Write plainly.\n---\nWrite plainly.",
    });
    const defined = await resolve(skills.none().add(tone));
    expect(defined.map((entry) => entry.name)).toEqual(["tone"]);
    expect(
      (await resolve(skills.load().add(tone).pick("tone"))).map((e) => e.name)
    ).toEqual(["tone"]);
    await expect(resolve(skills.none())).resolves.toEqual([]);
  });

  it("loads global and workspace skills, adds globs, and picks by name", async () => {
    const home = join(tmp, "home");
    const workspace = join(tmp, "ws");
    await skill(join(home, ".foundry", "skills", "caveman"), "caveman");
    await skill(join(workspace, "skills", "unslop"), "unslop");
    await skill(join(workspace, "extra", "review", "deep"), "deep-review");
    await mkdir(join(workspace, "extra", "review", "notes"), {
      recursive: true,
    });
    await skill(join(tmp, "sibling", "skills", "shared"), "shared");
    const resolve = skillResolver({ home, workspace });

    const names = async (set: Parameters<typeof resolve>[0]) =>
      (await resolve(set)).map((entry) => entry.name).sort();

    await expect(names(undefined)).resolves.toEqual([]);
    await expect(names(skills.load())).resolves.toEqual(["caveman", "unslop"]);
    await expect(names(skills.load().add("./extra/review/*"))).resolves.toEqual(
      ["caveman", "deep-review", "unslop"]
    );
    await expect(
      names(skills.load().add("extra/**").pick("deep-review", "caveman"))
    ).resolves.toEqual(["caveman", "deep-review"]);
    await expect(names(skills.load().pick("nope"))).rejects.toThrow(
      UNKNOWN_SKILL
    );
    await expect(
      names(skills.load().add("../sibling/skills/*"))
    ).resolves.toEqual(["caveman", "shared", "unslop"]);
    await expect(
      names(skills.load().add(join(tmp, "sibling", "skills", "*")))
    ).resolves.toEqual(["caveman", "shared", "unslop"]);
    await expect(
      names(skills.load().add("extra/review/deep").pick("deep-review"))
    ).resolves.toEqual(["deep-review"]);
    const loaded = await resolve(skills.load());
    expect(loaded.find((entry) => entry.name === "unslop")?.instructions).toBe(
      "Use unslop."
    );
  });
});

describe("skills.load folders", () => {
  it("reads six folders, the workspace winning a name over the home", async () => {
    const home = join(tmp, "home");
    const workspace = join(tmp, "ws");
    const folders = [
      [home, ".agents/skills"],
      [home, ".claude/skills"],
      [home, ".foundry/skills"],
      [workspace, ".agents/skills"],
      [workspace, ".claude/skills"],
      [workspace, "skills"],
    ] as const;
    for (const [index, [root, dir]] of folders.entries()) {
      await skill(join(root, dir, `only-${index}`), `only-${index}`);
      await skill(join(root, dir, "shared"), "shared", `${root}/${dir}`);
    }
    const resolve = skillResolver({ home, workspace });
    const loaded = await resolve(skills.load());

    expect(loaded.map((entry) => entry.name).sort()).toEqual([
      "only-0",
      "only-1",
      "only-2",
      "only-3",
      "only-4",
      "only-5",
      "shared",
    ]);
    expect(loaded.find((entry) => entry.name === "shared")?.description).toBe(
      `${workspace}/skills`
    );
  });

  it("orders folders within a level: .agents, then .claude, then skills", async () => {
    const home = join(tmp, "home");
    const workspace = join(tmp, "ws");
    await skill(join(home, ".agents/skills/a"), "home", "agents");
    await skill(join(home, ".claude/skills/a"), "home", "claude");
    await skill(join(workspace, ".agents/skills/a"), "ws", "agents");
    await skill(join(workspace, ".claude/skills/a"), "ws", "claude");
    const descriptions = async () =>
      Object.fromEntries(
        (await skillResolver({ home, workspace })(skills.load())).map(
          (entry) => [entry.name, entry.description]
        )
      );

    await expect(descriptions()).resolves.toEqual({
      home: "claude",
      ws: "claude",
    });
    await skill(join(home, ".foundry/skills/a"), "home", "foundry");
    await skill(join(workspace, "skills/a"), "ws", "skills");
    await expect(descriptions()).resolves.toEqual({
      home: "foundry",
      ws: "skills",
    });
  });

  it("follows a symlinked skill folder", async () => {
    const workspace = join(tmp, "ws");
    await skill(join(tmp, "elsewhere", "linked"), "linked");
    await mkdir(join(workspace, ".claude/skills"), { recursive: true });
    await symlink(
      join(tmp, "elsewhere", "linked"),
      join(workspace, ".claude/skills/linked")
    );
    const loaded = await skillResolver({ home: join(tmp, "none"), workspace })(
      skills.load()
    );
    expect(loaded.map((entry) => entry.name)).toEqual(["linked"]);
  });

  it("adds one skill folder, or a glob of them under a dot folder", async () => {
    const workspace = join(tmp, "ws");
    await skill(join(workspace, ".claude/skills/review"), "review");
    await skill(join(workspace, ".claude/skills/tone"), "tone");
    const resolve = skillResolver({ home: join(tmp, "none"), workspace });
    const names = async (set: Parameters<typeof resolve>[0]) =>
      (await resolve(set)).map((entry) => entry.name).sort();

    await expect(
      names(skills.none().add(".claude/skills/review"))
    ).resolves.toEqual(["review"]);
    await expect(names(skills.none().add(".claude/skills/*"))).resolves.toEqual(
      ["review", "tone"]
    );
    await expect(
      names(skills.none().add("./.claude/skills/*"))
    ).resolves.toEqual(["review", "tone"]);
  });
});

describe("workspaces", () => {
  it("exposes the config directory as current, with files and git", async () => {
    const repo = await seedRepository();
    const catalogue = createWorkspaces().extend(git());
    try {
      const manager = new WorkspacesManager({
        catalogue,
        ensureDir: ensureWorktreeDir,
        gitAt: nodeGitAt(),
        root: repo,
      });
      const a = args(repo);
      const workspaces = manager.scoped(a);
      expect(workspaces.current.root).toBe(repo);
      const files = await workspaces.current.files();
      expect(files.map((file) => file.path)).toContain("README.md");
      expect(files.find((file) => file.path === "README.md")).toMatchObject({
        extension: "md",
        type: "file",
      });
      expect(repositoryRoot(join(repo, "nested", "deeper"))).toBe(repo);

      const seen: string[] = [];
      await current.run({ ...a, bindings: NO_BINDINGS, cwd: repo }, () =>
        manager.inWorktree(
          workspaces.current.git,
          { base: "main" },
          (worktree) => {
            seen.push(current.getStore()?.cwd ?? "");
            return Promise.resolve(worktree.root);
          }
        )
      );
      expect(seen).toHaveLength(1);
      expect(seen[0]).not.toBe(repo);
      expect(current.getStore()).toBeUndefined();

      const other = await workspaces.load({ path: repo });
      expect(other.root).toBe(realpathSync(repo));
      expect(other.git).toBeDefined();
    } finally {
      await catalogue.closeAll();
      await rm(repo, { force: true, recursive: true });
    }
  });

  it("cuts every worktree under the marbles-owned home when the caller names none", async () => {
    const repo = await seedRepository();
    const catalogue = createWorkspaces().extend(git());
    const worktreeHome = join(tmp, "state", "worktrees");
    try {
      const manager = new WorkspacesManager({
        catalogue,
        ensureDir: ensureWorktreeDir,
        gitAt: nodeGitAt(),
        root: repo,
        worktreeHome,
      });
      const workspaces = manager.scoped(args(repo));
      const root = await manager.inWorktree(
        workspaces.current.git,
        { base: "main" },
        (worktree) => Promise.resolve(worktree.root)
      );
      const home = realpathSync(worktreeHome);
      expect(root.startsWith(home)).toBe(true);

      const cut = await workspaces.current.git.worktree({ base: "main" });
      expect(cut.root.startsWith(home)).toBe(true);
      const nested = await manager.inWorktree(cut, { base: "main" }, (inner) =>
        Promise.resolve(inner.root)
      );
      expect(nested.startsWith(home)).toBe(true);
      const listed = await workspaces.current.git.worktrees();
      const again = await listed[0]?.worktree({ base: "main" });
      expect(again?.root.startsWith(home)).toBe(true);
      await again?.remove();
      await cut.remove();
    } finally {
      await catalogue.closeAll();
      await rm(repo, { force: true, recursive: true });
    }
  });

  it("routes hasBranch through the configured git runner", async () => {
    const repo = await seedRepository();
    const seen: string[][] = [];
    const gitOptions = {
      run: (_cwd: string, gitArgs: readonly string[]) => {
        seen.push([...gitArgs]);
        if (gitArgs[0] === "rev-parse") {
          return Promise.resolve("true\n");
        }
        if (gitArgs[0] === "show-ref" && gitArgs.includes("refs/heads/main")) {
          return Promise.resolve("");
        }
        return Promise.reject(
          Object.assign(new Error("missing"), { exitCode: 1 })
        );
      },
    };
    const catalogue = createWorkspaces().extend(git(gitOptions));
    try {
      const workspaces = new WorkspacesManager({
        catalogue,
        ensureDir: ensureWorktreeDir,
        gitAt: nodeGitAt(gitOptions),
        root: repo,
      }).scoped(args(repo));
      expect(await workspaces.current.git.hasBranch("main")).toBe(true);
      expect(await workspaces.current.git.hasBranch("design/x")).toBe(false);
      expect(seen).toEqual([
        ["show-ref", "--verify", "--quiet", "refs/heads/main"],
        ["show-ref", "--verify", "--quiet", "refs/heads/design/x"],
      ]);
    } finally {
      await catalogue.closeAll();
      await rm(repo, { force: true, recursive: true });
    }
  });

  it("refuses git outside a repository with a clear message", () => {
    const catalogue = createWorkspaces().extend(git());
    const workspaces = new WorkspacesManager({
      catalogue,
      gitAt: nodeGitAt(),
      root: tmp,
    }).scoped(args());
    expect(() => workspaces.current.git).toThrow(NOT_A_REPOSITORY);
  });
});

describe("artifacts", () => {
  it("keeps a declared artifact's identity and adds a version per write", async () => {
    const system = new Artifacts({ store: new MemoryArtifactStore() });
    const manager = new ArtifactsManager({
      artifacts: system,
      workspaceId: "ws",
    });
    const report = {
      id: "artifact#1",
      kind: "artifact",
      name: "Weekly",
      type: "text/markdown",
    } as const;
    const a = args();
    const artifacts = manager.scoped(a);

    const first = await artifacts.write(report, { "report.md": "# one\n" });
    expect(first.artifactId).toBe(artifactIdFor("ws", "Weekly"));

    const b = args();
    const second = await manager
      .scoped(b)
      .write(report, { "report.md": "# two\n" });
    expect(second.artifactId).toBe(first.artifactId);
    expect(second.id).not.toBe(first.id);
    const stored = await system.get(first.artifactId as ArtifactId);
    expect(stored?.content?.id).toBe(second.id);
    const file = await system.readFile(second.id as ContentId, "report.md");
    expect(new TextDecoder().decode(file?.blob)).toBe("# two\n");

    await a.scope.enter(a.frame);
    const replayed = await artifacts.write(report, { "report.md": "# x\n" });
    expect(replayed.id).toBe(first.id);

    const prototype = {
      entries: { "index.html": "<p>hi</p>" },
      name: "Prototype",
      type: "text/html",
    };
    const fresh = await artifacts.create(prototype);
    expect(fresh.artifactId).not.toBe(first.artifactId);

    await a.scope.enter(a.frame);
    await artifacts.write(report, { "report.md": "# x\n" });
    expect((await artifacts.create(prototype)).id).toBe(fresh.id);
  });

  it("reads the latest version", async () => {
    const real = new Artifacts({ store: new MemoryArtifactStore() });
    const memory = {
      id: "artifact#1",
      kind: "artifact",
      name: "Memory",
      type: "application/json",
    } as const;
    const live = new ArtifactsManager({ artifacts: real, workspaceId: "ws" });
    await expect(live.latest(memory)).resolves.toBeUndefined();
    await live.write(memory, { "ref.json": '{"id":"s-1"}' });
    const kept = await live.latest(memory);
    expect(JSON.parse((await kept?.text("ref.json")) ?? "{}")).toEqual({
      id: "s-1",
    });
    await expect(kept?.text("missing.json")).resolves.toBeUndefined();
  });

  it("reads versions back, records who wrote them, and changes only some files", async () => {
    const manager = new ArtifactsManager({
      artifacts: new Artifacts({ store: new MemoryArtifactStore() }),
      workspaceId: "ws",
    });
    const site = {
      id: "artifact#1",
      kind: "artifact",
      name: "Site",
      type: "text/html",
    } as const;
    const a = args();
    const artifacts = manager.scoped(a);
    const first = await artifacts.write(site, {
      "about.html": "<p>about</p>",
      "index.html": "<p>home</p>",
    });
    expect(first.metadata).toMatchObject({
      runId: a.scope.id,
      sessionId: a.scope.session.id,
    });
    expect(first.digest).toEqual(expect.any(String));

    const b = args();
    const second = await manager
      .scoped(b)
      .write(site, { "index.html": "<p>new</p>" }, { replace: false });
    const about = await artifacts.readFile(second.id, "about.html");
    expect(new TextDecoder().decode(about?.blob)).toBe("<p>about</p>");
    const root = await artifacts.readRoot(second.id);
    expect(new TextDecoder().decode(root?.blob)).toBe("<p>new</p>");

    expect((await artifacts.get(site))?.content?.id).toBe(second.id);
    const versions = (await artifacts.listContents(site)).map((row) => row.id);
    expect([...versions].sort()).toEqual([first.id, second.id].sort());
    expect((await artifacts.getContent(first.id))?.id).toBe(first.id);

    const existing = first.tree["about.html"];
    if (existing?.type !== "file") {
      throw new Error("expected stored file entry");
    }
    const reused = await manager.write(site, {
      "copy.html": {
        bytes: existing.bytes,
        digest: existing.digest,
        file: undefined,
      } as never,
    });
    expect(
      new TextDecoder().decode(
        (await manager.readFile(reused.id, "copy.html"))?.blob
      ),
      "managed reference with explicit file: undefined is accepted"
    ).toBe("<p>about</p>");
    await expect(
      manager.write(site, {
        "leak.txt": { file: "/etc/passwd" } as never,
      }),
      "external file reference is rejected from step code"
    ).rejects.toThrow("external file references are not accepted");
  });
});

describe("sandboxes", () => {
  it("mounts only explicit workspaces and never host credential directories", async () => {
    const root = join(tmp, "project");
    await mkdir(root, { recursive: true });
    const site = {
      id: "workspace#1",
      kind: "workspace",
      path: "../site",
    } as const;
    await mkdir(join(tmp, "site"), { recursive: true });

    const dirs = { cwd: root, root };
    const plain = constraintsFor({ image: "img:1" }, dirs);
    expect(plain).toEqual({
      image: "img:1",
      mounts: [
        {
          access: "read-write",
          executable: false,
          id: "workspace",
          source: { kind: "host-directory", path: root },
          target: "/workspace",
        },
      ],
      workdir: "/workspace",
    });
    const sized = constraintsFor(
      { image: "img:1", mount: site, resources: { cpus: 2 } },
      dirs
    );
    expect(sized.mounts?.[0]?.source).toEqual({
      kind: "host-directory",
      path: join(tmp, "site"),
    });
    expect(sized.resources).toEqual({ cpus: 2 });
    const executable = constraintsFor(
      {
        executable: true,
        image: "img:1",
        network: {
          destinations: [{ host: "api.anthropic.com", ports: [443] }],
          mode: "allowlist",
        },
      },
      dirs
    );
    expect(executable.mounts?.[0]?.executable).toBe(true);
    expect(executable.network).toEqual({
      destinations: [{ host: "api.anthropic.com", ports: [443] }],
      mode: "allowlist",
    });
    const inWorktree = { cwd: join(tmp, "wt"), root };
    expect(
      constraintsFor({ image: "img:1" }, inWorktree).mounts?.[0]?.source
    ).toEqual({ kind: "host-directory", path: join(tmp, "wt") });
    expect(
      constraintsFor({ image: "img:1", mount: site }, inWorktree).mounts?.[0]
        ?.source
    ).toEqual({ kind: "host-directory", path: join(tmp, "site") });
    expect(allowedMountRoots([root, join(tmp, "site")])).toEqual([
      root,
      join(tmp, "site"),
    ]);
  });

  it("passes the container's own constraints through, with /workspace as a default", () => {
    const dirs = { cwd: tmp, root: tmp };
    expect(
      constraintsFor(
        {
          expose: [{ port: 3000 }],
          image: "img:1",
          labels: { team: "design" },
          resources: { pids: 64 },
          target: "/src",
        },
        dirs
      )
    ).toMatchObject({
      expose: [{ port: 3000 }],
      labels: { team: "design" },
      mounts: [
        { source: { kind: "host-directory", path: tmp }, target: "/src" },
      ],
      resources: { pids: 64 },
      workdir: "/src",
    });
    expect(
      constraintsFor({ image: "img:1", workdir: "/workspace/app" }, dirs)
    ).toMatchObject({
      mounts: [{ target: "/workspace" }],
      workdir: "/workspace/app",
    });
  });

  it("starts containers, runs commands, closes with the run, and reopens on replay", async () => {
    const root = join(tmp, "project");
    await mkdir(root, { recursive: true });
    const commands: string[][] = [];
    const seen: { cwd?: string; env?: unknown; signal?: unknown }[] = [];
    const runtime = createFakeDriver({
      exec: (command, options) => {
        commands.push([...command]);
        seen.push(options as (typeof seen)[number]);
        return { exitCode: 0, stderr: "", stdout: `ran ${command.join(" ")}` };
      },
    });
    const containers = createContainers({
      driver: runtime,
      instanceLabel: "test",
      store: new MemoryContainerStore(),
    });
    const manager = new SandboxesManager({
      containers: () => Promise.resolve(containers),
      root,
    });
    const a = args(root);
    const sandboxes = manager.scoped(a);

    const env = await sandboxes.start({ image: "docker.io/oven/bun:1-slim" });
    const result = await env.exec(["bun", "test"]);
    expect(result).toEqual({ exitCode: 0, stderr: "", stdout: "ran bun test" });
    expect(commands).toEqual([["bun", "test"]]);
    expect(a.written).toContain("$ bun test\nran bun test");
    await env.commands.exec(["ls"], { cwd: "/tmp", environment: { A: "1" } });
    expect(seen.at(-1)).toMatchObject({ cwd: "/tmp", env: { A: "1" } });
    expect(seen.at(-1)?.signal).toBeInstanceOf(AbortSignal);
    expect(typeof env.files.readFile).toBe("function");
    expect("row" in env).toBe(false);

    await a.scope.enter(a.frame);
    const again = await sandboxes.start({ image: "docker.io/oven/bun:1-slim" });
    expect(again.id).toBe(env.id);
    expect((await containers.list()).map((row) => row.id)).toEqual([env.id]);

    await a.scope.settle();
    await containers.shutdown();
  });

  it("a sandbox started inside a worktree callback mounts the worktree", async () => {
    const root = join(tmp, "project");
    const worktreeHome = join(tmp, "state", "worktrees");
    const worktree = join(worktreeHome, "worktree-abc");
    await mkdir(root, { recursive: true });
    await mkdir(worktree, { recursive: true });
    const containers = createContainers({
      driver: createFakeDriver(),
      instanceLabel: "test",
      store: new MemoryContainerStore(),
    });
    const manager = new SandboxesManager({
      containers: () => Promise.resolve(containers),
      root,
    });
    const a = args(root);
    const sandboxes = manager.scoped(a);
    const env = await current.run(
      { ...a, bindings: NO_BINDINGS, cwd: worktree },
      () => sandboxes.start({ image: "img:1" })
    );
    const [row] = await containers.list();
    const spec = JSON.parse(row?.spec ?? "{}") as {
      mounts?: readonly {
        id: string;
        source: { kind: string; path: string };
      }[];
    };
    expect(
      spec.mounts?.find((mount) => mount.id === "workspace")?.source
    ).toEqual({ kind: "host-directory", path: worktree });
    await env.close();
    await a.scope.settle();
    await containers.shutdown();
  });

  it("adopts a host-owned container without taking over its lifetime", async () => {
    const runtime = createFakeDriver();
    const containers = createContainers({
      driver: runtime,
      instanceLabel: "test",
      store: new MemoryContainerStore(),
    });
    const owned = await containers.start({
      mounts: [],
      workdir: "/workspace",
    });
    const manager = new SandboxesManager({
      containers: () => Promise.reject(new Error("not this engine's")),
      root: tmp,
    });
    const handle = manager.adopt(owned);
    expect(manager.containerOf(handle)).toBe(owned);
    expect(handle.id).toBe(owned.id);
    await handle.close();
    expect(runtime.handles[0]?.stopped).toBe(false);
    await owned.close();
  });

  it("a files sandbox mounts nothing and seeds its files under /workspace", async () => {
    const root = join(tmp, "project");
    await mkdir(root, { recursive: true });
    const scratch = constraintsFor(
      { files: { "a.txt": "x" }, image: "img:2" },
      { cwd: root, root }
    );
    expect(scratch).toEqual({
      image: "img:2",
      mounts: [],
      workdir: "/workspace",
    });
    expect(
      constraintsFor({ files: { "a.txt": "x" } }, { cwd: root, root }).image
    ).toBe(undefined);
    expect(sandboxFiles({ "/etc/motd": "hi", "a.txt": "x" })).toEqual({
      "/etc/motd": "hi",
      "/workspace/a.txt": "x",
    });

    const runtime = createFakeDriver();
    const containers = createContainers({
      driver: runtime,
      instanceLabel: "test",
      store: new MemoryContainerStore(),
    });
    const a = args(root);
    const sandboxes = new SandboxesManager({
      containers: () => Promise.resolve(containers),
      root,
    }).scoped(a);
    const env = await sandboxes.start({
      files: { "b.txt": "beta", "notes/a.txt": "alpha" },
      id: "sandbox#1",
      image: "img:2",
      kind: "sandbox",
    });
    const [instance] = runtime.handles;
    const written = new Map(
      [...(instance?.files ?? [])].map(([path, bytes]) => [
        path,
        new TextDecoder().decode(bytes),
      ])
    );
    expect(written.get("/workspace/notes/a.txt")).toBe("alpha");
    expect(written.get("/workspace/b.txt")).toBe("beta");
    expect(instance?.spec.mounts ?? []).toEqual([]);

    await env.close();
    await containers.delete(env.id);
    await a.scope.enter(a.frame);
    const fresh = await sandboxes.start({
      files: { "b.txt": "beta" },
      id: "sandbox#1",
      image: "img:2",
      kind: "sandbox",
    });
    expect(fresh.id).not.toBe(env.id);
    await a.scope.settle();
    await containers.shutdown();
  });

  it("a step replayed in a later process starts its own container, files and all, though the row it recorded is kept", async () => {
    const root = join(tmp, "project");
    await mkdir(root, { recursive: true });
    const machine = await testMachine();
    try {
      const registry = () => {
        const runtime = createFakeDriver();
        return {
          containers: createContainers({
            driver: runtime,
            instanceLabel: "test",
            store: workspaceStores(machine.database.database, "ws").containers,
          }),
          runtime,
        };
      };
      const sandbox = {
        files: { "a.txt": "alpha" },
        id: "sandbox#1",
        image: "img:2",
        kind: "sandbox",
      } as const;
      const a = args(root);
      const first = registry();
      const env = await new SandboxesManager({
        containers: () => Promise.resolve(first.containers),
        root,
      })
        .scoped(a)
        .start(sandbox);
      await env.close();
      await first.containers.shutdown();

      const later = registry();
      expect((await later.containers.list()).map((row) => row.id)).toEqual([
        env.id,
      ]);
      await a.scope.enter(a.frame);
      const replayed = await new SandboxesManager({
        containers: () => Promise.resolve(later.containers),
        root,
      })
        .scoped(a)
        .start(sandbox);
      expect(replayed.id).not.toBe(env.id);
      const [instance] = later.runtime.handles;
      expect(
        new TextDecoder().decode(instance?.files.get("/workspace/a.txt"))
      ).toBe("alpha");
      await a.scope.settle();
      await later.containers.shutdown();
    } finally {
      machine.close();
    }
  });
});

describe("a sandbox whose cleanup fails", () => {
  const removalFailure = new Error("sandbox removal failed");

  function failing(copyFailure?: Error) {
    const runtime = createFakeDriver();
    const create = runtime.create.bind(runtime);
    runtime.create = async (spec) => {
      const instance = await create(spec);
      vi.spyOn(instance, "remove").mockRejectedValueOnce(removalFailure);
      if (copyFailure) {
        vi.spyOn(instance, "writeFile").mockRejectedValue(copyFailure);
      }
      return instance;
    };
    const containers = createContainers({
      driver: runtime,
      instanceLabel: "test",
      store: new MemoryContainerStore(),
    });
    const manager = new SandboxesManager({
      containers: () => Promise.resolve(containers),
      root: tmp,
    });
    return { containers, manager, runtime };
  }

  it("keeps both the seeding error and the cleanup error", async () => {
    const copyFailure = new Error("copy failed");
    const { containers, manager } = failing(copyFailure);

    const failure: unknown = await manager
      .start({ files: { "a.txt": "x" }, image: "img:1" })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AggregateError);
    const { cause, errors, message } = failure as AggregateError;
    expect(cause).toBe(copyFailure);
    expect(errors).toEqual([copyFailure, removalFailure]);
    expect(message).toContain("copy failed");
    expect(message).toContain("sandbox removal failed");
    await containers.shutdown();
  });

  it("reports the cleanup error of a sandbox that started, and retries it", async () => {
    const { containers, manager, runtime } = failing();
    const sandbox = await manager.start({
      files: { "a.txt": "x" },
      image: "img:1",
    });

    await expect(sandbox.close()).rejects.toBe(removalFailure);
    await sandbox.close();

    expect(runtime.handles[0]?.removed).toBe(true);
    await containers.shutdown();
  });
});
