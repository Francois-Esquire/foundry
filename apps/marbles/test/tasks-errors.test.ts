import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ReentrantCallError } from "@foundry/lib/turns";
import { Tasks } from "@foundry/tasks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { initializeDatabase } from "~/database/open";
import { TaskStorageError } from "~/database/tasks";
import { databasePath } from "~/paths";
import { cliArgs } from "./helpers/cli";
import { type TestHome, testHome } from "./helpers/home";
import { RecordedStdioTransport } from "./helpers/mcp-stdio";
import { withProbeMigrationFolder } from "./helpers/migrations";
import { testMachine } from "./helpers/records";

const SRC = resolve("src");
const ONE_LINE = /^marbles: [^\n]+\n$/;
const UNSTORABLE =
  /^marbles: this change cannot be stored in the Marbles database: SqliteTaskStore cannot store putTasks\[0\]\.title: [^\n]+\n$/;
const NEWER = /migrated by a newer Marbles/;
const BUSY = /the Marbles database is busy/;

const clients: Client[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.close();
  }
});

function creating(title: string) {
  return {
    tasks: [{ title }],
  };
}

function marbles(home: TestHome, ...argv: readonly string[]) {
  return spawnSync("bun", cliArgs(...argv), {
    cwd: home.path,
    encoding: "utf8",
    env: home.env,
    timeout: 30_000,
  });
}

async function newerDatabase(state: string): Promise<void> {
  const folder = withProbeMigrationFolder(join(state, ".."), {
    sql: "CREATE TABLE `probe` (`id` text PRIMARY KEY NOT NULL);\n",
  });
  (
    await initializeDatabase(databasePath(state), { migrations: folder })
  ).close();
}

async function holdWriteLock(home: TestHome): Promise<() => Promise<void>> {
  const { marblesDir: state } = home.layout;
  (await initializeDatabase(databasePath(state))).close();
  const holder = spawn(
    "bun",
    [
      "--no-env-file",
      "-e",
      `import { openDatabase } from ${JSON.stringify(join(SRC, "database/open.ts"))};
const opened = await openDatabase(${JSON.stringify(databasePath(state))});
if (opened === undefined) {
  throw new Error("missing database");
}
const held = await opened.database.$client.transaction("write");
await held.execute("INSERT INTO marbles_workspaces (first_seen, id, last_seen, root) VALUES ('t', 'holder', 't', '/')");
process.stdout.write("held\\n");
await new Promise<void>((done) => {
  process.stdin.resume();
  process.stdin.once("end", done);
  process.stdin.once("close", done);
});
// Used after the wait, so the transaction is not collected, and rolled back, before.
await held.rollback();
opened.close();
`,
    ],
    {
      cwd: resolve("."),
      env: home.env,
      stdio: ["pipe", "pipe", "pipe"],
    }
  );
  home.track(holder.pid, false);
  await new Promise<void>((ready, failed) => {
    holder.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("held")) {
        ready();
      }
    });
    holder.once("exit", (code) => failed(new Error(`holder exited ${code}`)));
  });
  return () => {
    if (holder.exitCode !== null || holder.signalCode !== null) {
      return Promise.resolve();
    }
    return new Promise<void>((done) => {
      holder.once("exit", () => done());
      holder.stdin?.end();
    });
  };
}

function toolError(value: unknown): string {
  const result = CallToolResultSchema.parse(value);
  expect(result.isError).toBe(true);
  const [block] = result.content;
  if (block?.type !== "text") {
    throw new Error("the result carried no text");
  }
  expect(block.text).not.toContain("\n    at ");
  return block.text;
}

async function mcp(home: TestHome): Promise<Client> {
  const transport = new RecordedStdioTransport({
    args: [
      "--no-env-file",
      resolve("src/cli.ts"),
      "mcp",
      "--source",
      join(home.path, "marbles.ts"),
    ],
    command: "bun",
    cwd: home.path,
    env: home.env,
    stderr: "pipe",
  });
  const client = new Client({ name: "tasks-errors", version: "1.0.0" });
  await client.connect(transport);
  clients.push(client);
  return client;
}

function change(client: Client, title: string) {
  return client.callTool({ arguments: creating(title), name: "create_tasks" });
}

function marblesRaw(home: TestHome, ...argv: readonly string[]) {
  return spawnSync(
    "bun",
    [
      "--no-env-file",
      "-e",
      `import { runCli } from ${JSON.stringify(join(SRC, "cli/index.ts"))};
await runCli(${JSON.stringify(argv)});`,
    ],
    {
      cwd: home.path,
      encoding: "utf8",
      env: home.env,
      timeout: 30_000,
    }
  );
}

describe("a task command the database refuses", { timeout: 60_000 }, () => {
  it("names the field holding text it cannot store, in one line", async () => {
    const home = testHome();
    for (const title of ["a\u0000b", "lone \ud800"]) {
      const refused = marblesRaw(home, "tasks", "create", title);
      expect(refused.status).toBe(1);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toMatch(UNSTORABLE);
    }
    const client = await mcp(home);
    for (const title of ["a\u0000b", "lone \ud800"]) {
      expect(toolError(await change(client, title))).toMatch(
        "cannot be stored in the Marbles database"
      );
    }
    expect(marbles(home, "tasks", "list", "--json").stdout).toContain(
      '"total": 0'
    );
  });

  it("names text it cannot store when the generation that hosts the workspace refuses it", async () => {
    const home = testHome();
    const source = join(home.path, "marbles.ts");
    writeFileSync(source, 'import "@foundry.sh/marbles";\n');
    const attached = marbles(home, "start", "--source", source);
    expect(attached.status, attached.stderr).toBe(0);
    const refused = marblesRaw(
      home,
      "tasks",
      "create",
      "a\u0000b",
      "--source",
      source
    );
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(ONE_LINE);
    expect(refused.stderr).toContain(
      "cannot be stored in the Marbles database"
    );
  });

  it("says a newer Marbles migrated the database, in one line", async () => {
    const home = testHome();
    await newerDatabase(home.layout.marblesDir);
    for (const argv of [
      ["tasks", "list"],
      ["tasks", "create", "Refused"],
    ]) {
      const refused = marbles(home, ...argv);
      expect(refused.status, argv.join(" ")).toBe(1);
      expect(refused.stderr).toMatch(ONE_LINE);
      expect(refused.stderr).toMatch(NEWER);
    }
    const client = await mcp(home);
    expect(
      toolError(
        await client.callTool({
          arguments: { resource: "tasks" },
          name: "list",
        })
      )
    ).toMatch(NEWER);
    expect(toolError(await change(client, "Refused"))).toMatch(NEWER);
  });

  it("says the database stayed busy, in one line", async () => {
    const home = testHome();
    const source = join(home.path, "marbles.ts");
    writeFileSync(source, 'import "@foundry.sh/marbles";\n');
    const started = marbles(home, "start", "--source", source);
    expect(started.status, started.stderr).toBe(0);
    const release = await holdWriteLock(home);
    try {
      const refused = marbles(home, "tasks", "create", "Waiting");
      expect(
        refused.status,
        `signal=${String(refused.signal)} error=${String(refused.error)} stderr=${refused.stderr}`
      ).toBe(1);
      expect(refused.stderr).toMatch(ONE_LINE);
      expect(refused.stderr).toMatch(BUSY);
      const client = await mcp(home);
      expect(toolError(await change(client, "Waiting"))).toMatch(BUSY);
    } finally {
      await release();
    }
  });
});

describe("the database's task store", () => {
  it("refuses a call to itself from inside its own transaction at once, never waiting on itself", async () => {
    const machine = await testMachine();
    try {
      const records = machine.records(machine.workspace());
      const { taskStore } = records;
      const { transaction } = taskStore;
      if (transaction === undefined) {
        throw new Error("the store offers no transaction");
      }
      const started = Date.now();
      await expect(
        transaction(() => new Tasks({ store: taskStore }).list())
      ).rejects.toThrow(ReentrantCallError);
      expect(Date.now() - started).toBeLessThan(1000);
      await records.close();
    } finally {
      machine.close();
    }
  });

  it("refuses text it cannot store as a TaskStorageError, before writing anything", async () => {
    const machine = await testMachine();
    try {
      const state = machine.workspace();
      const records = machine.records(state);
      await records.claimDelivery();
      await records.deliveries.syncObservers(
        [{ name: "watch", source: "tasks", types: null }],
        Date.now()
      );
      const tasks = new Tasks({ store: records.taskStore });
      await expect(tasks.create({ title: "a\u0000b" })).rejects.toThrow(
        TaskStorageError
      );
      expect((await tasks.list()).items).toEqual([]);
      expect(await machine.deliveries(state)).toEqual([]);
      await records.close();
    } finally {
      machine.close();
    }
  });
});
