import {
  type ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
import {
  fstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { realpath } from "node:fs/promises";
import {
  connect as connectSocket,
  createServer,
  type Server,
  type Socket,
} from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Layout, layout } from "~/layout";
import { reconnectProcess } from "~/process/access";
import { Channel, socketTransport } from "~/process/channel";
import {
  connect,
  daemonAlive,
  explainDisconnect,
  NoProcessError,
  ProcessMismatchError,
  stopProcess,
} from "~/process/client";
import { type HelloResult, PROTOCOL } from "~/process/protocol";
import { recordSpawned, SPAWN_RECORD_ENV } from "~/process/spawned";
import { version } from "../package.json";
import { cliArgs } from "./helpers/cli";
import { testHome } from "./helpers/home";
import { outputLines } from "./helpers/output-lines";
import { temporaryDirectory } from "./helpers/temporary";

const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) {
    await step();
  }
  vi.unstubAllEnvs();
});

function descriptorsOn(path: string): number[] {
  const { dev, ino } = statSync(path);
  return readdirSync("/dev/fd")
    .map(Number)
    .filter((fd) => {
      try {
        const seen = fstatSync(fd);
        return seen.dev === dev && seen.ino === ino;
      } catch {
        return false;
      }
    });
}

function machine(): Layout {
  const home = testHome({ providers: false });
  vi.stubEnv("FOUNDRY_ROOT", home.path);
  vi.stubEnv(SPAWN_RECORD_ENV, home.env[SPAWN_RECORD_ENV]);
  mkdirSync(home.layout.state, { recursive: true });
  return home.layout;
}

async function fakeDaemon(
  at: Layout,
  answer?: (method: string, socket: Socket, server: Server) => unknown
): Promise<string[]> {
  const asked: string[] = [];
  const server: Server = createServer((socket) => {
    const channel = new Channel(socketTransport(socket), {
      request(method) {
        asked.push(method);
        return answer === undefined
          ? new Promise(() => undefined)
          : Promise.resolve(answer(method, socket, server));
      },
    });
    cleanup.push(() => channel.close());
  });
  await new Promise<void>((resolve) => server.listen(at.socket, resolve));
  cleanup.push(
    () => new Promise<void>((resolve) => server.close(() => resolve()))
  );
  return asked;
}

function oldHello(at: Layout): HelloResult {
  return {
    artifacts: at.artifacts,
    pid: process.pid,
    protocol: PROTOCOL,
    startedAt: new Date().toISOString(),
    state: at.state,
    version: "0.0.0-old",
  };
}

describe("connecting to the Marbles process", () => {
  it("gives up on a daemon that accepts and never answers", async () => {
    const at = machine();
    const asked = await fakeDaemon(at);
    const began = Date.now();
    await expect(
      connect({ layout: at, start: false, timeoutMs: 500 })
    ).rejects.toThrow(NoProcessError);
    expect(Date.now() - began).toBeLessThan(3000);
    expect(asked).toEqual(["hello"]);
  });

  it("accepts a same-protocol daemon of another version when start is false, and refuses an incompatible protocol", async () => {
    expect(PROTOCOL).toBe(4);
    const compatAt = machine();
    const compatAsked = await fakeDaemon(compatAt, () => oldHello(compatAt));
    const compatClient = await connect({ layout: compatAt, start: false });
    try {
      expect(compatClient.hello.version).toBe("0.0.0-old");
      expect(compatClient.hello.protocol).toBe(PROTOCOL);
    } finally {
      compatClient.close();
    }
    const compatCliRead = await connect({
      layout: compatAt,
      replace: false,
      start: true,
    });
    try {
      expect(compatCliRead.hello.version).toBe("0.0.0-old");
      expect(compatCliRead.hello.protocol).toBe(PROTOCOL);
    } finally {
      compatCliRead.close();
    }
    expect(compatAsked).toEqual(["hello", "hello"]);

    const at = machine();
    const asked = await fakeDaemon(at, (method, socket) => {
      if (method === "shutdown") {
        setImmediate(() => socket.destroy());
        return;
      }
      return { ...oldHello(at), protocol: PROTOCOL - 1 };
    });
    const refused = connect({ layout: at, start: false });
    await expect(refused).rejects.toThrow(ProcessMismatchError);
    await expect(refused).rejects.toMatchObject({ code: "daemon_outdated" });
    await expect(refused).rejects.toThrow("runs version 0.0.0-old");
    await expect(refused).rejects.toThrow("upgrade it with `marbles start`");
    await expect(refused).rejects.toThrow("marbles stop");
    expect(asked).toEqual(["hello"]);

    const controller = new AbortController();
    await expect(
      reconnectProcess(at.home, at.home, controller.signal)
    ).rejects.toMatchObject({
      code: "daemon_outdated",
      name: "ProcessMismatchError",
    });

    const agreed: string[][] = [];
    const stopped = await stopProcess({
      layout: at,
      onStopping: () => agreed.push([...asked]),
    });
    expect(stopped?.version).toBe("0.0.0-old");
    expect(agreed).toEqual([["hello", "hello", "hello", "shutdown"]]);
  });

  it("replaces an outdated daemon cleanly when start is true", async () => {
    const at = machine();
    const asked = await fakeDaemon(at, (method, socket, server) => {
      if (method === "shutdown") {
        setImmediate(() => {
          server.close();
          socket.destroy();
          rmSync(at.socket, { force: true });
        });
        return;
      }
      return oldHello(at);
    });
    cleanup.push(async () => {
      await stopProcess({ layout: at }).catch(() => undefined);
    });
    const client = await connect({
      layout: at,
      start: true,
      timeoutMs: 20_000,
    });
    try {
      expect(asked).toEqual(["hello", "shutdown"]);
      expect(client.hello.version).toBe(version);
      expect(client.hello.protocol).toBe(PROTOCOL);
    } finally {
      client.close();
    }
    await stopProcess({ layout: at });
  }, 60_000);

  it("checks the wire protocol even at the same package version", async () => {
    const at = machine();
    const asked = await fakeDaemon(at, (method, socket, server) => {
      if (method === "shutdown") {
        setImmediate(() => {
          server.close();
          socket.destroy();
          rmSync(at.socket, { force: true });
        });
        return;
      }
      return {
        ...oldHello(at),
        protocol: PROTOCOL - 1,
        version,
      };
    });
    await expect(
      connect({ layout: at, start: false, timeoutMs: 500 })
    ).rejects.toMatchObject({
      code: "daemon_outdated",
    });
    expect(asked).toEqual(["hello"]);

    cleanup.push(async () => {
      await stopProcess({ layout: at }).catch(() => undefined);
    });
    const upgraded = await connect({
      layout: at,
      start: true,
      timeoutMs: 20_000,
    });
    try {
      expect(asked).toEqual(["hello", "hello", "shutdown"]);
      expect(upgraded.hello.protocol).toBe(PROTOCOL);
      expect(upgraded.hello.version).toBe(version);
    } finally {
      upgraded.close();
    }
    await stopProcess({ layout: at });
  }, 60_000);

  it("keeps a newer same-protocol daemon and refuses a newer protocol daemon without shutting it down", async () => {
    const newerVersionAt = machine();
    const newerVersionAsked = await fakeDaemon(newerVersionAt, () => ({
      ...oldHello(newerVersionAt),
      version: "99.0.0",
    }));
    const client = await connect({
      layout: newerVersionAt,
      start: true,
      timeoutMs: 2000,
    });
    try {
      expect(client.hello.version).toBe("99.0.0");
      expect(client.hello.protocol).toBe(PROTOCOL);
    } finally {
      client.close();
    }
    expect(newerVersionAsked).toEqual(["hello"]);

    const newerProtocolAt = machine();
    const newerProtocolAsked = await fakeDaemon(newerProtocolAt, () => ({
      ...oldHello(newerProtocolAt),
      protocol: PROTOCOL + 1,
      version,
    }));
    await expect(
      connect({ layout: newerProtocolAt, start: true, timeoutMs: 2000 })
    ).rejects.toMatchObject({
      code: "daemon_outdated",
      name: "ProcessMismatchError",
    });
    expect(newerProtocolAsked).toEqual(["hello"]);
  });

  it("refuses an older daemon without shutting it down when replace is false", async () => {
    const olderAt = machine();
    const asked = await fakeDaemon(olderAt, () => ({
      ...oldHello(olderAt),
      protocol: PROTOCOL - 1,
      version,
    }));
    await expect(
      connect({ layout: olderAt, replace: false, start: true, timeoutMs: 2000 })
    ).rejects.toMatchObject({
      code: "daemon_outdated",
      name: "ProcessMismatchError",
    });
    expect(asked).toEqual(["hello"]);
  });

  it("reads every page of hosted workspaces in client.workspaces()", async () => {
    const at = machine();
    let calls = 0;
    await fakeDaemon(at, (method) => {
      if (method === "hello") {
        return { ...oldHello(at), version };
      }
      calls += 1;
      if (calls === 1) {
        return {
          items: [
            {
              config: null,
              id: "ws-1",
              root: "/tmp/ws-1",
              state: "ready",
            },
          ],
          nextCursor: 1,
          total: 2,
        };
      }
      return {
        items: [
          {
            config: null,
            id: "ws-2",
            root: "/tmp/ws-2",
            state: "ready",
          },
        ],
        total: 2,
      };
    });
    const client = await connect({ layout: at, start: false, timeoutMs: 2000 });
    try {
      const listed = await client.workspaces();
      expect(listed.map((ws) => ws.id)).toEqual(["ws-1", "ws-2"]);
      expect(calls).toBe(2);
    } finally {
      client.close();
    }
  });

  it("accepts extra fields on command results while rejecting malformed ones", async () => {
    const at = machine();
    let mode: "extra" | "malformed" = "extra";
    await fakeDaemon(at, (method) => {
      if (method === "hello") {
        return { ...oldHello(at), version };
      }
      if (mode === "extra") {
        return {
          extraTopLevelField: "ignored-for-forward-compat",
          items: [
            {
              config: null,
              extraItemField: 42,
              id: "ws-1",
              root: "/tmp/ws-1",
              state: "ready",
            },
          ],
          total: 1,
        };
      }
      return { items: "not-an-array" };
    });
    const client = await connect({ layout: at, start: false });
    try {
      expect(await client.command("workspaces.list", {})).toEqual({
        items: [
          {
            config: null,
            id: "ws-1",
            root: "/tmp/ws-1",
            state: "ready",
          },
        ],
        total: 1,
      });
      mode = "malformed";
      await expect(client.command("workspaces.list", {})).rejects.toMatchObject(
        { code: "invalid_result", name: "DaemonCommandError" }
      );
    } finally {
      client.close();
    }
  });

  it("does not report a stop the daemon never agreed to", async () => {
    const at = machine();
    const asked = await fakeDaemon(at, (method) =>
      method === "hello" ? oldHello(at) : new Promise(() => undefined)
    );
    let agreed = false;
    await expect(
      stopProcess({
        layout: at,
        onStopping: () => {
          agreed = true;
        },
        timeoutMs: 500,
      })
    ).rejects.toThrow("asking the Marbles process to stop");
    expect(agreed).toBe(false);
    expect(asked).toEqual(["hello", "shutdown"]);
  });

  it("refuses another artifact store before it would replace an older daemon", async () => {
    const at = machine();
    const elsewhere = {
      ...layout({ home: at.home }),
      artifacts: join(at.home, "elsewhere"),
    };
    const asked = await fakeDaemon(at, () => oldHello(at));
    const refused = connect({ layout: elsewhere, timeoutMs: 2000 });
    await expect(refused).rejects.toThrow(ProcessMismatchError);
    await expect(refused).rejects.toThrow(`keeps artifacts in ${at.artifacts}`);
    await expect(refused).rejects.toThrow(elsewhere.artifacts);
    expect(asked).toEqual(["hello"]);
  });

  it("tells a daemon that stopped from one that died from one that hung up", async () => {
    const at = machine();
    const hello = { ...oldHello(at), pid: 2_147_483_647 };
    const lock = join(at.state, "locks", "process");
    mkdirSync(join(at.state, "locks"), { recursive: true });
    const record = (pid: number) =>
      writeFileSync(
        join(at.state, "process.json"),
        JSON.stringify({
          host: "daemon",
          pid,
          startedAt: new Date().toISOString(),
          version: 1,
        })
      );

    const failure = new Error("read ECONNRESET");
    expect(await explainDisconnect(at, hello, failure, false)).toEqual({
      error: failure,
      kind: "failed",
    });
    expect(await explainDisconnect(at, hello, undefined, true)).toEqual({
      kind: "closed",
    });
    expect(await explainDisconnect(at, hello, undefined, false)).toEqual({
      kind: "stopped",
    });
    writeFileSync(lock, String(hello.pid));
    record(hello.pid);
    expect(await explainDisconnect(at, hello, undefined, false)).toEqual({
      kind: "died",
      log: join(at.state, "daemon.log"),
      pid: hello.pid,
    });
    const alive = { ...hello, pid: process.pid };
    writeFileSync(lock, String(process.pid));
    record(process.pid);
    expect(await explainDisconnect(at, alive, undefined, false)).toEqual({
      kind: "hung-up",
      pid: process.pid,
    });
  });

  it("starts a fresh daemon when the one holding the claim exits meanwhile", async () => {
    const at = machine();
    const leaving: ChildProcess = spawn("sleep", ["1.5"], { stdio: "ignore" });
    recordSpawned(leaving.pid, false);
    const pid = leaving.pid ?? 0;
    mkdirSync(join(at.state, "locks"), { recursive: true });
    writeFileSync(join(at.state, "locks", "process"), String(pid));
    writeFileSync(
      join(at.state, "process.json"),
      JSON.stringify({
        host: "daemon",
        pid,
        startedAt: new Date().toISOString(),
        version: 1,
      })
    );
    cleanup.push(async () => {
      await stopProcess({ layout: at }).catch(() => undefined);
    });
    const client = await connect({ layout: at, timeoutMs: 20_000 });
    expect(client.hello.pid).not.toBe(pid);
    client.close();
    await stopProcess({ layout: at });
  }, 60_000);

  it("keeps no descriptor to the daemon log once it has spawned the daemon", async () => {
    const at = machine();
    await expect(
      connect({
        daemonEntry: join(at.home, "no-such-entry.ts"),
        layout: at,
        timeoutMs: 500,
      })
    ).rejects.toThrow();
    expect(descriptorsOn(join(at.state, "daemon.log"))).toEqual([]);
  });

  it("keeps no descriptor to the daemon log when spawning the daemon throws", async () => {
    const at = machine();
    await expect(
      connect({ daemonEntry: "bad\0entry", layout: at, timeoutMs: 500 })
    ).rejects.toThrow();
    expect(descriptorsOn(join(at.state, "daemon.log"))).toEqual([]);
  });
});

describe("output line framing", () => {
  it("collects complete daemon lines across byte boundaries, including UTF-8", () => {
    const output = new PassThrough();
    const lines = outputLines(output);
    const ready = "ready /tmp/marbles.sock";
    const waiting =
      "[workspace] detaching · waiting for engine generation 1 to finish its work";
    const bytes = Buffer.from(`${ready}\n${waiting}\n`);
    for (const byte of bytes) {
      output.write(Buffer.from([byte]));
    }
    output.end();
    expect(lines).toEqual([ready, waiting]);
  });
});

it("starts, unhosts with --workspace, and stops the Marbles process under marbles start/stop", async () => {
  const home = testHome();
  const root = await realpath(temporaryDirectory("marbles-daemon-cli-"));
  const source = join(root, "marbles.ts");
  writeFileSync(source, 'import "@foundry.sh/marbles";\n');
  const marbles = (...args: string[]) =>
    spawnSync("bun", cliArgs(...args, "--source", source), {
      cwd: root,
      encoding: "utf8",
      env: home.env,
      input: "",
      timeout: 60_000,
    });

  const started = marbles("start");
  expect(started.status, started.stderr).toBe(0);
  expect(started.stdout).toContain(`hosts ${root}`);
  expect(daemonAlive(home.layout)).toBe(true);
  expect(marbles("workspaces").stdout).toContain(root);

  const socket = connectSocket(home.layout.socket);
  const wire = new Channel(socketTransport(socket));
  try {
    await expect(
      wire.request("workspaces.attach", { extra: true, root, source })
    ).rejects.toMatchObject({
      code: "invalid_argument",
      name: "DaemonCommandError",
    });
    await expect(wire.request("toString", {})).rejects.toMatchObject({
      code: "unknown_command",
      name: "DaemonCommandError",
    });
    await expect(
      wire.request("workspaces.detach", { id: "absent" })
    ).rejects.toMatchObject({
      code: "not_found",
      name: "DaemonCommandError",
    });
    await expect(
      wire.request("workspaces.get", { id: "absent" })
    ).rejects.toMatchObject({
      code: "not_found",
      name: "DaemonCommandError",
    });
  } finally {
    wire.close();
  }

  const detached = marbles("stop", "--workspace");
  expect(detached.status, detached.stderr).toBe(0);
  expect(detached.stdout).toContain(`detached ${root}`);
  expect(daemonAlive(home.layout)).toBe(true);

  const joined = await connect({ layout: home.layout, start: false });
  try {
    expect(await joined.workspaces()).toEqual([]);
    const listed = await joined.command("workspaces.list", {});
    expect(listed).toMatchObject({
      items: [{ root, state: "stopped" }],
    });
    expect(listed.items).toHaveLength(1);
    const [workspace] = listed.items;
    expect(workspace).toBeDefined();
    if (workspace !== undefined) {
      expect(
        await joined.command("workspaces.get", { id: workspace.id })
      ).toEqual({ item: workspace });
      await expect(
        joined.command("workspaces.detach", { id: workspace.id })
      ).rejects.toMatchObject({
        code: "not_hosted",
        hint: `Run \`marbles start\` in ${root}.`,
        name: "DaemonCommandError",
      });
    }
  } finally {
    joined.close();
  }

  const stopped = marbles("stop");
  expect(stopped.status, stopped.stderr).toBe(0);
  expect(stopped.stdout).toContain("stopped Marbles process pid");
  expect(daemonAlive(home.layout)).toBe(false);
  expect(marbles("stop").stdout).toContain("no Marbles process is running");

  for (const [removed, hint] of [
    ["daemon", "marbles start or marbles stop"],
    ["attach", "marbles start"],
    ["detach", "marbles stop --workspace"],
  ] as const) {
    const refused = marbles(removed);
    expect(refused.status, removed).toBe(1);
    expect(refused.stderr).toContain(
      `unknown command "${removed}"; ${removed} is now ${hint}`
    );
  }
}, 120_000);

it("honors explicit --source inside a git worktree for start, trigger, and stop --workspace", async () => {
  const home = testHome();
  const primary = await realpath(temporaryDirectory("marbles-wt-source-"));
  const primarySource = join(primary, ".foundry", "marbles");
  mkdirSync(primarySource, { recursive: true });
  writeFileSync(
    join(primarySource, "index.ts"),
    [
      'import { step } from "@foundry.sh/marbles";',
      'export const ping = step("ping").do(() => ({ from: "primary" }));',
      "",
    ].join("\n")
  );
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_AUTHOR_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
  };
  execFileSync("git", ["init", "-b", "main"], { cwd: primary, env: gitEnv });
  execFileSync("git", ["add", "."], { cwd: primary, env: gitEnv });
  execFileSync("git", ["commit", "-m", "initial"], {
    cwd: primary,
    env: gitEnv,
  });

  const worktree = join(primary, ".worktrees", "feat-source");
  execFileSync("git", ["worktree", "add", "-b", "feat-source", worktree], {
    cwd: primary,
    env: gitEnv,
  });
  const worktreeReal = await realpath(worktree);
  writeFileSync(
    join(worktreeReal, ".foundry", "marbles", "index.ts"),
    [
      'import { step } from "@foundry.sh/marbles";',
      'export const ping = step("ping").do(() => ({ from: "worktree" }));',
      "",
    ].join("\n")
  );

  const runFromWorktree = (...args: string[]) =>
    spawnSync("bun", cliArgs(...args), {
      cwd: worktreeReal,
      encoding: "utf8",
      env: home.env,
      input: "",
      timeout: 60_000,
    });

  try {
    const implicitStart = runFromWorktree("start");
    expect(implicitStart.status, implicitStart.stderr).toBe(0);
    expect(implicitStart.stdout, "implicit start maps to primary").toContain(
      `hosts ${primary}`
    );

    const implicitTrigger = runFromWorktree("trigger", "ping", "--json");
    expect(implicitTrigger.status, implicitTrigger.stderr).toBe(0);
    expect(
      JSON.parse(implicitTrigger.stdout).value,
      "implicit trigger runs primary"
    ).toEqual({ from: "primary" });

    const explicitStart = runFromWorktree(
      "start",
      "--source",
      "./.foundry/marbles",
      "--json"
    );
    expect(explicitStart.status, explicitStart.stderr).toBe(0);
    const worktreeStarted = JSON.parse(explicitStart.stdout) as {
      readonly id: string;
      readonly root: string;
    };
    expect(worktreeStarted.root, "explicit --source hosts worktree").toBe(
      worktreeReal
    );

    const explicitTrigger = runFromWorktree(
      "trigger",
      "ping",
      "--source",
      "./.foundry/marbles",
      "--json"
    );
    expect(explicitTrigger.status, explicitTrigger.stderr).toBe(0);
    expect(
      JSON.parse(explicitTrigger.stdout).value,
      "explicit --source trigger runs worktree"
    ).toEqual({ from: "worktree" });

    const detached = runFromWorktree(
      "stop",
      "--workspace",
      "--source",
      "./.foundry/marbles"
    );
    expect(detached.status, detached.stderr).toBe(0);
    expect(
      detached.stdout,
      "stop --workspace --source detaches worktree"
    ).toContain(`detached ${worktreeReal}`);

    const taskById = runFromWorktree(
      "tasks",
      "create",
      "worktree task by id",
      "--workspace",
      worktreeStarted.id,
      "--json"
    );
    expect(taskById.status, taskById.stderr).toBe(0);

    const worktreeTasksAfterId = runFromWorktree(
      "tasks",
      "list",
      "--workspace",
      worktreeStarted.id,
      "--json"
    );
    expect(worktreeTasksAfterId.status, worktreeTasksAfterId.stderr).toBe(0);
    expect(
      (
        JSON.parse(worktreeTasksAfterId.stdout) as {
          readonly items: readonly { readonly title: string }[];
        }
      ).items.map((item) => item.title),
      "write targeting stopped worktree by id lands in worktree"
    ).toEqual(["worktree task by id"]);

    const primaryTasks = runFromWorktree("tasks", "list", "--json");
    expect(primaryTasks.status, primaryTasks.stderr).toBe(0);
    expect(
      (
        JSON.parse(primaryTasks.stdout) as {
          readonly items: readonly { readonly title: string }[];
        }
      ).items,
      "primary workspace remains clean"
    ).toEqual([]);

    const wtOnlyDir = join(worktreeReal, "wt-only-pkg");
    const wtOnlySource = join(wtOnlyDir, ".foundry", "marbles");
    mkdirSync(wtOnlySource, { recursive: true });
    writeFileSync(join(wtOnlySource, "index.ts"), "export default {};\n");
    const runFromWtOnly = (...args: string[]) =>
      spawnSync("bun", cliArgs(...args), {
        cwd: wtOnlyDir,
        encoding: "utf8",
        env: home.env,
        input: "",
        timeout: 60_000,
      });

    const wtOnlyStart = runFromWtOnly("start", "--json");
    expect(wtOnlyStart.status, wtOnlyStart.stderr).toBe(0);
    const wtOnlyInfo = JSON.parse(wtOnlyStart.stdout) as {
      readonly id: string;
      readonly root: string;
    };
    expect(wtOnlyInfo.root).toBe(wtOnlyDir);

    const wtOnlyDetached = runFromWtOnly("stop", "--workspace");
    expect(wtOnlyDetached.status, wtOnlyDetached.stderr).toBe(0);

    const implicitWtWrite = runFromWtOnly(
      "tasks",
      "create",
      "implicit worktree task",
      "--json"
    );
    expect(implicitWtWrite.status, implicitWtWrite.stderr).toBe(0);

    const wtOnlyTasks = runFromWtOnly(
      "tasks",
      "list",
      "--workspace",
      wtOnlyInfo.id,
      "--json"
    );
    expect(wtOnlyTasks.status, wtOnlyTasks.stderr).toBe(0);
    expect(
      (
        JSON.parse(wtOnlyTasks.stdout) as {
          readonly items: readonly { readonly title: string }[];
        }
      ).items.map((item) => item.title),
      "implicit write inside stopped worktree targets worktree, not primary"
    ).toEqual(["implicit worktree task"]);
  } finally {
    await stopProcess({ layout: home.layout }).catch(() => undefined);
  }
}, 120_000);
