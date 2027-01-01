import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { step } from "~/authoring/builder";
import { DatabaseAutomationStore } from "~/database/automations";
import { initializeDatabase } from "~/database/open";
import { databasePath } from "~/layout";
import { AutomationService } from "~/lib/automation";
import { workspaceStorage } from "~/storage/workspace";
import { sourceFiles, sourceRoot } from "~/workspace/source";
import { declared } from "./helpers/engine";
import { type TestHome, testHome } from "./helpers/home";

let home: TestHome;

beforeEach(() => {
  home = testHome();
});

const CLI = resolve("src/cli.ts");
function cli(root: string, ...args: string[]): string {
  return execFileSync(process.execPath, [CLI, ...args], {
    cwd: root,
    encoding: "utf8",
    env: home.env,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
}

it("discovers modules in order, skips leading underscores, declarations and symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "marbles-discovery-"));
  try {
    const source = join(root, ".foundry", "marbles");
    await mkdir(join(source, "nested"), { recursive: true });
    await mkdir(join(source, "_app"));
    await mkdir(join(source, "node_modules"));
    for (const name of [
      "z.ts",
      "a_.js",
      "nested/b.mts",
      "_helper.ts",
      "_app/server.ts",
      "node_modules/package.js",
      "types.d.ts",
      "types.d.mts",
      "README.md",
    ]) {
      await writeFile(join(source, name), "");
    }
    await symlink(source, join(source, "loop"));
    expect(sourceFiles(source)).toEqual(
      ["a_.js", "nested/b.mts", "z.ts"].map((file) => join(source, file))
    );
    expect(sourceRoot(source)).toBe(root);
    expect(sourceRoot(join(source, "z.ts"))).toBe(root);
    expect(sourceRoot(join(source, "nested", "b.mts"))).toBe(root);
    expect(sourceFiles(join(root, "missing"))).toBeUndefined();
    const empty = join(root, "empty");
    await mkdir(empty);
    expect(sourceFiles(empty)).toEqual([]);
    expect(sourceFiles(join(source, "z.ts"))).toEqual([join(source, "z.ts")]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

it("loads the default folder, imports ignored helpers, and operates on the project root", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "marbles-folder-")));
  try {
    const source = join(root, ".foundry", "marbles");
    await mkdir(join(source, "_app"), { recursive: true });
    await mkdir(join(source, "nested"));
    await writeFile(
      join(root, "marbles.config.ts"),
      'throw new Error("legacy config must not load when the folder exists");'
    );
    await writeFile(
      join(source, "_unused.ts"),
      'throw new Error("ignored file ran");'
    );
    await writeFile(
      join(source, "_app", "server.ts"),
      'throw new Error("ignored directory ran");'
    );
    await writeFile(
      join(source, "_helper.ts"),
      'export const value = "helper imported";'
    );
    await writeFile(
      join(source, "inspect.ts"),
      `import { step, workspace } from "@foundry.sh/marbles";
import { value } from "./_helper";
export const inspect = step("inspect").do(() => ({ root: workspace.current.root, value }));`
    );
    await writeFile(
      join(source, "nested", "second.ts"),
      'import { step } from "@foundry.sh/marbles"; export const second = step("second").do(() => "second");'
    );
    const listed = cli(root, "list");
    expect(
      listed.split("\n").filter((line) => line.startsWith("[step]"))
    ).toEqual(["[step] inspect", "[step] second"]);
    const result = cli(root, "trigger", "inspect");
    expect(result).toContain(root);
    expect(result).toContain("helper imported");
    expect(cli(tmpdir(), "trigger", "inspect", "--source", source)).toContain(
      root
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}, 60_000);

it("lists each observer with its source and types, and a monitor by the name it was given", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "marbles-list-")));
  try {
    const config = join(root, "marbles.config.ts");
    await writeFile(
      config,
      `import { artifact, monitor, observe, tasks } from "@foundry.sh/marbles";
export const triage = observe(tasks, () => undefined, { name: "triage" });
export const saved = observe(artifact, () => undefined, { name: "saved", types: ["artifact.created", "artifact.updated"] });
export const docs = monitor("*.md").name("docs").every("5m").do(() => undefined);`
    );
    const listed = cli(root, "list", "--source", config)
      .split("\n")
      .filter((line) => line.startsWith("["));
    expect(listed).toEqual([
      `[source] ${config}`,
      "[monitor] docs files *.md every 5m",
      "[observer] saved ← artifacts artifact.created, artifact.updated",
      "[observer] triage ← tasks",
    ]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}, 30_000);

it("lists what agents created from the same triggers, and leaves the state root alone", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "marbles-list-")));
  try {
    const config = join(root, "marbles.config.ts");
    await writeFile(
      config,
      'import { step } from "@foundry.sh/marbles"; export const target = step("target").do(() => 1);'
    );
    const { rootDir: state } = home.layout;
    const { dir } = workspaceStorage(state, root);
    const target = step("target").do(() => 1);
    const opened = await initializeDatabase(databasePath(state));
    const automations = new AutomationService({
      registry: declared({ target }),
      store: new DatabaseAutomationStore({
        database: opened.database,
        scope: workspaceStorage(state, root).id,
      }),
    });
    const owner = {
      agentId: "worker",
      sessionId: "session",
      source: { definition: "work", path: ["work"], runId: "run" },
    };
    const watching = await automations.create(
      {
        at: "1m",
        key: "notes",
        source: { glob: "*.md", kind: "files" },
        workflow: "target",
      },
      owner
    );
    const hourly = await automations.create(
      { at: "1h", key: "hourly", workflow: "target" },
      owner
    );
    opened.close();
    const listed = cli(root, "list", "--source", config)
      .split("\n")
      .filter((line) => line.startsWith("["));
    expect(listed.toSorted()).toEqual(
      [
        `[source] ${config}`,
        "[step] target",
        `[monitor] ${watching.id} files *.md every 1m`,
        `[schedule] ${hourly.id} → target every 1h`,
      ].toSorted()
    );
    expect(existsSync(join(dir, "workspace.json"))).toBe(false);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}, 30_000);

it("lists exported agents with provider and model in text and --json, excluding unexported and _ helper agents", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "marbles-agents-")));
  try {
    const source = join(root, ".foundry", "marbles");
    await mkdir(source, { recursive: true });
    await writeFile(
      join(source, "_helper.ts"),
      `import { agent } from "@foundry.sh/marbles";
export const helperAgent = agent({ name: "helper-agent", prompt: "Helper." });`
    );
    await writeFile(
      join(source, "agents.ts"),
      `import { agent, step } from "@foundry.sh/marbles";
import { helperAgent } from "./_helper";

const unexported = agent({ name: "internal-only", prompt: "Private." });

export const plain = agent({ prompt: "Plain." });
export const byProvider = agent({ prompt: "Provider.", provider: "claude" });
export const byModel = agent({ model: "sonnet", prompt: "Model." });
export const full = agent({
  model: "sonnet",
  name: "writer",
  prompt: "Full.",
  provider: "claude",
});
export const run = step("run").do(() => ({
  helper: helperAgent.id,
  internal: unexported.id,
}));`
    );

    const textLines = cli(root, "list")
      .split("\n")
      .filter((line) => line.startsWith("["));
    expect(textLines, "text output").toEqual([
      `[source] ${source}`,
      "[agent] byModel sonnet",
      "[agent] byProvider claude",
      "[agent] writer claude/sonnet",
      "[agent] plain",
      "[step] run",
    ]);

    const json = JSON.parse(cli(root, "list", "--json")) as {
      agents: unknown;
      definitions: unknown;
      monitors: unknown;
      observers: unknown;
      schedules: unknown;
    };
    expect(json, "json output").toEqual({
      agents: [
        { id: "byModel", model: "sonnet" },
        { id: "byProvider", provider: "claude" },
        { id: "writer", model: "sonnet", provider: "claude" },
        { id: "plain" },
      ],
      definitions: [{ kind: "step", name: "run" }],
      monitors: [],
      observers: [],
      schedules: [],
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}, 30_000);
