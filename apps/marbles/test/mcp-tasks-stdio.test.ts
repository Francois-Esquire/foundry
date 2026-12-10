import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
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

async function files(state: string) {
  const names = (await readdir(state)).filter((name) =>
    name.startsWith("marbles.db")
  );
  return await Promise.all(
    names.sort().map(async (name) => {
      const path = join(state, name);
      const { mtimeMs, size } = await stat(path);
      return name.endsWith("-shm")
        ? { name, size }
        : { bytes: await readFile(path, "base64"), mtimeMs, name, size };
    })
  );
}

const NOT_FOUND = "marbles: [tasks] Task nope not found (not_found)\n";

function text(value: unknown): string {
  const [block] = CallToolResultSchema.parse(value).content;
  if (block?.type !== "text") {
    throw new Error("the result carried no text");
  }
  return block.text;
}

it("serves the workspace's tasks: a CLI change logged before any observer, tags, delivery from the observer's start, reads that change nothing, and kept after exit", async () => {
  const root = await mkdtemp(join(tmpdir(), "mt-"));
  const home = testHome({ providers: false });
  const { state } = home.layout;
  const source = join(root, "marbles.ts");
  const seen = join(root, "seen.jsonl");
  const busy = join(home.path, "reading-titles");
  const resume = join(home.path, "resume");
  await writeFile(
    source,
    `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { observe, step, tasks } from "@foundry.sh/marbles";
export const seenObserver = observe(tasks, (event) => {
  appendFileSync(${JSON.stringify(seen)}, JSON.stringify(event) + "\\n");
}, { name: "seen" });
export const failingObserver = observe(tasks, () => {
  throw new Error("not yet");
}, { name: "failing" });
export const titles = step("titles").do(async () => {
  await Bun.sleep(200);
  writeFileSync(${JSON.stringify(busy)}, "");
  const deadline = Date.now() + 15_000;
  while (!existsSync(${JSON.stringify(resume)})) {
    if (Date.now() > deadline) throw new Error("Task creation waited for the generation");
    Bun.sleepSync(20);
  }
  return (await tasks.list()).items.map((task) => task.title);
});`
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
  const cli = (...argv: readonly string[]) =>
    spawnSync("bun", cliArgs("tasks", ...argv, "--source", source), {
      cwd: root,
      encoding: "utf8",
      env: home.env,
      timeout: 15_000,
    });
  const fromCli = cli("create", "From CLI", "--tag", "cli", "--json");
  expect(fromCli.status, fromCli.stderr).toBe(0);
  expect(
    (await readdir(state)).filter(
      (name) => !(name.startsWith("marbles.db") || name === "locks")
    )
  ).toEqual([]);
  const kept = await stored(state);
  expect(kept.tasks).toEqual([{ tags: ["cli"], title: "From CLI" }]);
  expect(kept.deliveries).toEqual([]);
  try {
    const attached = spawnSync("bun", cliArgs("start", "--source", source), {
      cwd: root,
      encoding: "utf8",
      env: home.env,
      timeout: 60_000,
    });
    expect(attached.status, attached.stderr).toBe(0);
    await client.connect(transport);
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
    await vi.waitFor(() => expect(existsSync(busy)).toBe(true), {
      timeout: 15_000,
    });
    try {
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
      expect((await stored(state)).deliveries).toHaveLength(1);
    } finally {
      await writeFile(resume, "");
    }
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
    expect(cli("get", "nope")).toMatchObject({
      status: 1,
      stderr: NOT_FOUND,
      stdout: "",
    });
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
    const settled = await files(state);
    const [first] = JSON.parse(after.stdout).items;
    for (const argv of [
      ["list"],
      ["list", "--ready", "--tag", "cli"],
      ["get", first.id, "--depth", "1"],
    ]) {
      const read = cli(...argv, "--json");
      expect(read.status, `${argv.join(" ")}: ${read.stderr}`).toBe(0);
    }
    expect(await files(state)).toEqual(settled);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}, 120_000);
