import {
  type ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
import {
  existsSync,
  fstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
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
import { providerStoreAt, writeDatabase } from "~/database/open";
import { type Layout, layout } from "~/paths";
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
import { exitedPid, seedExecution } from "./helpers/executions";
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
  mkdirSync(home.layout.marblesDir, { recursive: true });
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
    state: at.marblesDir,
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
    expect(PROTOCOL).toBe(5);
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
      reconnectProcess(at.baseDir, at.baseDir, controller.signal)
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

  it("supports idle auto-upgrade for mcp: keeps stopped daemon unstarted, refuses busy/unverifiable older daemon, upgrades idle/queued/suspended and handles concurrent upgrades", async () => {
    const stoppedAt = machine();
    await expect(
      connect({
        layout: stoppedAt,
        replace: "idle",
        start: false,
        timeoutMs: 500,
      })
    ).rejects.toThrow(NoProcessError);
    expect(daemonAlive(stoppedAt), "stopped daemon stays unstarted").toBe(
      false
    );

    const busyAt = machine();
    const busyQueries: unknown[] = [];
    const busyAsked: string[] = [];
    const busyServer: Server = createServer((socket) => {
      const channel = new Channel(socketTransport(socket), {
        request(method, params) {
          busyAsked.push(method);
          if (method === "hello") {
            return Promise.resolve({
              ...oldHello(busyAt),
              protocol: PROTOCOL - 1,
            });
          }
          if (method === "runs.list") {
            busyQueries.push(params);
            return Promise.resolve({
              items: [{ runId: "run-active-1" }],
              total: 1,
            });
          }
          return Promise.resolve({});
        },
      });
      cleanup.push(() => channel.close());
    });
    await new Promise<void>((resolve) =>
      busyServer.listen(busyAt.socket, resolve)
    );
    cleanup.push(
      () => new Promise<void>((resolve) => busyServer.close(() => resolve()))
    );
    const busyRefused = connect({
      layout: busyAt,
      replace: "idle",
      start: false,
      timeoutMs: 2000,
    });
    await expect(busyRefused).rejects.toMatchObject({
      code: "daemon_outdated",
      name: "ProcessMismatchError",
    });
    await expect(busyRefused).rejects.toThrow("1 active run");
    await expect(busyRefused).rejects.toThrow("marbles stop");
    expect(busyAsked, "busy older daemon is never shut down").toEqual([
      "hello",
      "runs.list",
    ]);
    expect(busyQueries, "only running runs block idle upgrade").toEqual([
      { query: { limit: 1, status: ["running"] } },
    ]);

    const failingAt = machine();
    const failingAsked = await fakeDaemon(failingAt, (method) => {
      if (method === "hello") {
        return { ...oldHello(failingAt), protocol: PROTOCOL - 1 };
      }
      if (method === "runs.list") {
        return Promise.reject(new Error("unknown command runs.list"));
      }
      return {};
    });
    const failingRefused = connect({
      layout: failingAt,
      replace: "idle",
      start: false,
      timeoutMs: 2000,
    });
    await expect(failingRefused).rejects.toMatchObject({
      code: "daemon_outdated",
      name: "ProcessMismatchError",
    });
    await expect(failingRefused).rejects.toThrow(
      "could not be verified as idle"
    );
    expect(
      failingAsked,
      "failed runs.list fails closed without shutting down daemon"
    ).toEqual(["hello", "runs.list"]);

    const idleAt = machine();
    const idleQueries: unknown[] = [];
    const sockets = new Set<Socket>();
    let shuttingDown = false;
    const idleServer: Server = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      const channel = new Channel(socketTransport(socket), {
        request(method, params) {
          if (method === "hello") {
            return Promise.resolve({
              ...oldHello(idleAt),
              protocol: PROTOCOL - 1,
            });
          }
          if (method === "runs.list") {
            idleQueries.push(params);
            // Queued and suspended runs are excluded by status: ["running"],
            // so total is 0 and idle upgrade proceeds cleanly.
            return Promise.resolve({ items: [], total: 0 });
          }
          if (method === "shutdown") {
            if (shuttingDown) {
              // Simulate a concurrent caller whose socket closes mid-shutdown.
              setImmediate(() => socket.destroy());
              return new Promise(() => undefined);
            }
            shuttingDown = true;
            setImmediate(() => {
              idleServer.close();
              for (const peer of sockets) {
                peer.destroy();
              }
              rmSync(idleAt.socket, { force: true });
            });
            return Promise.resolve();
          }
          return Promise.resolve({});
        },
      });
      cleanup.push(() => channel.close());
    });
    await new Promise<void>((resolve) =>
      idleServer.listen(idleAt.socket, resolve)
    );
    cleanup.push(
      () => new Promise<void>((resolve) => idleServer.close(() => resolve()))
    );
    cleanup.push(async () => {
      await stopProcess({ layout: idleAt }).catch(() => undefined);
    });
    const [firstUpgraded, secondUpgraded] = await Promise.all([
      connect({
        layout: idleAt,
        replace: "idle",
        start: false,
        timeoutMs: 20_000,
      }),
      connect({
        layout: idleAt,
        replace: "idle",
        start: false,
        timeoutMs: 20_000,
      }),
    ]);
    try {
      expect(
        idleQueries.every(
          (q) =>
            JSON.stringify(q) ===
            JSON.stringify({ query: { limit: 1, status: ["running"] } })
        ),
        "idle upgrade queries only running runs"
      ).toBe(true);
      expect(firstUpgraded.hello.protocol).toBe(PROTOCOL);
      expect(firstUpgraded.hello.version).toBe(version);
      expect(secondUpgraded.hello.protocol).toBe(PROTOCOL);
      expect(secondUpgraded.hello.version).toBe(version);
      expect(secondUpgraded.hello.pid).toBe(firstUpgraded.hello.pid);
    } finally {
      firstUpgraded.close();
      secondUpgraded.close();
    }
    await stopProcess({ layout: idleAt });
  }, 60_000);

  it("sends three-way triggers option on the wire only when explicitly set", async () => {
    const at = machine();
    const payloads: unknown[] = [];
    const server: Server = createServer((socket) => {
      const channel = new Channel(socketTransport(socket), {
        request(method, params) {
          if (method === "hello") {
            return Promise.resolve({ ...oldHello(at), version });
          }
          if (method === "workspaces.attach") {
            payloads.push(params);
            return Promise.resolve({
              config: "/ws/marbles.ts",
              id: "ws-1",
              root: "/ws",
              state: "ready",
            });
          }
          return Promise.resolve({});
        },
      });
      cleanup.push(() => channel.close());
    });
    await new Promise<void>((resolve) => server.listen(at.socket, resolve));
    cleanup.push(
      () => new Promise<void>((resolve) => server.close(() => resolve()))
    );
    const client = await connect({ layout: at, start: false, timeoutMs: 2000 });
    try {
      await client.attach("/ws/marbles.ts", { root: "/ws" });
      await client.attach("/ws/marbles.ts", { root: "/ws", triggers: false });
      await client.attach("/ws/marbles.ts", { root: "/ws", triggers: true });
      expect(payloads).toEqual([
        { root: "/ws", source: "/ws/marbles.ts" },
        { root: "/ws", source: "/ws/marbles.ts", triggers: false },
        { root: "/ws", source: "/ws/marbles.ts", triggers: true },
      ]);
    } finally {
      client.close();
    }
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
      ...layout({ baseDir: at.baseDir }),
      artifacts: join(at.baseDir, "elsewhere"),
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
    const lock = join(at.marblesDir, "locks", "process");
    mkdirSync(join(at.marblesDir, "locks"), { recursive: true });
    const record = (pid: number) =>
      writeFileSync(
        join(at.marblesDir, "process.json"),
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
      log: join(at.marblesDir, "daemon.log"),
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
    mkdirSync(join(at.marblesDir, "locks"), { recursive: true });
    writeFileSync(join(at.marblesDir, "locks", "process"), String(pid));
    writeFileSync(
      join(at.marblesDir, "process.json"),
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

  it("joins the daemon that won the claim before it published itself, and stops only the daemon it asked", async () => {
    const at = machine();
    const winner: ChildProcess = spawn("sleep", ["30"], { stdio: "ignore" });
    recordSpawned(winner.pid, false);
    cleanup.push(() => {
      winner.kill();
    });
    const pid = winner.pid ?? 0;
    mkdirSync(join(at.marblesDir, "locks"), { recursive: true });
    writeFileSync(join(at.marblesDir, "locks", "process"), String(pid));

    const joining = connect({ layout: at, timeoutMs: 20_000 });
    joining.catch(() => undefined);
    await vi.waitFor(
      () => {
        expect(
          readFileSync(join(at.marblesDir, "daemon.log"), "utf8"),
          "the spawned daemon lost the claim"
        ).toContain(`already runs here: pid ${String(pid)}`);
      },
      { interval: 50, timeout: 15_000 }
    );
    await new Promise((resolve) => setTimeout(resolve, 500));

    let answering = pid;
    await fakeDaemon(at, (method, socket) => {
      if (method === "shutdown") {
        setImmediate(() => socket.destroy());
        return;
      }
      return { ...oldHello(at), pid: answering, version };
    });
    writeFileSync(
      join(at.marblesDir, "process.json"),
      JSON.stringify({
        host: "daemon",
        pid,
        startedAt: new Date().toISOString(),
        version: 1,
      })
    );
    const joined = await joining;
    expect(joined.hello.pid, "joined the winner").toBe(pid);
    joined.close();

    answering = exitedPid();
    const stopped = await stopProcess({ layout: at, timeoutMs: 5000 });
    expect(stopped?.pid, "stopped the daemon it asked").toBe(answering);
    expect(daemonAlive(at), "the claim's holder keeps running").toBe(true);
  }, 60_000);

  it("keeps no descriptor to the daemon log once it has spawned the daemon", async () => {
    const at = machine();
    await expect(
      connect({
        daemonEntry: join(at.baseDir, "no-such-entry.ts"),
        layout: at,
        timeoutMs: 500,
      })
    ).rejects.toThrow();
    expect(descriptorsOn(join(at.marblesDir, "daemon.log"))).toEqual([]);
  });

  it("keeps no descriptor to the daemon log when spawning the daemon throws", async () => {
    const at = machine();
    await expect(
      connect({ daemonEntry: "bad\0entry", layout: at, timeoutMs: 500 })
    ).rejects.toThrow();
    expect(descriptorsOn(join(at.marblesDir, "daemon.log"))).toEqual([]);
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

it("persists --no-triggers across manual trigger, dashboard attach, source reload, and orphan recovery, and re-enables via marbles start", async () => {
  const home = testHome();
  const root = await realpath(temporaryDirectory("marbles-no-triggers-"));
  const marker = join(root, "schedule-fired.txt");
  const source = join(root, "marbles.ts");
  const writeWorkspace = (revision: number) =>
    writeFileSync(
      source,
      [
        'import { writeFileSync } from "node:fs";',
        'import { schedule, step } from "@foundry.sh/marbles";',
        `export const ping = step("ping").do(() => ({ ok: true, revision: ${String(revision)} }));`,
        'export const tick = schedule("tick").every("1s").do(() => {',
        `  writeFileSync(${JSON.stringify(marker)}, "fired");`,
        "  return { ticked: true };",
        "});",
        "",
      ].join("\n")
    );
  writeWorkspace(1);
  const marbles = (...args: string[]) =>
    spawnSync("bun", cliArgs(...args, "--source", source), {
      cwd: root,
      encoding: "utf8",
      env: home.env,
      input: "",
      timeout: 60_000,
    });

  try {
    const started = marbles("start", "--no-triggers", "--json");
    expect(started.status, started.stderr).toBe(0);
    const startedInfo = JSON.parse(started.stdout) as {
      readonly id: string;
      readonly root: string;
      readonly triggers?: boolean;
    };
    expect(
      startedInfo,
      "start --no-triggers reports triggers: false"
    ).toMatchObject({
      root,
      triggers: false,
    });

    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(
      existsSync(marker),
      "background schedule does not fire under --no-triggers"
    ).toBe(false);

    const triggered = marbles("trigger", "ping", "--json");
    expect(triggered.status, triggered.stderr).toBe(0);
    expect(
      JSON.parse(triggered.stdout).value,
      "manual trigger succeeds under --no-triggers"
    ).toEqual({ ok: true, revision: 1 });

    // Dashboard-style attach omits triggers and must preserve --no-triggers.
    const client = await connect({ layout: home.layout, start: false });
    try {
      await client.attach(source, { root });

      // Seed an orphaned running workflow owned by a dead PID and verify
      // orphan recovery still runs while triggers are disabled.
      const at = new Date(Date.now() - 2000).toISOString();
      await writeDatabase(home.layout.database, (database) =>
        seedExecution(
          { database, scope: startedInfo.id },
          {
            id: "rn-orphan-no-triggers",
            kind: "workflow",
            name: "ping",
            owner: { pid: exitedPid(), started: null },
            pool: "marbles",
            status: "running",
            timestamps: { queuedAt: at, startedAt: at, updatedAt: at },
          }
        )
      );
      const recoverDeadline = Date.now() + 10_000;
      let recoveredStatus = "running";
      while (Date.now() < recoverDeadline) {
        const { item } = await client.command("runs.get", {
          id: "rn-orphan-no-triggers",
          workspace: startedInfo.id,
        });
        recoveredStatus = item.status;
        if (recoveredStatus === "failed") {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      expect(
        recoveredStatus,
        "orphan recovery still runs while triggers are disabled"
      ).toBe("failed");

      // Edit source file and trigger a reload; --no-triggers must survive reload.
      writeWorkspace(2);
      await client.reload(startedInfo.id);
    } finally {
      client.close();
    }

    const afterReload = marbles("trigger", "ping", "--json");
    expect(afterReload.status, afterReload.stderr).toBe(0);
    expect(
      JSON.parse(afterReload.stdout).value,
      "reloaded workspace serves updated step"
    ).toEqual({ ok: true, revision: 2 });

    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(
      existsSync(marker),
      "background schedule stays disabled across dashboard attach and reload"
    ).toBe(false);

    const resumed = marbles("start", "--json");
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(
      JSON.parse(resumed.stdout),
      "normal start omits triggers: false"
    ).not.toHaveProperty("triggers");

    const deadline = Date.now() + 10_000;
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(
      existsSync(marker),
      "re-attaching without --no-triggers activates background schedule"
    ).toBe(true);
  } finally {
    await stopProcess({ layout: home.layout }).catch(() => undefined);
  }
}, 120_000);

it("evaluates no_providers_configured per workspace from enabled store entries without PATH probes", async () => {
  const home = testHome({ providers: false });
  const rootA = await realpath(temporaryDirectory("marbles-warn-a-"));
  const rootB = await realpath(temporaryDirectory("marbles-warn-b-"));
  const sourceA = join(rootA, "marbles.ts");
  const sourceB = join(rootB, "marbles.ts");
  writeFileSync(sourceA, 'import "@foundry.sh/marbles";\n');
  writeFileSync(sourceB, 'import "@foundry.sh/marbles";\n');
  // Strip developer PATH entries while keeping bun's own binary directory.
  const isolatedEnv = {
    ...home.env,
    PATH: join(process.execPath, ".."),
  };
  const startAt = (root: string, source: string) => {
    const out = spawnSync(
      "bun",
      cliArgs("start", "--source", source, "--json"),
      {
        cwd: root,
        encoding: "utf8",
        env: isolatedEnv,
        input: "",
        timeout: 60_000,
      }
    );
    expect(out.status, out.stderr).toBe(0);
    return (JSON.parse(out.stdout) as { readonly id: string }).id;
  };

  const idA = startAt(rootA, sourceA);
  const idB = startAt(rootB, sourceB);
  const client = await connect({ layout: home.layout, start: false });
  const providers = providerStoreAt(home.layout.marblesDir);
  try {
    // 0 providers configured -> both workspaces warn.
    const emptyList = await client.command("workspaces.list", {});
    expect(
      emptyList.items.find((w) => w.id === idA)?.warnings,
      "workspace A warns with 0 providers"
    ).toEqual(["no_providers_configured"]);
    expect(
      (await client.command("workspaces.get", { id: idA })).item.warnings,
      "workspaces.get warns with 0 providers"
    ).toEqual(["no_providers_configured"]);

    // Disabled-only machine provider -> still warns.
    await providers.update(undefined, () => ({
      machine: {
        providers: [{ enabled: false, id: "codex", plugin: "codex" }],
        version: 1,
      },
    }));
    expect(
      (await client.command("workspaces.get", { id: idA })).item.warnings,
      "disabled-only machine provider still warns"
    ).toEqual(["no_providers_configured"]);

    // Workspace-scoped enabled provider on B only -> B clears warning, A still warns.
    await providers.update(idB, () => ({
      workspace: {
        providers: [{ enabled: true, id: "codex-b", plugin: "codex" }],
        version: 1,
      },
    }));
    const scopedList = await client.command("workspaces.list", {});
    expect(
      scopedList.items.find((w) => w.id === idA)?.warnings,
      "workspace A still warns when only workspace B has an enabled provider"
    ).toEqual(["no_providers_configured"]);
    expect(
      scopedList.items.find((w) => w.id === idB),
      "workspace B omits warnings when it has an enabled workspace provider"
    ).not.toHaveProperty("warnings");

    // Enabled machine provider -> both workspaces omit warnings.
    await providers.update(undefined, () => ({
      machine: {
        providers: [{ enabled: true, id: "codex", plugin: "codex" }],
        version: 1,
      },
    }));
    const enabledList = await client.command("workspaces.list", {});
    expect(
      enabledList.items.find((w) => w.id === idA),
      "workspace A clears warnings with enabled machine provider"
    ).not.toHaveProperty("warnings");
    expect(
      enabledList.items.find((w) => w.id === idB),
      "workspace B clears warnings with enabled machine provider"
    ).not.toHaveProperty("warnings");
  } finally {
    client.close();
    await stopProcess({ layout: home.layout }).catch(() => undefined);
  }
}, 120_000);
