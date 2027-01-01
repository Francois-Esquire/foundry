import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readProcess } from "~/process/instance";
import { workspaceStorage } from "~/storage/workspace";
import { cliArgs } from "./helpers/cli";
import { type TestHome, testHome } from "./helpers/home";

vi.mock("bun", () => ({ plugin: vi.fn() }));

const USAGE_REFUSAL = /^tasks list: unknown option --tags\n\nmarbles/;
const TASK_LINE = /^tk-[0-9a-f]{8} {2}open {2}Write docs\n$/;

describe("tasks CLI", { timeout: 30_000 }, () => {
  let root: string;
  let home: TestHome;
  let state: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "marbles-tasks-"));
    home = testHome({ providers: false });
    ({ marblesDir: state } = home.layout);
  });

  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  function marbles(...argv: readonly string[]) {
    const result = spawnSync("bun", cliArgs(...argv), {
      cwd: root,
      encoding: "utf8",
      env: home.env,
      timeout: 15_000,
    });
    return {
      status: result.status,
      stderr: result.stderr,
      stdout: result.stdout,
    };
  }

  it("prints a change as text, or as JSON with --json, and updates status and parent together", () => {
    const text = marbles("tasks", "create", "Write docs");
    expect(text).toMatchObject({ status: 0, stderr: "" });
    expect(text.stdout).toMatch(TASK_LINE);

    const created = marbles("tasks", "create", "Child", "--json");
    expect(created.status, created.stderr).toBe(0);
    const [child] = JSON.parse(created.stdout);

    const updated = marbles(
      "tasks",
      "update",
      child.id,
      "--status",
      "completed",
      "--title",
      "Child done",
      "--json"
    );
    expect(updated.status, updated.stderr).toBe(0);
    const [result] = JSON.parse(updated.stdout);
    expect(result).toMatchObject({
      id: child.id,
      status: "completed",
      title: "Child done",
    });
  });

  async function files(dir: string): Promise<string[]> {
    if (!existsSync(dir)) {
      return [];
    }
    const entries = await readdir(dir, {
      recursive: true,
      withFileTypes: true,
    });
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
      .sort();
  }

  it("keeps a change for the next process in the same workspace", async () => {
    const created = marbles("tasks", "create", "Persist me", "--json");
    expect(created.status, created.stderr).toBe(0);
    const tasks = JSON.parse(created.stdout);
    const listed = marbles("tasks", "list", "--json");
    expect(listed.status, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual({ items: tasks, total: 1 });
    const stored = await files(state);
    expect(stored).toContain("marbles.db");
    expect(stored.filter((file) => file.includes("tasks"))).toEqual([]);
  });

  it("reads without executing source or attaching the workspace", async () => {
    const source = join(root, ".foundry", "marbles");
    await mkdir(source, { recursive: true });
    await writeFile(
      join(source, "index.ts"),
      'throw new Error("source must not run");\n'
    );
    const listed = marbles("tasks", "list");
    expect(listed).toEqual({
      status: 0,
      stderr: "",
      stdout: "no tasks (0 matching)\n",
    });
    const ready = marbles("tasks", "list", "--ready", "--json");
    expect(JSON.parse(ready.stdout)).toEqual({ items: [], total: 0 });
    expect(await readdir(root)).toEqual([".foundry"]);
    expect(readProcess(state)?.alive).toBe(true);
  });

  it("reads tasks through the daemon without mutating them and reuses one daemon", () => {
    const [parent] = JSON.parse(
      marbles("tasks", "create", "Parent", "--json").stdout
    );
    const child = marbles("tasks", "create", "Child", "--parent", parent.id);
    expect(child.status, child.stderr).toBe(0);
    const pid = readProcess(state)?.pid;
    expect(pid).toBeTypeOf("number");
    const before = JSON.parse(marbles("tasks", "list", "--json").stdout);

    for (const argv of [
      ["tasks", "--json"],
      ["tasks", "list", "--json"],
      ["tasks", "list", "--ready", "--json"],
      ["tasks", "get", parent.id, "--json"],
    ]) {
      const read = marbles(...argv);
      expect(read.status, `${argv.join(" ")}: ${read.stderr}`).toBe(0);
    }
    const after = JSON.parse(marbles("tasks", "list", "--json").stdout);
    expect(after.items.map((task: { title: string }) => task.title)).toEqual([
      "Parent",
      "Child",
    ]);
    expect(after).toEqual(before);
    expect(readProcess(state)?.pid).toBe(pid);
  });

  it("sets, filters, replaces, and clears tags", () => {
    const tagged = marbles(
      "tasks",
      "create",
      "Tagged",
      "--tag",
      "review",
      "--tag",
      "api",
      "--json"
    );
    const [task] = JSON.parse(tagged.stdout);
    expect(task.tags).toEqual(["review", "api"]);
    expect(marbles("tasks", "create", "Plain").status).toBe(0);

    const titles = (...argv: string[]) =>
      JSON.parse(marbles("tasks", ...argv, "--json").stdout).items.map(
        (item: { title: string }) => item.title
      );
    expect(titles("list", "--tag", "review", "--tag", "api")).toEqual([
      "Tagged",
    ]);
    expect(titles("list", "--ready", "--tag", "missing")).toEqual([]);
    expect(marbles("tasks", "list").stdout).toContain(
      `${task.id}  open  Tagged  [review, api]`
    );

    const replaced = marbles(
      "tasks",
      "update",
      task.id,
      "--tag",
      "done",
      "--json"
    );
    expect(JSON.parse(replaced.stdout)[0].tags).toEqual(["done"]);
    const cleared = marbles(
      "tasks",
      "update",
      task.id,
      "--clear-tags",
      "--json"
    );
    expect(JSON.parse(cleared.stdout)[0].tags).toEqual([]);
  });

  it("reports a refusal or an unusable line on stderr and exits 1", () => {
    const missing = marbles("tasks", "get", "nope");
    expect(missing).toEqual({
      status: 1,
      stderr: 'marbles: Task "nope" not found (not_found)\n',
      stdout: "",
    });
    const rejected = marbles("tasks", "create", "Orphan", "--parent", "nope");
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain("(not_found)");
    expect(rejected.stdout).toBe("");

    const usage = marbles("tasks", "list", "--tags", "review");
    expect(usage.status).toBe(1);
    expect(usage.stdout).toBe("");
    expect(usage.stderr).toMatch(USAGE_REFUSAL);
    expect(usage.stderr).toContain("tasks update <id>");
  });

  it("refuses the tasks when the workspace's state links out of the workspaces directory", async () => {
    const outside = join(root, "outside");
    await mkdir(home.layout.workspacesDir, { recursive: true });
    await mkdir(outside);
    await symlink(
      outside,
      workspaceStorage(home.layout.workspacesDir, root).dir
    );
    const refused = marbles("tasks", "create", "Outside");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("links out of the workspaces directory");
    expect(await readdir(outside)).toEqual([]);
  });

  it("keeps two workspaces' tasks apart under one state root", async () => {
    const inProject = (project: string, ...argv: readonly string[]) =>
      spawnSync("bun", cliArgs(...argv), {
        cwd: project,
        encoding: "utf8",
        env: home.env,
        timeout: 15_000,
      });
    const [a, b] = [join(root, "a"), join(root, "b")];
    await mkdir(a);
    await mkdir(b);
    expect(inProject(a, "tasks", "create", "Only in A").status).toBe(0);
    expect(inProject(b, "tasks", "create", "Only in B").status).toBe(0);
    const titles = (project: string) =>
      JSON.parse(
        inProject(project, "tasks", "list", "--json").stdout
      ).items.map((task: { title: string }) => task.title);
    expect(titles(a)).toEqual(["Only in A"]);
    expect(titles(b)).toEqual(["Only in B"]);
    expect(
      JSON.parse(
        inProject(a, "tasks", "list", "--workspace", b, "--json").stdout
      ).items.map((task: { title: string }) => task.title)
    ).toEqual(["Only in B"]);
  });

  it("lets several commands change the tasks at once with no Marbles process running", async () => {
    const titles = ["One", "Two", "Three", "Four"];
    const results = await Promise.all(
      titles.map(
        (title) =>
          new Promise<{ code: number | null; stderr: string }>((done) => {
            const child = spawn("bun", cliArgs("tasks", "create", title), {
              cwd: root,
              env: home.env,
            });
            home.track(child.pid, false);
            let stderr = "";
            child.stderr?.on("data", (chunk: Buffer) => {
              stderr += chunk.toString();
            });
            child.once("exit", (code) => done({ code, stderr }));
          })
      )
    );
    for (const result of results) {
      expect(result.code, result.stderr).toBe(0);
    }
    const listed = JSON.parse(marbles("tasks", "list", "--json").stdout);
    expect(
      listed.items.map((task: { title: string }) => task.title).sort()
    ).toEqual([...titles].sort());
  });

  it("cold-starts one Marbles daemon and reuses it across commands", () => {
    const created = marbles("tasks", "create", "First");
    expect(created.status, created.stderr).toBe(0);
    expect(existsSync(join(state, "marbles.db"))).toBe(true);
    const processStatus = readProcess(state);
    expect(processStatus?.alive).toBe(true);
    const listed = marbles("tasks", "list", "--json");
    expect(listed.status, listed.stderr).toBe(0);
    expect(readProcess(state)?.pid).toBe(processStatus?.pid);
  });

  it("lets a separate process read and change the tasks while another has them open", async () => {
    const { openHostDatabase } = await import("~/database/open");
    const { DatabaseWorkspaceRecords } = await import("~/database/tasks");
    const { Tasks } = await import("@foundry/tasks");
    const source = join(root, ".foundry", "marbles");
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "index.ts"), "export {};\n");
    const { id } = workspaceStorage(home.layout.workspacesDir, root);
    const database = await openHostDatabase(state);
    const records = new DatabaseWorkspaceRecords({
      database: database.database,
      scope: id,
    });
    try {
      const tasks = new Tasks({ store: records.taskStore });
      await tasks.create({ title: "Open here" });
      const added = marbles(
        "tasks",
        "create",
        "From the CLI",
        "--source",
        source
      );
      expect(added.status, added.stderr).toBe(0);
      const listed = marbles("tasks", "list", "--json", "--source", source);
      expect(listed.status, listed.stderr).toBe(0);
      const titles = ["Open here", "From the CLI"];
      expect(
        JSON.parse(listed.stdout).items.map(
          (task: { title: string }) => task.title
        )
      ).toEqual(titles);
      expect((await tasks.list()).items.map((task) => task.title)).toEqual(
        titles
      );
    } finally {
      await records.close();
      database.close();
    }
  });
});
