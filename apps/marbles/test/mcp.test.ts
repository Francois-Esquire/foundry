import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  CallToolResultSchema,
  ListRootsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { daemonAlive } from "~/process/client";
import { version } from "../package.json";
import { cliArgs } from "./helpers/cli";
import { type TestHome, testHome } from "./helpers/home";
import {
  RecordedStdioTransport,
  rawMcpSession,
  serverPreload,
  strayLines,
} from "./helpers/mcp-stdio";

const TOOL_NAMES = [
  "list",
  "get",
  "enqueue_workflow",
  "dispatch_agent",
  "cancel_run",
  "create_tasks",
  "update_tasks",
  "remove_task",
];

const WORKSPACES = { arguments: { resource: "workspaces" }, name: "list" };
const TASKS = { arguments: { resource: "tasks" }, name: "list" };
const runOf = (id: string) => ({
  arguments: { id, resource: "run" },
  name: "get",
});

function payload(value: unknown): unknown {
  const content = CallToolResultSchema.parse(value).content.find(
    (block) => block.type === "text"
  );
  if (content?.type !== "text") {
    throw new Error("tool returned no text");
  }
  return JSON.parse(content.text);
}

function runIdentity(value: unknown) {
  return z.object({ id: z.string() }).parse(payload(value));
}

const summarySchema = z.object({
  id: z.string(),
  root: z.string(),
  source: z.string().nullable(),
  state: z.string(),
});

function summaries(value: unknown) {
  return z.object({ items: summarySchema.array() }).parse(payload(value)).items;
}

async function stopDaemon(home: TestHome): Promise<void> {
  execFileSync("bun", cliArgs("stop"), {
    env: home.env,
    stdio: "pipe",
  });
  await vi.waitFor(() => expect(daemonAlive(home.layout)).toBe(false), {
    interval: 100,
    timeout: 30_000,
  });
}

it("dispatches workflows and agents through the MCP tools, over a workspace a host serves", async () => {
  const root = await mkdtemp(join(tmpdir(), "marbles-mcp-"));
  const source = join(root, "marbles.ts");
  const schemaLibrary = createRequire(import.meta.url).resolve("zod");
  await writeFile(
    source,
    `import { agent, observe, step, tasks, workflow } from "@foundry.sh/marbles";
import { z } from ${JSON.stringify(schemaLibrary)};
export const helper = agent({ name: "helper", prompt: "You help with tasks." });
export const triage = observe(tasks, () => undefined, { name: "triage", types: ["tasks.changed"] });
export const greet = step("greet").input(z.object({ name: z.string() })).do((input) => {
  console.error("workflow diagnostic");
  return { greeting: "Hello " + input.name };
});
export const greeting = workflow("greeting").input(z.object({ name: z.string() })).build((input) => greet({}, input));`
  );
  const transport = new RecordedStdioTransport({
    args: ["--no-env-file", resolve("test/fixtures/mcp-host.ts"), source],
    command: "bun",
    cwd: root,
    env: testHome().env,
    stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    diagnostics += chunk.toString();
  });
  const client = new Client({ name: "marbles-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    expect(client.getServerVersion()?.version).toBe(version);
    const listed = await client.listTools();
    expect(listed.tools.map(({ name }) => name)).toEqual(TOOL_NAMES);
    for (const tool of listed.tools) {
      expect(tool.inputSchema.type, tool.name).toBe("object");
      expect(tool.inputSchema.properties, tool.name).toHaveProperty(
        "workspace"
      );
    }
    const config = await client.callTool({
      arguments: { resource: "workspace" },
      name: "get",
    });
    expect(config.isError, JSON.stringify(config)).not.toBe(true);
    expect(config.content).toEqual([
      expect.objectContaining({
        text: expect.stringContaining('"id":"helper"'),
      }),
    ]);
    expect(config.content).toEqual([
      expect.objectContaining({
        text: expect.stringContaining('"inputSchema"'),
      }),
    ]);
    expect(payload(config)).toMatchObject({
      item: {
        observers: [
          { name: "triage", source: "tasks", types: ["tasks.changed"] },
        ],
      },
    });
    const definitions = await client.callTool({
      arguments: {
        fields: ["inputSchema"],
        filter: { kind: "workflow" },
        resource: "definitions",
      },
      name: "list",
    });
    expect(payload(definitions)).toMatchObject({
      items: [{ inputSchema: expect.any(Object), name: "greeting" }],
      total: 1,
    });
    const run = await client.callTool({
      arguments: { input: { name: "Ada" }, name: "greeting" },
      name: "enqueue_workflow",
    });
    const workflow = runIdentity(run);
    await vi.waitFor(async () => {
      const status = await client.callTool(runOf(workflow.id));
      expect(status.content).toEqual([
        expect.objectContaining({
          text: expect.stringContaining('"greeting":"Hello Ada"'),
        }),
      ]);
    });
    const invalid = await client.callTool({
      arguments: { input: { name: 42 }, name: "greet" },
      name: "enqueue_workflow",
    });
    expect(invalid.isError).toBe(true);
    const keyed = async () =>
      runIdentity(
        await client.callTool({
          arguments: { input: { name: "Key" }, key: "once", name: "greeting" },
          name: "enqueue_workflow",
        })
      ).id;
    const firstKeyed = await keyed();
    expect(firstKeyed).not.toBe(workflow.id);
    expect(await keyed()).toBe(firstKeyed);
    const missing = await client.callTool({
      arguments: { name: "missing" },
      name: "enqueue_workflow",
    });
    expect(missing.isError).toBe(true);
    expect(payload(missing)).toMatchObject({ error: { code: "not_found" } });
    const dispatched = await client.callTool({
      arguments: { agent: "helper", maxTurns: 3, prompt: "Hello agent" },
      name: "dispatch_agent",
    });
    expect(dispatched.isError, JSON.stringify(dispatched)).not.toBe(true);
    const job = runIdentity(dispatched);
    await vi.waitFor(async () => {
      const status = await client.callTool(runOf(job.id));
      expect(status.content).toEqual([
        expect.objectContaining({
          text: expect.stringContaining('"status":"completed"'),
        }),
      ]);
      expect(status.content).toEqual([
        expect.objectContaining({
          text: expect.stringContaining("Hello agent"),
        }),
      ]);
    });
    const { session } = z
      .object({
        session: z.looseObject({ id: z.string(), instance: z.string() }),
      })
      .parse(payload(dispatched));
    const continued = await client.callTool({
      arguments: { agent: "helper", prompt: "Hello again", session },
      name: "dispatch_agent",
    });
    expect(continued.isError, JSON.stringify(continued)).not.toBe(true);
    const followUp = runIdentity(continued);
    await vi.waitFor(async () => {
      const status = await client.callTool(runOf(followUp.id));
      expect(payload(status)).toMatchObject({
        item: {
          session: { id: session.id, instance: session.instance },
          status: "completed",
          text: expect.stringContaining("Hello again"),
        },
      });
    });
    const runs = z
      .object({
        items: z.array(
          z.object({ id: z.string(), kind: z.string(), status: z.string() })
        ),
        total: z.number(),
      })
      .parse(
        payload(
          await client.callTool({
            arguments: { filter: { status: "completed" }, resource: "runs" },
            name: "list",
          })
        )
      );
    expect(runs.items.map(({ id, kind }) => ({ id, kind }))).toEqual([
      { id: followUp.id, kind: "agent" },
      { id: job.id, kind: "agent" },
      { id: firstKeyed, kind: "workflow" },
      { id: workflow.id, kind: "workflow" },
    ]);
    const unknown = await client.callTool({
      arguments: { agent: "missing", prompt: "Hello" },
      name: "dispatch_agent",
    });
    expect(unknown.isError).toBe(true);
    const invalidLimit = await client.callTool({
      arguments: { maxTurns: 0, prompt: "Hello" },
      name: "dispatch_agent",
    });
    expect(invalidLimit.isError).toBe(true);
    const missingJob = await client.callTool(runOf("missing"));
    expect(missingJob.isError).toBe(true);
    expect(payload(missingJob)).toMatchObject({ error: { code: "not_found" } });
    const cancelled = await client.callTool({
      arguments: { id: job.id },
      name: "cancel_run",
    });
    expect(cancelled.isError).not.toBe(true);
    expect(diagnostics).toContain("workflow diagnostic");
  } catch (error) {
    throw new Error(`MCP session failed:\n${diagnostics}`, { cause: error });
  } finally {
    await client.close();
    expect(transport.pid).toBeNull();
    await rm(root, { force: true, recursive: true });
  }
}, 30_000);

it("keeps what the server process writes to stdout, natively or through a child, off the protocol stream", async () => {
  const root = await mkdtemp(join(tmpdir(), "marbles-mcp-stdout-"));
  const { env: homeEnv } = testHome();
  const env = await serverPreload(
    root,
    `const { writeSync } = await import("node:fs");
process.stdout.write("NODE_STDOUT\\n");
console.log("CONSOLE_STDOUT");
await Bun.write(Bun.stdout, "NATIVE_STDOUT\\n");
Bun.spawnSync(["echo", "CHILD_STDOUT"], { stdout: "inherit" });
// What anything the server starts later inherits.
process.on("exit", () => {
  writeSync(2, "SERVER_MARKER=" + String(process.env.MARBLES_MCP_SERVER) + "\\n");
});`,
    homeEnv
  );
  const session = await rawMcpSession(
    "bun",
    ["--no-env-file", resolve("src/cli.ts"), "mcp"],
    { cwd: root, env }
  );
  try {
    const listed = z
      .object({ result: z.object({ tools: z.array(z.unknown()) }) })
      .parse(await session.request("tools/list"));
    expect(listed.result.tools).toHaveLength(TOOL_NAMES.length);
    const called = z
      .object({ result: z.object({ isError: z.boolean() }) })
      .parse(await session.request("tools/call", WORKSPACES));
    expect(called.result.isError).toBe(true);
  } finally {
    const ended = await session.close();
    await rm(root, { force: true, recursive: true });
    expect(ended.stderr).toContain("NODE_STDOUT");
    expect(ended.stderr).toContain("CONSOLE_STDOUT");
    expect(ended.stderr).toContain("NATIVE_STDOUT");
    expect(ended.stderr).toContain("CHILD_STDOUT");
    expect(ended.stderr).toContain("SERVER_MARKER=undefined");
    expect(strayLines(ended.stdout)).toEqual([]);
  }
}, 30_000);

it("keeps stdout to protocol frames when stderr is closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "marbles-mcp-closed-"));
  const { env: homeEnv } = testHome();
  const env = await serverPreload(
    root,
    `process.stdout.write("NODE_STDOUT\\n");
await Bun.write(Bun.stdout, "NATIVE_STDOUT\\n");
Bun.spawnSync(["echo", "CHILD_STDOUT"], { stdout: "inherit" });`,
    homeEnv
  );
  const session = await rawMcpSession(
    "sh",
    [
      "-c",
      'exec "$0" "$@" 2>&-',
      "bun",
      "--no-env-file",
      resolve("src/cli.ts"),
      "mcp",
    ],
    { cwd: root, env }
  );
  try {
    const listed = z
      .object({ result: z.object({ tools: z.array(z.unknown()) }) })
      .parse(await session.request("tools/list"));
    expect(listed.result.tools).toHaveLength(TOOL_NAMES.length);
  } finally {
    const ended = await session.close();
    await rm(root, { force: true, recursive: true });
    expect(ended.code).toBe(0);
    expect(strayLines(ended.stdout)).toEqual([]);
  }
}, 30_000);

it("refuses to serve without the relay's protocol pipe", async () => {
  const root = await mkdtemp(join(tmpdir(), "marbles-mcp-unrelayed-"));
  const home = testHome({ providers: false });
  const nonPipe = openSync("/dev/null", "r");
  try {
    const result = spawnSync(
      "bun",
      ["--no-env-file", resolve("src/cli.ts"), "mcp"],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...home.env, MARBLES_MCP_SERVER: "1" },
        input: "",
        stdio: ["pipe", "pipe", "pipe", nonPipe],
        timeout: 15_000,
      }
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "marbles mcp: MARBLES_MCP_SERVER is set but descriptor 3 is not the protocol pipe"
    );
    expect(existsSync(home.layout.state)).toBe(false);
  } finally {
    closeSync(nonPipe);
    await rm(root, { force: true, recursive: true });
  }
}, 20_000);

it("starts no daemon and creates no DB when offline, returns daemon_not_running, and reconnects in the same session after marbles start", async () => {
  const root = await mkdtemp(join(tmpdir(), "mn-"));
  const home = testHome({ providers: false });
  const source = join(root, "marbles.ts");
  const schemaLibrary = createRequire(import.meta.url).resolve("zod");
  await writeFile(
    source,
    `import { step, workflow } from "@foundry.sh/marbles";
import { z } from ${JSON.stringify(schemaLibrary)};
export const greet = step("greet").input(z.object({ name: z.string() })).do((input) => ({ greeting: "Hello " + input.name }));
export const greeting = workflow("greeting").input(z.object({ name: z.string() })).build((input) => greet({}, input));`
  );
  const transport = new RecordedStdioTransport({
    args: ["--no-env-file", resolve("src/cli.ts"), "mcp", "--source", source],
    command: "bun",
    cwd: root,
    env: home.env,
    stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    diagnostics += chunk.toString();
  });
  const client = new Client({ name: "marbles-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    expect(listed.tools.map(({ name }) => name)).toEqual(TOOL_NAMES);

    for (const [name, args] of [
      ["list", { resource: "workspaces" }],
      ["list", { resource: "tasks" }],
      ["list", { resource: "definitions" }],
      ["create_tasks", { tasks: [{ title: "Offline" }] }],
      ["enqueue_workflow", { name: "greeting" }],
    ] as const) {
      const refused = await client.callTool({ arguments: args, name });
      expect(refused.isError, name).toBe(true);
      expect(payload(refused), name).toMatchObject({
        error: {
          code: "daemon_not_running",
          hint: "Run `marbles start` in the workspace root.",
        },
      });
    }
    expect(daemonAlive(home.layout)).toBe(false);
    expect(existsSync(home.layout.database)).toBe(false);
    expect(existsSync(home.layout.socket)).toBe(false);

    const started = spawnSync("bun", cliArgs("start", "--source", source), {
      cwd: root,
      encoding: "utf8",
      env: home.env,
      timeout: 60_000,
    });
    expect(started.status, started.stderr).toBe(0);
    expect(daemonAlive(home.layout)).toBe(true);

    const hosted = summaries(await client.callTool(WORKSPACES));
    expect(hosted).toHaveLength(1);
    expect(hosted[0]?.state).toBe("ready");

    const created = await client.callTool({
      arguments: { tasks: [{ title: "After Start" }] },
      name: "create_tasks",
    });
    expect(created.isError, JSON.stringify(created)).not.toBe(true);
    const taskList = await client.callTool(TASKS);
    expect(taskList.structuredContent).toMatchObject({
      items: [{ title: "After Start" }],
      total: 1,
    });
  } catch (error) {
    throw new Error(`MCP session failed:\n${diagnostics}`, { cause: error });
  } finally {
    await client.close();
    if (daemonAlive(home.layout)) {
      await stopDaemon(home);
    }
    await rm(root, { force: true, recursive: true });
  }
}, 90_000);

it("serves durable reads when a workspace is stopped/unhosted and refuses execution and task mutations with not_hosted", async () => {
  const root = await mkdtemp(join(tmpdir(), "mu-"));
  const home = testHome({ providers: false });
  const wsA = join(root, "ws-a");
  const wsB = join(root, "ws-b");
  const sourceA = join(wsA, "marbles.ts");
  const sourceB = join(wsB, "marbles.ts");
  await writeFile(join(root, ".keep"), "");
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });
  await writeFile(
    sourceA,
    `import { step } from "@foundry.sh/marbles";
export const ping = step("ping").do(() => "pong");`
  );
  await writeFile(
    sourceB,
    `import { step } from "@foundry.sh/marbles";
export const pong = step("pong").do(() => "ping");`
  );

  expect(
    spawnSync("bun", cliArgs("start", "--source", sourceA), {
      cwd: wsA,
      encoding: "utf8",
      env: home.env,
      timeout: 60_000,
    }).status
  ).toBe(0);
  expect(
    spawnSync("bun", cliArgs("start", "--source", sourceB), {
      cwd: wsB,
      encoding: "utf8",
      env: home.env,
      timeout: 60_000,
    }).status
  ).toBe(0);

  const transport = new RecordedStdioTransport({
    args: ["--no-env-file", resolve("src/cli.ts"), "mcp", "--source", sourceA],
    command: "bun",
    cwd: wsA,
    env: home.env,
    stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    diagnostics += chunk.toString();
  });
  const client = new Client({ name: "marbles-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const created = await client.callTool({
      arguments: { tasks: [{ title: "Durable Task" }] },
      name: "create_tasks",
    });
    expect(created.isError, JSON.stringify(created)).not.toBe(true);
    const taskId = z
      .object({ tasks: z.array(z.object({ id: z.string() })) })
      .parse(created.structuredContent).tasks[0]?.id;
    if (taskId === undefined) {
      throw new Error("no task id returned");
    }

    const detached = spawnSync(
      "bun",
      cliArgs("stop", "--workspace", "--source", sourceA),
      {
        cwd: wsA,
        encoding: "utf8",
        env: home.env,
        timeout: 30_000,
      }
    );
    expect(detached.status, detached.stderr).toBe(0);

    const listed = await client.callTool(TASKS);
    expect(listed.isError, JSON.stringify(listed)).not.toBe(true);
    expect(listed.structuredContent).toMatchObject({
      items: [{ id: taskId, title: "Durable Task" }],
      total: 1,
    });
    const fetched = await client.callTool({
      arguments: { id: taskId, resource: "task" },
      name: "get",
    });
    expect(fetched.isError, JSON.stringify(fetched)).not.toBe(true);
    expect(fetched.structuredContent).toMatchObject({
      item: { id: taskId, title: "Durable Task" },
    });

    for (const [name, args] of [
      ["list", { resource: "definitions" }],
      ["enqueue_workflow", { name: "ping" }],
      ["create_tasks", { tasks: [{ title: "Blocked" }] }],
    ] as const) {
      const refused = await client.callTool({ arguments: args, name });
      expect(refused.isError, name).toBe(true);
      expect(payload(refused), name).toMatchObject({
        error: {
          code: "not_hosted",
          hint: expect.stringContaining("marbles start"),
        },
      });
    }
  } catch (error) {
    throw new Error(`MCP unhosted session failed:\n${diagnostics}`, {
      cause: error,
    });
  } finally {
    await client.close();
    if (daemonAlive(home.layout)) {
      await stopDaemon(home);
    }
    await rm(root, { force: true, recursive: true });
  }
}, 120_000);

it("serves a workspace the Marbles process hosts, by default and by id", async () => {
  const root = await mkdtemp(join(tmpdir(), "mm-"));
  const home = testHome();
  const source = join(root, "marbles.ts");
  const schemaLibrary = createRequire(import.meta.url).resolve("zod");
  await writeFile(
    source,
    `import { step, workflow } from "@foundry.sh/marbles";
import { z } from ${JSON.stringify(schemaLibrary)};
export const greet = step("greet").input(z.object({ name: z.string() })).do((input) => ({ greeting: "Hello " + input.name }));
export const greeting = workflow("greeting").input(z.object({ name: z.string() })).build((input) => greet({}, input));`
  );
  const transport = new RecordedStdioTransport({
    args: ["--no-env-file", resolve("src/cli.ts"), "mcp", "--source", source],
    command: "bun",
    cwd: root,
    env: home.env,
    stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    diagnostics += chunk.toString();
  });
  const client = new Client({ name: "marbles-test", version: "1.0.0" });
  try {
    const attached = spawnSync(
      "bun",
      ["--no-env-file", resolve("src/cli.ts"), "start", "--source", source],
      { cwd: root, encoding: "utf8", env: home.env, timeout: 60_000 }
    );
    expect(attached.status, attached.stderr).toBe(0);
    expect(attached.stdout).toContain("[process] pid");
    expect(daemonAlive(home.layout)).toBe(true);
    await client.connect(transport);
    const listed = await client.listTools();
    expect(listed.tools.map(({ name }) => name)).toEqual(TOOL_NAMES);
    const hosted = summaries(await client.callTool(WORKSPACES));
    expect(hosted).toHaveLength(1);
    const [workspace] = hosted;
    if (workspace === undefined) {
      throw new Error("no workspace is hosted");
    }
    expect(workspace.source).toBe(source);
    expect(workspace.state).toBe("ready");
    const byDefault = await client.callTool({
      arguments: { resource: "definitions" },
      name: "list",
    });
    expect(byDefault.isError, JSON.stringify(byDefault)).not.toBe(true);
    expect(byDefault.content).toEqual([
      expect.objectContaining({
        text: expect.stringContaining('"name":"greeting"'),
      }),
    ]);
    const byId = await client.callTool({
      arguments: { resource: "definitions", workspace: workspace.id },
      name: "list",
    });
    expect(byId.isError, JSON.stringify(byId)).not.toBe(true);
    expect(byId.content).toEqual(byDefault.content);
    const run = await client.callTool({
      arguments: {
        input: { name: "Ada" },
        name: "greeting",
        workspace: workspace.id,
      },
      name: "enqueue_workflow",
    });
    expect(run.isError, JSON.stringify(run)).not.toBe(true);
    const { id: runId } = runIdentity(run);
    await vi.waitFor(
      async () => {
        const status = await client.callTool(runOf(runId));
        expect(status.content).toEqual([
          expect.objectContaining({
            text: expect.stringContaining('"status":"completed"'),
          }),
        ]);
        expect(status.content).toEqual([
          expect.objectContaining({
            text: expect.stringContaining('"greeting":"Hello Ada"'),
          }),
        ]);
      },
      { timeout: 15_000 }
    );
    expect(
      payload(
        await client.callTool({
          arguments: { fields: ["status"], resource: "runs" },
          name: "list",
        })
      )
    ).toEqual({ items: [{ id: runId, status: "completed" }], total: 1 });
    const unknown = await client.callTool({
      arguments: { resource: "definitions", workspace: "missing" },
      name: "list",
    });
    expect(unknown.isError).toBe(true);
  } catch (error) {
    throw new Error(`MCP session failed:\n${diagnostics}`, { cause: error });
  } finally {
    try {
      await client.close();
      expect(transport.pid).toBeNull();
    } finally {
      if (daemonAlive(home.layout)) {
        await stopDaemon(home);
      }
      await rm(root, { force: true, recursive: true });
    }
  }
}, 120_000);

it("serves zero-config global marbles mcp across roots, list_changed, git worktrees, and workspace selectors", async () => {
  const root = await mkdtemp(join(tmpdir(), "mz-"));
  const home = testHome({ providers: false });
  const alpha = join(root, "alpha");
  const beta = join(root, "beta");
  const neutral = join(root, "neutral");
  const worktree = join(root, "alpha-wt");
  const worktreeSub = join(worktree, "packages", "app");
  await mkdir(join(alpha, ".foundry", "marbles"), { recursive: true });
  await mkdir(join(beta, ".foundry", "marbles"), { recursive: true });
  await mkdir(neutral, { recursive: true });
  await writeFile(
    join(alpha, ".foundry", "marbles", "index.ts"),
    `import { step } from "@foundry.sh/marbles";
export const alphaStep = step("alpha-step").do(() => "alpha");`
  );
  await writeFile(
    join(beta, ".foundry", "marbles", "index.ts"),
    `import { step } from "@foundry.sh/marbles";
export const betaStep = step("beta-step").do(() => "beta");`
  );
  const nullConfig = process.platform === "win32" ? "NUL" : "/dev/null";
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_AUTHOR_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_CONFIG_GLOBAL: nullConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: nullConfig,
  };
  execFileSync("git", ["init", "-b", "main"], {
    cwd: alpha,
    env: gitEnv,
    stdio: "pipe",
  });
  execFileSync("git", ["add", "."], { cwd: alpha, env: gitEnv, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], {
    cwd: alpha,
    env: gitEnv,
    stdio: "pipe",
  });
  execFileSync("git", ["worktree", "add", "-b", "feat-mcp", worktree], {
    cwd: alpha,
    env: gitEnv,
    stdio: "pipe",
  });
  await mkdir(worktreeSub, { recursive: true });

  const transport = new RecordedStdioTransport({
    args: ["--no-env-file", resolve("src/cli.ts"), "mcp"],
    command: "bun",
    cwd: neutral,
    env: home.env,
    stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    diagnostics += chunk.toString();
  });
  const client = new Client(
    { name: "marbles-zero-config-test", version: "1.0.0" },
    { capabilities: { roots: { listChanged: true } } }
  );
  let currentRoots = [{ uri: pathToFileURL(worktreeSub).href }];
  client.setRequestHandler(ListRootsRequestSchema, () => ({
    roots: currentRoots,
  }));
  try {
    expect(
      spawnSync("bun", cliArgs("start"), {
        cwd: alpha,
        encoding: "utf8",
        env: home.env,
        timeout: 60_000,
      }).status
    ).toBe(0);
    expect(
      spawnSync("bun", cliArgs("start"), {
        cwd: beta,
        encoding: "utf8",
        env: home.env,
        timeout: 60_000,
      }).status
    ).toBe(0);

    await client.connect(transport);

    const alphaDefs = await client.callTool({
      arguments: { resource: "definitions" },
      name: "list",
    });
    expect(alphaDefs.isError, JSON.stringify(alphaDefs)).not.toBe(true);
    expect(payload(alphaDefs)).toMatchObject({
      items: [{ name: "alpha-step" }],
      total: 1,
    });

    currentRoots = [{ uri: pathToFileURL(beta).href }];
    await client.sendRootsListChanged();

    const betaDefs = await client.callTool({
      arguments: { resource: "definitions" },
      name: "list",
    });
    expect(betaDefs.isError, JSON.stringify(betaDefs)).not.toBe(true);
    expect(payload(betaDefs)).toMatchObject({
      items: [{ name: "beta-step" }],
      total: 1,
    });

    const alphaByPath = await client.callTool({
      arguments: { id: worktreeSub, resource: "workspace" },
      name: "get",
    });
    expect(alphaByPath.isError, JSON.stringify(alphaByPath)).not.toBe(true);
    expect(payload(alphaByPath)).toMatchObject({
      item: { definitions: [{ name: "alpha-step" }], state: "ready" },
    });

    const alphaByName = await client.callTool({
      arguments: { id: "alpha", resource: "workspace" },
      name: "get",
    });
    expect(alphaByName.isError, JSON.stringify(alphaByName)).not.toBe(true);
    expect(payload(alphaByName)).toMatchObject({
      item: { definitions: [{ name: "alpha-step" }], state: "ready" },
    });
  } catch (error) {
    throw new Error(`Zero-config MCP session failed:\n${diagnostics}`, {
      cause: error,
    });
  } finally {
    try {
      await client.close();
      expect(transport.pid).toBeNull();
    } finally {
      if (daemonAlive(home.layout)) {
        await stopDaemon(home);
      }
      await rm(root, { force: true, recursive: true });
    }
  }
}, 120_000);
