import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  fstatSync,
  mkdirSync,
  readdirSync,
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
  answer?: (method: string, socket: Socket) => unknown
): Promise<string[]> {
  const asked: string[] = [];
  const server: Server = createServer((socket) => {
    const channel = new Channel(socketTransport(socket), {
      request(method) {
        asked.push(method);
        return answer === undefined
          ? new Promise(() => undefined)
          : Promise.resolve(answer(method, socket));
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

  it("leaves a daemon of another version running unless asked to stop it", async () => {
    const at = machine();
    const asked = await fakeDaemon(at, (method, socket) => {
      if (method === "shutdown") {
        setImmediate(() => socket.destroy());
        return;
      }
      return oldHello(at);
    });
    const refused = connect({ layout: at, start: false });
    await expect(refused).rejects.toThrow(ProcessMismatchError);
    await expect(refused).rejects.toThrow("runs version 0.0.0-old");
    await expect(refused).rejects.toThrow("marbles stop");
    await expect(
      connect({ layout: at, start: true, timeoutMs: 500 })
    ).rejects.toMatchObject({
      code: "daemon_outdated",
    });
    expect(asked).toEqual(["hello", "hello"]);

    const agreed: string[][] = [];
    const stopped = await stopProcess({
      layout: at,
      onStopping: () => agreed.push([...asked]),
    });
    expect(stopped?.version).toBe("0.0.0-old");
    expect(agreed).toEqual([["hello", "hello", "hello", "shutdown"]]);
  });

  it("checks the wire protocol even at the same package version", async () => {
    const at = machine();
    const asked = await fakeDaemon(at, () => ({
      ...oldHello(at),
      protocol: PROTOCOL - 1,
      version,
    }));
    for (const start of [false, true]) {
      await expect(
        connect({ layout: at, start, timeoutMs: 500 })
      ).rejects.toMatchObject({
        code: "daemon_outdated",
      });
    }
    expect(asked).toEqual(["hello", "hello"]);
  });

  it("rejects a malformed command result from the daemon", async () => {
    const at = machine();
    await fakeDaemon(at, (method) =>
      method === "hello"
        ? { ...oldHello(at), version }
        : { items: [], total: "none" }
    );
    const client = await connect({ layout: at, start: false });
    try {
      await expect(client.command("workspaces.list", {})).rejects.toMatchObject(
        { code: "invalid_result" }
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
      wire.request("command", {
        input: { extra: true, root, source },
        name: "workspaces.attach",
      })
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(
      wire.request("command", {
        input: {},
        name: "toString",
      })
    ).rejects.toMatchObject({ code: "unknown_command" });
    await expect(
      wire.request("command", {
        input: { id: "absent" },
        name: "workspaces.detach",
      })
    ).rejects.toMatchObject({
      code: "not_hosted",
      hint: expect.stringContaining("marbles start"),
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
    expect(await joined.command("workspaces.list", {})).toMatchObject({
      items: [{ root, state: "stopped" }],
      total: 1,
    });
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
