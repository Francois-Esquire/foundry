import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type lookProcesses,
  nodeStartedAt,
  processAlive,
} from "@foundry/lib/node/process-identity";
import { gc } from "bun";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readDatabase } from "~/database/open";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import type {
  DispatchOptions,
  WorkspaceState,
  WorkspaceSummary,
} from "~/model/connection";
import { databasePath, type Layout, layout } from "~/paths";
import { Channel, socketTransport } from "~/process/channel";
import {
  connect,
  type MarblesClient,
  NoProcessError,
  ProcessMismatchError,
  stopProcess,
} from "~/process/client";
import { type Daemon, startDaemon } from "~/process/daemon";
import {
  ProcessHeldError,
  readProcess,
  readProcessGenerations,
} from "~/process/instance";
import {
  DAEMON_METHODS,
  GENERATION_METHODS,
  RemoteError,
} from "~/process/protocol";
import { dialSocket } from "~/process/transport";
import { cliArgs } from "./helpers/cli";
import { testHome } from "./helpers/home";
import { readWorkspace, touchWorkspace } from "./helpers/registry";

const zodPath = createRequire(import.meta.url).resolve("zod");
const realGenerationEntry = fileURLToPath(
  new URL("../src/process/generation.ts", import.meta.url)
);

const looking = vi.hoisted(() => ({
  fake: undefined as typeof lookProcesses | undefined,
}));
vi.mock("@foundry/lib/node/process-identity", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@foundry/lib/node/process-identity")>();
  return {
    ...actual,
    lookProcesses: (pids: readonly number[]) =>
      (looking.fake ?? actual.lookProcesses)(pids),
  };
});

interface Fixture {
  readonly home: string;
  readonly machine: Layout;
  readonly root: string;
  readonly source: string;
}

function fixture(): Fixture {
  const home = testHome({ providers: false });
  const root = join(home.path, "project");
  mkdirSync(root);
  const source = join(root, "marbles.config.ts");
  return { home: home.path, machine: home.layout, root, source };
}

function greeter(name: string): string {
  return [
    'import { step } from "@foundry.sh/marbles";',
    `import { z } from ${JSON.stringify(zodPath)};`,
    `export const ${name} = step(${JSON.stringify(name)})`,
    "  .input(z.object({ name: z.string() }))",
    '  .do((input) => ({ greeting: "Hello " + input.name }));',
    "",
  ].join("\n");
}

function slowGreeter(name: string, ms: number): string {
  return `await new Promise((resolve) => setTimeout(resolve, ${String(ms)}));\n${greeter(name)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const daemons: Daemon[] = [];

async function withClient<T>(
  machine: Layout,
  work: (client: MarblesClient) => Promise<T>
): Promise<T> {
  const client = await connect({ layout: machine, start: false });
  try {
    return await work(client);
  } finally {
    client.close();
  }
}

async function waitReady(client: MarblesClient, id?: string): Promise<void> {
  await vi.waitFor(
    async () => {
      const list = await client.workspaces();
      expect(list).toEqual([
        expect.objectContaining({
          ...(id === undefined ? {} : { id }),
          state: "ready",
        }),
      ]);
    },
    { interval: 250, timeout: 30_000 }
  );
}

async function daemonFor(machine: Layout, lines: string[] = []) {
  const daemon = await startDaemon({
    layout: machine,
    print: (line) => {
      lines.push(line);
    },
  });
  daemons.push(daemon);
  return daemon;
}

async function storedTasks(machine: Layout, id: string) {
  return await readDatabase(
    databasePath(machine.marblesDir),
    async (database) => {
      const records = new DatabaseWorkspaceRecords({
        database,
        scope: id,
      });
      return {
        snapshot: {
          dependencies: await records.taskStore.listDependencies(),
          tasks: await records.taskStore.list(),
        },
      };
    }
  );
}

afterEach(async () => {
  await Promise.all(daemons.splice(0).map((daemon) => daemon.close()));
});

describe("the Marbles process", () => {
  it("hosts a workspace in an engine generation, answers for it, reloads on an edit, and detaches it", async () => {
    const { machine, root, source } = fixture();
    writeFileSync(source, greeter("greet"));
    const lines: string[] = [];
    await daemonFor(machine, lines);
    expect(readProcess(machine.marblesDir)).toMatchObject({
      alive: true,
      host: "daemon",
      pid: process.pid,
      socket: machine.socket,
    });

    const client = await connect({ layout: machine, start: false });
    expect(client.hello.pid).toBe(process.pid);
    expect(await client.workspaces()).toEqual([]);

    const summary = await client.attach(source);
    expect(summary).toMatchObject({
      config: source,
      id: machine.workspace(root).id,
      state: "ready",
    });
    expect(await readWorkspace(machine.marblesDir, summary.id)).toMatchObject({
      config: source,
      hosted: true,
    });
    expect(summary.pid).toBeGreaterThan(0);
    expect(summary.pid).not.toBe(process.pid);
    expect(processAlive(summary.pid ?? 0)).toBe(true);

    const workspace = client.workspace(summary);
    expect(
      (await workspace.describe()).definitions.map((entry) => entry.name)
    ).toEqual(["greet"]);
    expect(
      (await workspace.snapshot()).definitions.map((entry) => entry.name)
    ).toEqual(["greet"]);
    const rolled = await workspace.roll("greet", { name: "Ada" });
    expect(rolled.value).toEqual({ greeting: "Hello Ada" });
    expect(rolled.lines).toContain("[step] greet complete");

    const states: WorkspaceState[] = [];
    const unsubscribe = client.subscribe(summary.id, {
      workspace: (next) => {
        states.push(next.state);
      },
    });
    writeFileSync(source, greeter("greet2"));
    await vi.waitFor(
      async () => {
        expect(
          (await workspace.describe()).definitions.map((entry) => entry.name)
        ).toEqual(["greet2"]);
      },
      { interval: 250, timeout: 30_000 }
    );
    unsubscribe();
    expect(states).toContain("reloading");
    expect(states.at(-1)).toBe("ready");
    expect(lines).toContain(`[${summary.id}] source changed · reloading`);
    const [reloaded] = await client.workspaces();
    expect(reloaded?.pid).not.toBe(summary.pid);

    await client.detach(summary.id);
    expect(await client.workspaces()).toEqual([]);
    expect((await readWorkspace(machine.marblesDir, summary.id))?.hosted).toBe(
      false
    );
    await expect(workspace.describe()).rejects.toThrow(RemoteError);
    client.close();
  }, 60_000);

  it("releases dashboard replies while the same engine keeps serving snapshots", async () => {
    const { machine, source } = fixture();
    writeFileSync(source, greeter("greet"));
    await daemonFor(machine);
    const client = await connect({ layout: machine, start: false });
    const snapshots: WeakRef<object>[] = [];
    try {
      const summary = await client.attach(source);
      const workspace = client.workspace(summary);
      const { request } = Channel.prototype;
      const observe = vi
        .spyOn(Channel.prototype, "request")
        .mockImplementation(async function (this: Channel, method, params) {
          const reply = await request.call(this, method, params);
          if (
            method === "dashboard.snapshot" &&
            typeof reply === "object" &&
            reply !== null
          ) {
            snapshots.push(new WeakRef(reply));
          }
          return reply;
        });
      try {
        for (let i = 0; i < 8; i += 1) {
          await workspace.snapshot();
        }
      } finally {
        observe.mockRestore();
      }
      expect(snapshots.length, "observed snapshot replies").toBeGreaterThan(0);
      await vi.waitFor(() => {
        gc(true);
        expect(snapshots.every((ref) => ref.deref() === undefined)).toBe(true);
      });
      expect((await client.workspaces())[0]?.pid).toBe(summary.pid);
    } finally {
      client.close();
    }
  }, 60_000);

  it("reports a source that fails to load and hosts it again once it is fixed", async () => {
    const { machine, source } = fixture();
    writeFileSync(source, 'throw new Error("boom at load");\n');
    await daemonFor(machine);
    const client = await connect({ layout: machine, start: false });
    await expect(client.attach(source)).rejects.toThrow("boom at load");
    expect(await client.workspaces()).toEqual([]);

    writeFileSync(source, greeter("greet"));
    const summary = await client.attach(source);
    expect(summary.state).toBe("ready");
    expect((await client.reload(summary.id)).state).toBe("ready");
    client.close();
  }, 60_000);

  it("keeps the current generation running when a reload does not load, and says why", async () => {
    const { machine, root, source } = fixture();
    writeFileSync(source, greeter("greet"));
    await daemonFor(machine);
    const client = await connect({ layout: machine, start: false });
    const summary = await client.attach(source);
    rmSync(root, { force: true, recursive: true });
    await expect(client.reload(summary.id)).rejects.toThrow("did not load");
    const [kept] = await client.workspaces();
    expect(kept).toMatchObject({
      id: summary.id,
      pid: summary.pid,
      state: "ready",
    });
    expect(kept?.error).toContain("the previous load still runs");
    const rolled = await client.workspace(summary).roll("greet", {
      name: "Ada",
    });
    expect(rolled.value).toEqual({ greeting: "Hello Ada" });
    client.close();
  }, 60_000);

  it("makes an attach during a reload wait for the next generation", async () => {
    const { machine, source } = fixture();
    writeFileSync(source, greeter("greet"));
    await daemonFor(machine);
    const client = await connect({ layout: machine, start: false });
    const first = await client.attach(source);
    const reloading = client.reload(first.id);
    const attached = await client.attach(source);
    expect(attached.state).toBe("ready");
    expect(attached.pid).not.toBe(first.pid);
    expect((await reloading).pid).toBe(attached.pid);
    const workspace = client.workspace(attached);
    expect(
      (await workspace.describe()).definitions.map((entry) => entry.name)
    ).toEqual(["greet"]);
    client.close();
  }, 60_000);

  it("reloads a workspace that is still starting into a ready one", async () => {
    const { machine, source } = fixture();
    writeFileSync(source, slowGreeter("greet", 2500));
    await daemonFor(machine);
    const client = await connect({ layout: machine, start: false });
    const attaching = client.attach(source);
    let starting: WorkspaceSummary | undefined;
    await vi.waitFor(
      async () => {
        [starting] = await client.workspaces();
        expect(starting?.pid).toBeGreaterThan(0);
      },
      { interval: 50, timeout: 10_000 }
    );
    await sleep(1000);
    const reloaded = await client.reload(starting?.id ?? "");
    expect(reloaded.state).toBe("ready");
    expect(reloaded.pid).not.toBe(starting?.pid);
    expect((await attaching).state).toBe("ready");
    expect(await client.workspaces()).toEqual([
      expect.objectContaining({ pid: reloaded.pid, state: "ready" }),
    ]);
    client.close();
  }, 60_000);

  it("stops at once a generation it spawned at boot that has not registered", async () => {
    const { machine, source } = fixture();
    writeFileSync(source, greeter("greet"));
    const first = await daemonFor(machine);
    const client = await connect({ layout: machine, start: false });
    await client.attach(source);
    client.close();
    await first.close();

    const again = await daemonFor(machine);
    const began = Date.now();
    await again.close();
    expect(Date.now() - began).toBeLessThan(10_000);
  }, 60_000);

  it("keeps the lines of overlapping rolls apart", async () => {
    const { machine, source } = fixture();
    const waiting = (name: string, ms: number) =>
      `export const ${name} = step(${JSON.stringify(name)}).do(async () => {\n  await new Promise((resolve) => setTimeout(resolve, ${String(ms)}));\n  return ${JSON.stringify(name)};\n});\n`;
    writeFileSync(
      source,
      `import { step } from "@foundry.sh/marbles";\n${waiting("slow", 400)}${waiting("quick", 50)}`
    );
    await daemonFor(machine);
    const client = await connect({ layout: machine, start: false });
    const workspace = client.workspace(await client.attach(source));
    const [slow, quick] = await Promise.all([
      workspace.roll("slow"),
      workspace.roll("quick"),
    ]);
    expect(slow.value).toBe("slow");
    expect(quick.value).toBe("quick");
    expect(slow.lines).toContain("[step] slow complete");
    expect(quick.lines).toContain("[step] quick complete");
    expect(slow.lines.join("\n")).not.toContain("quick");
    expect(quick.lines.join("\n")).not.toContain("slow");
    client.close();
  }, 60_000);

  it("hosts every workspace recorded as hosted when it starts again", async () => {
    const { machine, source } = fixture();
    writeFileSync(source, greeter("greet"));
    const first = await daemonFor(machine);
    const client = await connect({ layout: machine, start: false });
    const summary = await client.attach(source);
    client.close();
    await first.close();
    expect(readProcess(machine.marblesDir)?.alive).not.toBe(true);

    await daemonFor(machine);
    await withClient(machine, (again) => waitReady(again, summary.id));
  }, 60_000);

  it("keeps a workspace's tasks across a restart of the Marbles process", async () => {
    const { machine, source } = fixture();
    writeFileSync(source, greeter("greet"));
    const first = await daemonFor(machine);
    const summary = await withClient(machine, async (client) => {
      const attached = await client.attach(source);
      await client.workspace(attached).tasks({
        kind: "create",
        tasks: [{ title: "Survives" }],
      });
      return attached;
    });
    await first.close();

    await daemonFor(machine);
    await withClient(machine, async (again) => {
      await waitReady(again, summary.id);
      const listed = await again
        .workspace(summary)
        .tasks({ kind: "list", query: {} });
      expect(listed.items.map((node) => node.title)).toEqual(["Survives"]);
    });
  }, 60_000);

  it("hosts again at boot only the recorded workspaces kept under the state root", async () => {
    const { home, machine } = fixture();
    const [kept, linked, dangling] = await Promise.all(
      ["kept", "linked", "dangling"].map(async (name) => {
        const root = join(home, name);
        mkdirSync(root);
        const config = join(root, "marbles.config.ts");
        writeFileSync(config, greeter(name));
        const workspace = machine.workspace(root);
        await touchWorkspace(machine.marblesDir, workspace, config, {
          hosted: true,
        });
        return workspace;
      })
    );
    if (!(kept && linked && dangling)) {
      throw new Error("the workspaces were not recorded");
    }
    const outside = join(home, "outside");
    mkdirSync(outside);
    mkdirSync(machine.workspacesDir, { recursive: true });
    symlinkSync(outside, linked.dir);
    symlinkSync(join(home, "missing"), dangling.dir);
    const lines: string[] = [];
    await daemonFor(machine, lines);
    await withClient(machine, async (client) => {
      await waitReady(client, kept.id);
      expect(readdirSync(outside)).toEqual([]);
      expect(existsSync(join(home, "missing"))).toBe(false);
      expect(lines.join("\n")).not.toContain(linked.id);
      expect(lines.join("\n")).not.toContain(dangling.id);
    });
  }, 60_000);

  it("stops itself once the claim at the state root is gone, leaving a successor's socket", async () => {
    const { machine } = fixture();
    const daemon = await daemonFor(machine);
    rmSync(join(machine.marblesDir, "locks", "process"));
    rmSync(machine.socket);
    const successor = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) =>
      successor.listen(machine.socket, resolve)
    );
    try {
      await expect(
        Promise.race([
          daemon.closed.then(() => "closed"),
          new Promise((resolve) =>
            setTimeout(() => resolve("still up"), 12_000)
          ),
        ])
      ).resolves.toBe("closed");
      expect(existsSync(machine.socket)).toBe(true);
      (await dialSocket(machine.socket)).destroy();
    } finally {
      await new Promise((resolve) => successor.close(resolve));
    }
  }, 20_000);

  it("refuses new work once asked to stop, and stop returns after it has exited", async () => {
    const { machine, source } = fixture();
    writeFileSync(source, greeter("greet"));
    const daemon = await daemonFor(machine);
    const client = await connect({ layout: machine, start: false });
    const summary = await client.attach(source);
    const workspace = client.workspace(summary);
    const shutdown = client.shutdown();
    const attaching = client.attach(source);
    const rolling = workspace.roll("greet", { name: "late" });
    const describing = workspace.describe();
    await expect(attaching).rejects.toThrow("the Marbles process is stopping");
    await expect(rolling).rejects.toThrow("the Marbles process is stopping");
    expect((await describing).definitions.map((entry) => entry.name)).toEqual([
      "greet",
    ]);
    await shutdown;
    client.close();
    await daemon.closed;

    const again = await daemonFor(machine);
    let stopped = false;
    again.closed
      .then(() => {
        stopped = true;
      })
      .catch(() => undefined);
    const hello = await stopProcess({ layout: machine });
    expect(hello?.pid).toBe(process.pid);
    expect(stopped).toBe(true);
    expect(readProcess(machine.marblesDir)?.alive).not.toBe(true);
    expect(await stopProcess({ layout: machine })).toBeUndefined();
  }, 60_000);

  it("allows task reads but refuses task changes after shutdown is acknowledged", async () => {
    const { home, machine, source } = fixture();
    const held = join(home, "held");
    const release = join(home, "release");
    writeFileSync(
      source,
      `import { step } from "@foundry.sh/marbles";
import { existsSync, writeFileSync } from "node:fs";
export const hold = step("hold").do(async () => {
  writeFileSync(${JSON.stringify(held)}, "held");
  while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(25);
});`
    );
    const daemon = await daemonFor(machine);
    const client = await connect({ layout: machine, start: false });
    const stopGate = Promise.withResolvers<void>();
    const { request } = Channel.prototype;
    vi.spyOn(Channel.prototype, "request").mockImplementation(function (
      this: Channel,
      method,
      ...rest
    ) {
      if (method === GENERATION_METHODS.stop) {
        return stopGate.promise.then(() => request.call(this, method, ...rest));
      }
      return request.call(this, method, ...rest);
    });
    try {
      const summary = await client.attach(source);
      const workspace = client.workspace(summary);
      const [task] = await workspace.tasks({
        kind: "create",
        tasks: [{ title: "Before shutdown" }],
      });
      if (!task) {
        throw new Error("task creation returned no task");
      }
      const before = await storedTasks(machine, summary.id);
      expect(before?.snapshot.tasks).toHaveLength(1);
      const running = workspace.roll("hold").catch((error: unknown) => error);
      await vi.waitFor(() => expect(existsSync(held)).toBe(true), {
        timeout: 15_000,
      });
      await client.shutdown();

      expect((await workspace.tasks({ kind: "list", query: {} })).total).toBe(
        1
      );
      expect((await workspace.tasks({ kind: "ready", query: {} })).total).toBe(
        1
      );
      expect(await workspace.tasks({ id: task.id, kind: "get" })).toMatchObject(
        {
          id: task.id,
        }
      );
      await workspace.tasks({ id: task.id, kind: "dependencies" });
      await expect(
        workspace.tasks({
          kind: "create",
          tasks: [{ title: "After shutdown" }],
        })
      ).rejects.toThrow("the Marbles process is stopping");
      expect(await storedTasks(machine, summary.id)).toEqual(before);
      stopGate.resolve();
      await daemon.closed;
      expect(await running).toBeInstanceOf(Error);
      expect(await storedTasks(machine, summary.id)).toEqual(before);
    } finally {
      stopGate.resolve();
      vi.restoreAllMocks();
      writeFileSync(release, "release");
      client.close();
    }
  }, 60_000);

  it("refuses a client that names another artifact store", async () => {
    const { home, machine } = fixture();
    await daemonFor(machine);
    const elsewhere = {
      ...layout({ baseDir: home }),
      artifacts: join(home, "elsewhere"),
    };
    const refused = connect({ layout: elsewhere, start: false });
    await expect(refused).rejects.toThrow(ProcessMismatchError);
    await expect(refused).rejects.toThrow(
      `keeps artifacts in ${machine.artifacts}, not ${elsewhere.artifacts}`
    );
    await expect(refused).rejects.toThrow("marbles stop");
  });

  it("refuses a second source under a hosted root, and dispatch params it cannot parse", async () => {
    const { machine, root } = fixture();
    const first = join(root, "first.ts");
    const second = join(root, "second.ts");
    writeFileSync(first, greeter("greet"));
    writeFileSync(second, greeter("other"));
    await daemonFor(machine);
    const client = await connect({ layout: machine, start: false });
    const summary = await client.attach(first);
    await expect(client.attach(second)).rejects.toThrow(
      `workspace ${summary.id} is hosted from ${first}; detach it first`
    );
    expect(await client.workspaces()).toEqual([
      expect.objectContaining({ config: first, state: "ready" }),
    ]);

    const workspace = client.workspace(summary);
    await expect(
      workspace.dispatchAgent({ prompt: 5 } as unknown as DispatchOptions)
    ).rejects.toThrow("prompt");
    client.close();
  }, 60_000);

  it("hosts a workspace attached again while it was being detached", async () => {
    const { machine, source } = fixture();
    writeFileSync(
      source,
      `import { step } from "@foundry.sh/marbles";\nexport const slow = step("slow").do(async () => {\n  await new Promise((resolve) => setTimeout(resolve, 3000));\n  return "slow";\n});\n`
    );
    await daemonFor(machine);
    const client = await connect({ layout: machine, start: false });
    const summary = await client.attach(source);
    const rolling = client.workspace(summary).roll("slow");
    await sleep(200);
    const detaching = client.detach(summary.id);
    const attaching = client.attach(source);
    await detaching;
    const replaced = await attaching;
    expect(replaced.state).toBe("ready");
    expect((await rolling).value).toBe("slow");
    expect(await client.workspaces()).toEqual([
      expect.objectContaining({ id: summary.id, state: "ready" }),
    ]);
    expect((await readWorkspace(machine.marblesDir, summary.id))?.hosted).toBe(
      true
    );
    client.close();
  }, 60_000);

  it("keeps a workspace attached again while its detach is recording it", async () => {
    const { home, machine, source } = fixture();
    writeFileSync(source, greeter("greet"));
    const entered = join(home, "unhost-entered");
    const gate = join(home, "unhost-gate");
    process.env.MARBLES_TEST_PAUSE_UNHOST_ENTERED = entered;
    process.env.MARBLES_TEST_PAUSE_UNHOST_GATE = gate;
    try {
      const daemon = await startDaemon({
        generationEntry: join(
          import.meta.dirname,
          "fixtures",
          "generation-registry-hooks.ts"
        ),
        layout: machine,
        print: () => undefined,
      });
      daemons.push(daemon);
      const client = await connect({ layout: machine, start: false });
      try {
        const summary = await client.attach(source);
        const detaching = client.detach(summary.id);
        await vi.waitFor(() => expect(existsSync(entered)).toBe(true), {
          interval: 25,
          timeout: 15_000,
        });
        const attaching = client.attach(source);
        await sleep(300);
        writeFileSync(gate, "");
        await detaching;
        const again = await attaching;
        expect(again.state).toBe("ready");
        expect(await client.workspaces()).toEqual([
          expect.objectContaining({ id: summary.id, state: "ready" }),
        ]);
        expect(
          (await readWorkspace(machine.marblesDir, summary.id))?.hosted
        ).toBe(true);
      } finally {
        writeFileSync(gate, "");
        client.close();
      }
    } finally {
      delete process.env.MARBLES_TEST_PAUSE_UNHOST_ENTERED;
      delete process.env.MARBLES_TEST_PAUSE_UNHOST_GATE;
    }
  }, 60_000);

  it("refuses to host a workspace whose state links out of the state root", async () => {
    const { home, machine, root, source } = fixture();
    writeFileSync(source, greeter("greet"));
    mkdirSync(machine.workspacesDir, { recursive: true });
    const outside = join(home, "outside");
    mkdirSync(outside);
    symlinkSync(outside, machine.workspace(root).dir);
    await daemonFor(machine);
    const client = await connect({ layout: machine, start: false });
    try {
      await expect(client.attach(source)).rejects.toThrow(
        "links out of the workspaces directory"
      );
      expect(await client.workspaces()).toEqual([]);
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      client.close();
    }
  }, 30_000);

  it("lets two overlapping detaches of one workspace both succeed", async () => {
    const { machine, source } = fixture();
    writeFileSync(source, greeter("greet"));
    await daemonFor(machine);
    const client = await connect({ layout: machine, start: false });
    try {
      const summary = await client.attach(source);
      await Promise.all([client.detach(summary.id), client.detach(summary.id)]);
      expect(await client.workspaces()).toEqual([]);
      expect(
        (await readWorkspace(machine.marblesDir, summary.id))?.hosted
      ).toBe(false);
    } finally {
      client.close();
    }
  }, 60_000);

  it("lets go of everything it took when it cannot listen", async () => {
    const { home, machine } = fixture();
    const deaf: Layout = {
      ...machine,
      socket: join(home, "no-such-dir", "marbles.sock"),
    };
    const started = Date.now();
    await expect(startDaemon({ layout: deaf })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5000);
    expect(readProcess(machine.marblesDir)?.alive).not.toBe(true);
    expect(existsSync(machine.database)).toBe(false);
    const daemon = await daemonFor(machine);
    expect(daemon.pid).toBe(process.pid);
  }, 30_000);

  it("lets go of everything when it cannot listen and printing fails as well", async () => {
    const { home, machine } = fixture();
    const deaf: Layout = {
      ...machine,
      socket: join(home, "no-such-dir", "marbles.sock"),
    };
    const failure = await startDaemon({
      layout: deaf,
      print: () => {
        throw new Error("print failed");
      },
    }).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).not.toContain("print failed");
    expect(readProcess(machine.marblesDir)?.alive).not.toBe(true);
    expect(existsSync(machine.database)).toBe(false);
    const daemon = await daemonFor(machine);
    expect(daemon.pid).toBe(process.pid);
  }, 30_000);

  it("lets go of everything when it is closed and printing fails", async () => {
    const { machine } = fixture();
    const printing: { fails: boolean } = { fails: false };
    const daemon = await startDaemon({
      layout: machine,
      print: () => {
        if (printing.fails) {
          throw new Error("print failed");
        }
      },
    });
    printing.fails = true;
    await expect(daemon.close()).rejects.toThrow("print failed");
    await daemon.closed;
    expect(readProcess(machine.marblesDir)?.alive).not.toBe(true);
    expect(existsSync(machine.socket)).toBe(false);
    const next = await daemonFor(machine);
    expect(next.pid).toBe(process.pid);
  }, 30_000);

  it("rejects a close with its first failure when a later step fails too", async () => {
    const { home, machine } = fixture();
    const sockets = join(home, "s");
    mkdirSync(sockets);
    const printing: { fails: boolean } = { fails: false };
    const daemon = await startDaemon({
      layout: { ...machine, socket: join(sockets, "m.sock") },
      print: () => {
        if (printing.fails) {
          throw new Error("print failed");
        }
      },
    });
    printing.fails = true;
    chmodSync(sockets, 0o500);
    try {
      await expect(daemon.close()).rejects.toThrow("print failed");
    } finally {
      chmodSync(sockets, 0o700);
    }
    await daemon.closed;
    expect(readProcess(machine.marblesDir)?.alive).not.toBe(true);
  }, 30_000);

  it("kills a generation and its group that would not stop even when saying so fails", async () => {
    const { machine, source } = fixture();
    writeFileSync(source, greeter("greet"));
    const printing: { fails: boolean } = { fails: false };
    const daemon = await startDaemon({
      layout: machine,
      print: () => {
        if (printing.fails) {
          throw new Error("print failed");
        }
      },
    });
    const client = await connect({ layout: machine, start: false });
    const { pid } = await client.attach(source);
    client.close();
    if (pid === undefined) {
      throw new Error("the generation has no pid");
    }
    const { request } = Channel.prototype;
    vi.spyOn(Channel.prototype, "request").mockImplementation(function (
      this: Channel,
      method,
      ...rest
    ) {
      return method === GENERATION_METHODS.stop
        ? Promise.reject(new Error("the generation would not stop"))
        : request.call(this, method, ...rest);
    });
    const kill = vi.spyOn(process, "kill");
    printing.fails = true;
    try {
      await expect(daemon.close()).rejects.toThrow("print failed");
      expect(kill).toHaveBeenCalledWith(-pid, "SIGKILL");
      await vi.waitFor(() => expect(processAlive(pid)).toBe(false), {
        timeout: 5000,
      });
      expect(readProcess(machine.marblesDir)?.alive).not.toBe(true);
    } finally {
      vi.restoreAllMocks();
      if (processAlive(pid)) {
        process.kill(pid, "SIGKILL");
      }
    }
  }, 60_000);

  it("sends no signal to a generation whose pid it cannot prove is the one it spawned", async () => {
    const { machine, source } = fixture();
    writeFileSync(source, greeter("greet"));
    const lines: string[] = [];
    const daemon = await startDaemon({
      layout: machine,
      print: (line) => {
        lines.push(line);
      },
    });
    const client = await connect({ layout: machine, start: false });
    const { pid } = await client.attach(source);
    client.close();
    if (pid === undefined) {
      throw new Error("the generation has no pid");
    }
    const real = nodeStartedAt(pid);
    if (typeof real !== "string") {
      throw new Error("the generation's start cannot be read");
    }
    const { request } = Channel.prototype;
    vi.spyOn(Channel.prototype, "request").mockImplementation(function (
      this: Channel,
      method,
      ...rest
    ) {
      return method === GENERATION_METHODS.stop
        ? Promise.reject(new Error("the generation would not stop"))
        : request.call(this, method, ...rest);
    });
    looking.fake = (pids) =>
      new Map(pids.map((each) => [each, { pgid: each, started: `${real}0` }]));
    const kill = vi.spyOn(process, "kill");
    try {
      await daemon.close();
      expect(kill).not.toHaveBeenCalledWith(-pid, expect.anything());
      expect(kill).not.toHaveBeenCalledWith(pid, expect.anything());
      expect(
        lines.some((line) => line.includes("is another process now"))
      ).toBe(true);
    } finally {
      looking.fake = undefined;
      vi.restoreAllMocks();
    }
    await vi.waitFor(() => expect(processAlive(pid)).toBe(false), {
      timeout: 30_000,
    });
  }, 90_000);

  it("refuses a second daemon on the same state root, and a client with none to start", async () => {
    const { machine } = fixture();
    await expect(connect({ layout: machine, start: false })).rejects.toThrow(
      NoProcessError
    );
    await daemonFor(machine);
    await expect(startDaemon({ layout: machine })).rejects.toThrow(
      ProcessHeldError
    );
  });

  it("keeps its state root private, creating it so and tightening one that is not", async () => {
    const { machine } = fixture();
    // biome-ignore lint/suspicious/noBitwiseOperators: the permission bits of a mode.
    const mode = (path: string) => statSync(path).mode & 0o777;
    const daemon = await daemonFor(machine);
    expect(mode(machine.marblesDir)).toBe(0o700);
    await daemon.close();
    chmodSync(machine.marblesDir, 0o755);
    await daemonFor(machine);
    expect(mode(machine.marblesDir)).toBe(0o700);
    expect(mode(machine.socket)).toBe(0o600);
  });

  it("keeps the generation token off argv and refuses a second registration for a generation that registered already", async () => {
    const { home, machine, source } = fixture();
    writeFileSync(source, greeter("greet"));
    const tokenFile = join(home, "captured-token.txt");
    const wrapperEntry = join(home, "capture-token-generation.ts");
    writeFileSync(
      wrapperEntry,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        "const chunks: Buffer[] = [];",
        "for await (const chunk of process.stdin) {",
        "  chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));",
        "}",
        'const token = Buffer.concat(chunks).toString("utf8").trim();',
        `writeFileSync(${JSON.stringify(tokenFile)}, token);`,
        `const child = spawn(process.execPath, [${JSON.stringify(realGenerationEntry)}, ...process.argv.slice(2)], { stdio: ["pipe", "inherit", "inherit"] });`,
        'child.stdin.end(token + "\\n");',
        'process.once("SIGTERM", () => child.kill("SIGTERM"));',
        'process.once("SIGINT", () => child.kill("SIGINT"));',
        'child.once("exit", (code) => process.exit(code ?? 1));',
        "",
      ].join("\n")
    );
    const daemon = await startDaemon({
      generationEntry: wrapperEntry,
      layout: machine,
    });
    daemons.push(daemon);
    const client = await connect({ layout: machine, start: false });
    const summary = await client.attach(source);
    const token = readFileSync(tokenFile, "utf8").trim();
    expect(token.length).toBeGreaterThan(0);
    const args = execFileSync("ps", [
      "-o",
      "args=",
      "-p",
      String(summary.pid),
    ]).toString();
    expect(args).not.toContain("--token");
    expect(args).not.toContain(token);
    const socket = await dialSocket(machine.socket);
    const intruder = new Channel(socketTransport(socket));
    await expect(
      intruder.request(DAEMON_METHODS.register, { token })
    ).rejects.toThrow("has registered already");
    const rolled = await client
      .workspace(summary)
      .roll("greet", { name: "Ada" });
    expect(rolled.value).toEqual({ greeting: "Hello Ada" });
    intruder.close();
    client.close();
  }, 60_000);

  it("supports stdin newline-delimited tokens without EOF and legacy --token argv fallback for in-place upgrades", async () => {
    const { home, machine } = fixture();
    const expectedToken = "legacy-upgrade-token";
    const receivedTokens: string[] = [];
    const server = createServer((socket) => {
      const channel = new Channel(socketTransport(socket), {
        request(method, params) {
          if (method === DAEMON_METHODS.register) {
            receivedTokens.push((params as { readonly token: string }).token);
            setImmediate(() => {
              channel.request(GENERATION_METHODS.stop).catch(() => undefined);
            });
            return Promise.resolve({ id: "1" });
          }
          return Promise.resolve(null);
        },
      });
    });
    const fakeSocket = join(home, "fake-steward.sock");
    await new Promise<void>((resolve) => server.listen(fakeSocket, resolve));
    try {
      // 1. Stdin token ending with newline, without closing stdin (no EOF)
      const stdinChild = spawn(
        process.execPath,
        [realGenerationEntry, "--socket", fakeSocket],
        {
          env: { ...process.env, FOUNDRY_ROOT: machine.baseDir },
          stdio: ["pipe", "pipe", "pipe"],
        }
      );
      stdinChild.stdin.write("stdin-newline-token\n");
      const stdinExit = await new Promise<number | null>((resolve) =>
        stdinChild.once("exit", (code) => resolve(code))
      );
      stdinChild.stdin.end();
      expect(stdinExit).toBe(0);

      // 2. Legacy --token argv fallback (old steward during in-place upgrade)
      const legacyChild = spawn(
        process.execPath,
        [realGenerationEntry, "--socket", fakeSocket, "--token", expectedToken],
        {
          env: { ...process.env, FOUNDRY_ROOT: machine.baseDir },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      const legacyExit = await new Promise<number | null>((resolve) =>
        legacyChild.once("exit", (code) => resolve(code))
      );
      expect(legacyExit).toBe(0);

      expect(receivedTokens).toEqual(["stdin-newline-token", expectedToken]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 60_000);

  it("records a generation's start as soon as it is spawned, before it loads", async () => {
    const { home, machine, root, source } = fixture();
    const loading = join(home, "loading");
    const loaded = join(home, "loaded");
    writeFileSync(
      source,
      `import { existsSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(loading)}, "");
while (!existsSync(${JSON.stringify(loaded)})) await new Promise((resolve) => setTimeout(resolve, 20));
${greeter("greet")}`
    );
    await touchWorkspace(machine.marblesDir, machine.workspace(root), source, {
      hosted: true,
    });
    await daemonFor(machine);
    await vi.waitFor(() => expect(existsSync(loading)).toBe(true), {
      interval: 20,
      timeout: 60_000,
    });
    const rows = readProcessGenerations(machine.marblesDir);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row?.role).toBe("candidate");
    expect(row?.started).not.toBeNull();
    expect(row?.started).toBe(nodeStartedAt(row?.pid ?? 0));
    writeFileSync(loaded, "");
    await withClient(machine, (client) => waitReady(client));
  }, 90_000);

  it("delivers coalesced changed notifications to subscribers and auto-resubscribes across hot-reload", async () => {
    const { machine, source } = fixture();
    writeFileSync(source, greeter("greet"));
    await daemonFor(machine);

    const subscribed = await connect({ layout: machine, start: false });
    const unsubscribed = await connect({ layout: machine, start: false });
    try {
      const summary = await subscribed.attach(source);
      const workspace = subscribed.workspace(summary);
      let changedCount = 0;
      let generationCount = 0;
      const states: WorkspaceState[] = [];
      subscribed.subscribe(summary.id, {
        changed: () => {
          changedCount += 1;
        },
        generation: () => {
          generationCount += 1;
        },
        workspace: (next) => {
          states.push(next.state);
        },
      });
      let otherChanged = 0;
      unsubscribed.subscribe("other-workspace", {
        changed: () => {
          otherChanged += 1;
        },
      });

      await workspace.tasks({
        kind: "create",
        tasks: [{ title: "first" }, { title: "second" }],
      });
      await vi.waitFor(() => {
        expect(changedCount).toBeGreaterThanOrEqual(1);
      });
      expect(otherChanged).toBe(0);

      writeFileSync(source, greeter("greet2"));
      await vi.waitFor(
        () => {
          expect(generationCount).toBeGreaterThanOrEqual(1);
          expect(states).toContain("reloading");
          expect(states.at(-1)).toBe("ready");
        },
        { interval: 100, timeout: 30_000 }
      );
      const beforeSecondWrite = changedCount;
      await workspace.tasks({
        kind: "create",
        tasks: [{ title: "after reload" }],
      });
      await vi.waitFor(
        () => expect(changedCount).toBeGreaterThan(beforeSecondWrite),
        { interval: 50, timeout: 5000 }
      );
      expect(otherChanged).toBe(0);
    } finally {
      subscribed.close();
      unsubscribed.close();
    }
  }, 60_000);

  it("passively reconnects the piped dashboard command after daemon restart and exits 0 on interrupt while offline", async () => {
    const { home, machine, root, source } = fixture();
    writeFileSync(source, greeter("greet"));
    const first = await daemonFor(machine);
    const child = spawn("bun", cliArgs("--source", source), {
      cwd: root,
      env: { ...process.env, FOUNDRY_ROOT: home },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    try {
      await vi.waitFor(() => expect(output).toContain("hosts "), {
        interval: 50,
        timeout: 15_000,
      });
      await first.close();
      await vi.waitFor(
        () => expect(output).toContain("waiting to reconnect..."),
        { interval: 50, timeout: 15_000 }
      );
      const second = await daemonFor(machine);
      await vi.waitFor(
        () =>
          expect(output).toContain(
            `[process] reconnected to pid ${String(second.pid)}`
          ),
        { interval: 50, timeout: 15_000 }
      );
      await second.close();
      await vi.waitFor(
        () =>
          expect(
            output.split("waiting to reconnect...").length - 1
          ).toBeGreaterThanOrEqual(2),
        { interval: 50, timeout: 15_000 }
      );
      const exited = new Promise<number | null>((resolve) =>
        child.once("exit", (code) => resolve(code))
      );
      child.kill("SIGINT");
      expect(await exited).toBe(0);
    } finally {
      child.kill("SIGKILL");
    }
  }, 60_000);
});
