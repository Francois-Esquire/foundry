import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { tasks as taskRows } from "@foundry/tasks/store/tables";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { readDatabase } from "~/database/open";
import { marblesDeliveries, marblesObservers } from "~/database/tables";
import { stateDatabase } from "~/layout";
import type { DeliveryRecord } from "~/lib/events/store";
import { daemonAlive } from "~/process/client";
import { cliArgs } from "./helpers/cli";
import { type TestHome, testHome } from "./helpers/home";
import { RecordedStdioTransport } from "./helpers/mcp-stdio";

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

const records = z.object({
  deliveries: z.array(z.unknown()),
  tasks: z.array(z.object({ tags: z.array(z.string()), title: z.string() })),
});

async function stored(state: string): Promise<{
  readonly deliveries: readonly DeliveryRecord[];
  readonly tasks: readonly {
    readonly tags: readonly string[];
    readonly title: string;
  }[];
}> {
  const read = await readDatabase(stateDatabase(state), async (database) => {
    const deliveries = await database
      .select({ record: marblesDeliveries.record })
      .from(marblesDeliveries)
      .where(eq(marblesDeliveries.source, "tasks"));
    const tasks = await database
      .select({ tags: taskRows.tags, title: taskRows.title })
      .from(taskRows)
      .orderBy(taskRows.position);
    return {
      deliveries: deliveries.map((row) => row.record as DeliveryRecord),
      tasks,
    };
  });
  const parsed = records.parse(read);
  return {
    deliveries: parsed.deliveries as DeliveryRecord[],
    tasks: parsed.tasks,
  };
}

async function observers(state: string) {
  const read = await readDatabase(stateDatabase(state), (database) =>
    database
      .select({
        name: marblesObservers.name,
        source: marblesObservers.source,
      })
      .from(marblesObservers)
      .orderBy(marblesObservers.name)
  );
  return read ?? [];
}

function text(value: unknown): string {
  const [block] = CallToolResultSchema.parse(value).content;
  if (block?.type !== "text") {
    throw new Error("the result carried no text");
  }
  return block.text;
}

it("serves the workspace's tasks: historical CLI task before observer cutoff, tags, MCP/CLI visibility, and restart persistence", async () => {
  const root = await mkdtemp(join(tmpdir(), "mt-"));
  const home = testHome({ providers: false });
  const { state } = home.layout;
  const source = join(root, "marbles.ts");
  const seen = join(root, "seen.jsonl");

  // Seed a historical task before installing the observers
  await writeFile(
    source,
    `import { step, tasks } from "@foundry.sh/marbles";
export const titles = step("titles").do(async () => (await tasks.list()).items.map((task) => task.title));`
  );

  const cli = (...argv: readonly string[]) =>
    spawnSync("bun", cliArgs("tasks", ...argv, "--source", source), {
      cwd: root,
      encoding: "utf8",
      env: home.env,
      timeout: 30_000,
    });

  const startedBeforeObservers = spawnSync(
    "bun",
    cliArgs("start", "--source", source),
    { cwd: root, encoding: "utf8", env: home.env, timeout: 60_000 }
  );
  expect(startedBeforeObservers.status, startedBeforeObservers.stderr).toBe(0);

  const fromCli = cli("create", "From CLI", "--tag", "cli", "--json");
  expect(fromCli.status, fromCli.stderr).toBe(0);
  const keptBefore = await stored(state);
  expect(keptBefore.tasks).toEqual([{ tags: ["cli"], title: "From CLI" }]);
  expect(keptBefore.deliveries).toEqual([]);

  // Now install observers and restart daemon so observer cutoff starts after the historical task
  await stopDaemon(home);
  await writeFile(
    source,
    `import { appendFileSync } from "node:fs";
import { observe, step, tasks } from "@foundry.sh/marbles";
export const seenObserver = observe(tasks, (event) => {
  appendFileSync(${JSON.stringify(seen)}, JSON.stringify(event) + "\\n");
}, { name: "seen" });
export const failingObserver = observe(tasks, () => {
  throw new Error("not yet");
}, { name: "failing" });
export const titles = step("titles").do(async () => (await tasks.list()).items.map((task) => task.title));`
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
  const client = new Client({ name: "tasks-stdio", version: "1.0.0" });
  try {
    const attached = spawnSync("bun", cliArgs("start", "--source", source), {
      cwd: root,
      encoding: "utf8",
      env: home.env,
      timeout: 60_000,
    });
    expect(attached.status, attached.stderr).toBe(0);
    await client.connect(transport);
    const created = await client.callTool({
      arguments: {
        tasks: [{ tags: ["review", "api"], title: "From MCP" }],
      },
      name: "create_tasks",
    });
    expect(created.isError, JSON.stringify(created)).not.toBe(true);
    expect(created.structuredContent).toMatchObject({
      tasks: [{ tags: ["review", "api"], title: "From MCP" }],
    });

    const run = z.object({ id: z.string() }).parse(
      JSON.parse(
        text(
          await client.callTool({
            arguments: { name: "titles" },
            name: "enqueue_workflow",
          })
        )
      )
    );
    await vi.waitFor(async () => {
      const status = text(
        await client.callTool({
          arguments: { id: run.id, resource: "run" },
          name: "get",
        })
      );
      expect(status).toContain('"status":"completed"');
      expect(status).toContain('["From CLI","From MCP"]');
    });

    await vi.waitFor(
      async () => {
        expect(existsSync(seen)).toBe(true);
        const { deliveries } = await stored(state);
        expect(await observers(state)).toEqual([
          { name: "failing", source: "tasks" },
          { name: "seen", source: "tasks" },
        ]);
        expect(deliveries).toHaveLength(1);
        const [delivery] = deliveries;
        expect(delivery?.failedAt).not.toBeNull();
      },
      { timeout: 10_000 }
    );
    const payloads = (await readFile(seen, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(payloads).toMatchObject([
      {
        data: {
          tasks: [{ after: { tags: ["review", "api"] }, before: null }],
        },
        scope: expect.any(String),
        timestamp: expect.any(String),
        type: "tasks.changed",
      },
    ]);

    const before = await stored(state);
    const listed = await client.callTool({
      arguments: {
        filter: { tags: { all: ["review"], any: ["api", "x"] } },
        resource: "tasks",
      },
      name: "list",
    });
    expect(listed.isError, JSON.stringify(listed)).not.toBe(true);
    expect(listed.structuredContent).toMatchObject({
      items: [{ tags: ["review", "api"], title: "From MCP" }],
      total: 1,
    });
    const ready = await client.callTool({
      arguments: {
        filter: { ready: true, tags: { all: ["missing"] } },
        resource: "tasks",
      },
      name: "list",
    });
    expect(ready.structuredContent).toEqual({ items: [], total: 0 });
    expect(before.tasks).toHaveLength(2);
    expect(await stored(state)).toEqual(before);

    const routed = cli("list", "--tag", "review", "--json");
    expect(routed.status, routed.stderr).toBe(0);
    expect(JSON.parse(routed.stdout)).toMatchObject({
      items: [{ tags: ["review", "api"], title: "From MCP" }],
      total: 1,
    });
    const missing = cli("get", "nope");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("not_found");
    expect(missing.stdout).toBe("");
    expect(await stored(state)).toEqual(before);
  } catch (error) {
    throw new Error(`MCP tasks session failed:\n${diagnostics}`, {
      cause: error,
    });
  } finally {
    await client.close();
  }
  try {
    await stopDaemon(home);
    const restarted = spawnSync("bun", cliArgs("start", "--source", source), {
      cwd: root,
      encoding: "utf8",
      env: home.env,
      timeout: 60_000,
    });
    expect(restarted.status, restarted.stderr).toBe(0);
    const after = cli("list", "--tag", "review", "--json");
    expect(after.status, after.stderr).toBe(0);
    expect(JSON.parse(after.stdout)).toMatchObject({
      items: [{ tags: ["review", "api"], title: "From MCP" }],
      total: 1,
    });
    const { deliveries } = await stored(state);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.failedAt).not.toBeNull();
    expect(await observers(state)).toEqual([
      { name: "failing", source: "tasks" },
      { name: "seen", source: "tasks" },
    ]);
  } finally {
    if (daemonAlive(home.layout)) {
      await stopDaemon(home);
    }
    await rm(root, { force: true, recursive: true });
  }
}, 120_000);
