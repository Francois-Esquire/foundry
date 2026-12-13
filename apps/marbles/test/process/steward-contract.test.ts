import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect as connectSocket, type Socket } from "node:net";
import { dirname, join, relative, resolve as resolvePath } from "node:path";
import {
  nodeStartedAt,
  processAlive,
} from "@foundry/lib/node/process-identity";
import { Transpiler } from "bun";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Channel, socketTransport } from "~/process/channel";
import { type Daemon, type DaemonClock, startDaemon } from "~/process/daemon";
import {
  ProcessHeldError,
  readProcess,
  readProcessGenerations,
} from "~/process/instance";
import {
  CLIENT_NOTIFICATIONS,
  DAEMON_METHODS,
  helloResultSchema,
  PEER_GONE_CODE,
  PROTOCOL,
  STEWARD_RETRY_RETIRING_CODE,
  stewardStatusSchema,
} from "~/process/protocol";
import { testHome } from "../helpers/home";

const SHEBANG_RE = /^#!.*\r?\n/;

const ALLOWED_EXACT_PACKAGES = new Set([
  "@foundry/core/paths",
  "@foundry/lib/json",
  "@noble/hashes/sha2.js",
  "@noble/hashes/utils.js",
  "zod",
]);

const FORBIDDEN_LOCAL_PREFIXES = ["database/", "process/routes/", "workspace/"];

const FORBIDDEN_LOCAL_FILES = new Set([
  "process/contract.ts",
  "process/contract-schemas.ts",
  "process/fingerprint.ts",
]);

function readLoadCount(controlDir: string): number {
  const file = join(controlDir, "loads.log");
  if (!existsSync(file)) {
    return 0;
  }
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0).length;
}

const daemons: Daemon[] = [];
const channels: Channel[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  while (channels.length > 0) {
    channels.pop()?.close();
  }
  while (daemons.length > 0) {
    await daemons.pop()?.close();
  }
  while (children.length > 0) {
    children.pop()?.kill("SIGKILL");
  }
});

function dial(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connectSocket(path);
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

async function openWire(
  socketPath: string,
  onNotification?: (method: string, params: unknown) => void
): Promise<Channel> {
  const socket = await dial(socketPath);
  const channel = new Channel(socketTransport(socket), {
    ...(onNotification === undefined ? {} : { notification: onNotification }),
  });
  channels.push(channel);
  return channel;
}

function handClock(): DaemonClock & { advance(ms: number): void } {
  let now = 0;
  let next = 1;
  const timers = new Map<
    number,
    { readonly at: number; readonly work: () => void }
  >();
  return {
    advance(ms: number) {
      now += ms;
      for (;;) {
        const [due] = [...timers.entries()]
          .filter(([, entry]) => entry.at <= now)
          .sort((a, b) => a[1].at - b[1].at);
        if (due === undefined) {
          return;
        }
        timers.delete(due[0]);
        due[1].work();
      }
    },
    clearTimeout(handle: unknown) {
      if (typeof handle === "number") {
        timers.delete(handle);
      }
    },
    setTimeout(work: () => void, ms: number) {
      const id = next;
      next += 1;
      timers.set(id, { at: now + ms, work });
      return id;
    },
  };
}

function writeMockGeneration(dir: string): string {
  const script = join(dir, "mock-generation.ts");
  const controlDir = join(dir, "control");
  mkdirSync(controlDir, { recursive: true });
  writeFileSync(
    script,
    `import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";

const TTL = setTimeout(() => process.exit(0), 20_000);
TTL.unref();

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i];
  const val = process.argv[i + 1];
  if (key?.startsWith("--") && val !== undefined) {
    args.set(key.slice(2), val);
  }
}

const socketPath = args.get("socket") ?? "";
const token = args.get("token") ?? "";
const controlDir = ${JSON.stringify(controlDir)};

let genId = "0";
let resolveRegistered: (() => void) | undefined;
const registered = new Promise<void>((resolve) => {
  resolveRegistered = resolve;
});
let peers: { id: string; pid: number; started: string | null }[] = [];
const closedClients: string[] = [];
let retiring = false;
let nextReqId = 1;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

const socket = connect(socketPath);
socket.setEncoding("utf8");
socket.once("close", () => process.exit(0));
socket.once("error", () => process.exit(1));
process.stdin.once("end", () => process.exit(0));
process.stdin.once("close", () => process.exit(0));
process.once("SIGTERM", () => process.exit(0));
process.once("SIGINT", () => process.exit(0));

function send(msg: unknown): void {
  if (!socket.destroyed) {
    socket.write(JSON.stringify(msg) + "\\n");
  }
}

function request(method: string, params?: unknown): Promise<unknown> {
  const id = nextReqId;
  nextReqId += 1;
  return new Promise((resolve, reject) => {
    pending.set(id, { reject, resolve });
    send(params === undefined ? { id, method } : { id, method, params });
  });
}

function readControl(name: string): string | undefined {
  const file = join(controlDir, name);
  return existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
}

function takeControl(name: string): string | undefined {
  const file = join(controlDir, name);
  if (!existsSync(file)) {
    return undefined;
  }
  const value = readFileSync(file, "utf8").trim();
  rmSync(file, { force: true });
  return value;
}

function waitForRetireRelease(): Promise<void> {
  const holdFile = join(controlDir, "hold-retire-" + genId);
  if (!existsSync(holdFile)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (!existsSync(holdFile)) {
        clearInterval(timer);
        resolve();
      }
    }, 25);
  });
}

async function handleClientRequest(method: string, params: unknown, clientId?: string): Promise<unknown> {
  if (method === "mock.triggerReload") {
    return await request("steward.reload", params);
  }
  if (method === "mock.peerCall") {
    return await request("steward.peerCall", params);
  }
  if (method === "mock.peers") {
    return { genId, peers, pid: process.pid };
  }
  if (method === "mock.closedClients") {
    return { closedClients };
  }
  if (method === "mock.crash") {
    setTimeout(() => process.exit(1), 10);
    return { crashing: true, genId, pid: process.pid };
  }
  if (method === "mock.notify") {
    send({ method: "steward.notify", params });
    return { sent: true };
  }
  if (method === "mock.log") {
    send({ method: "steward.log", params });
    return { logged: true };
  }
  if (method === "mock.retryOnce") {
    if (takeControl("bounce-once") !== undefined) {
      const err = new Error("retiring bounce") as Error & { code: string };
      err.code = "steward_retry_retiring";
      throw err;
    }
    return { handledBy: genId, pid: process.pid };
  }
  if (method === "mock.alwaysBounce") {
    const err = new Error("still retiring") as Error & { code: string };
    err.code = "steward_retry_retiring";
    throw err;
  }
  if (retiring) {
    const err = new Error("retiring") as Error & { code: string };
    err.code = "steward_retry_retiring";
    throw err;
  }
  return {
    clientId: clientId ?? null,
    echoed: { method, params: params ?? null },
    genId,
    pid: process.pid,
  };
}

async function handleRequest(method: string, params: unknown): Promise<unknown> {
  await registered;
  if (method === "load") {
    appendFileSync(join(controlDir, "loads.log"), genId + "\\n");
    const holdLoad = join(controlDir, "hold-load");
    if (existsSync(holdLoad)) {
      writeFileSync(join(controlDir, "load-entered-" + genId), String(process.pid));
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (!existsSync(holdLoad)) {
            clearInterval(timer);
            resolve();
          }
        }, 20);
      });
    }
    const failFp = readControl("fail-load");
    if (failFp !== undefined) {
      return {
        details: { reason: "mock load failure" },
        error: "mock refused load: " + failFp,
        fingerprint: failFp,
        identity: { pid: process.pid, started: null },
        ok: false,
      };
    }
    return { ok: true };
  }
  if (method === "start") {
    const p = (params ?? {}) as { peers?: typeof peers };
    peers = p.peers ?? [];
    writeFileSync(join(controlDir, "started-" + genId), JSON.stringify({ genId, peers, pid: process.pid }));
    return { ok: true };
  }
  if (method === "retire") {
    retiring = true;
    waitForRetireRelease().then(() => {
      setTimeout(() => process.exit(0), 20);
    });
    return null;
  }
  if (method === "stop") {
    setTimeout(() => process.exit(0), 10);
    return null;
  }
  if (method === "peerRequest") {
    const req = (params ?? {}) as { method: string; params?: unknown };
    if (req.method === "mock.triggerReload") {
      return await request("steward.reload", req.params);
    }
    return {
      fromGenId: genId,
      fromPid: process.pid,
      method: req.method,
      params: req.params ?? null,
      retiring,
    };
  }
  if (method === "clientRequest") {
    const req = (params ?? {}) as { clientId?: string; method: string; params?: unknown };
    return handleClientRequest(req.method, req.params, req.clientId);
  }
  const unknown = new Error("unknown generation method: " + method) as Error & { code: string };
  unknown.code = "unknown_command";
  throw unknown;
}

let buf = "";
socket.on("data", (chunk: string) => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf("\\n");
    if (nl === -1) {
      break;
    }
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) {
      continue;
    }
    const msg = JSON.parse(line) as {
      error?: { code?: string; message: string; name?: string };
      id?: number;
      method?: string;
      params?: unknown;
      result?: unknown;
    };
    if (msg.id !== undefined && msg.method === undefined) {
      const waiting = pending.get(msg.id);
      if (waiting) {
        pending.delete(msg.id);
        if (msg.error) {
          const err = new Error(msg.error.message) as Error & { code?: string };
          err.code = msg.error.code;
          waiting.reject(err);
        } else {
          waiting.resolve(msg.result);
        }
      }
      continue;
    }
    if (msg.id !== undefined && msg.method !== undefined) {
      const reqId = msg.id;
      handleRequest(msg.method, msg.params).then(
        (result) => send(result === undefined ? { id: reqId } : { id: reqId, result }),
        (error: unknown) => {
          const rec = error as { code?: string; message?: string; name?: string };
          send({
            error: {
              code: typeof rec?.code === "string" ? rec.code : "failed",
              message: error instanceof Error ? error.message : String(error),
              ...(error instanceof Error && error.name !== "Error" ? { name: error.name } : {}),
            },
            id: reqId,
          });
        }
      );
      continue;
    }
    if (msg.method === "peers") {
      const p = (msg.params ?? {}) as { peers?: typeof peers };
      peers = p.peers ?? [];
      writeFileSync(join(controlDir, "peers-" + genId), JSON.stringify(peers));
    } else if (msg.method === "clientClosed") {
      const p = (msg.params ?? {}) as { clientId?: string };
      if (p.clientId) {
        closedClients.push(p.clientId);
      }
    }
  }
});

socket.once("connect", async () => {
  const reply = (await request("register", { token })) as { id?: string } | undefined;
  if (reply?.id) {
    genId = reply.id;
  }
  resolveRegistered?.();
});
`
  );
  return script;
}

describe("stateless steward black-box contract", () => {
  it("enforces lock exclusivity, serves hello/status/opaque pass-through/notifications, and shuts down cleanly", async () => {
    const home = testHome({ providers: false });
    const mockEntry = writeMockGeneration(home.path);
    const logs: string[] = [];
    const daemon = await startDaemon({
      generationEntry: mockEntry,
      layout: home.layout,
      print: (line) => logs.push(line),
    });
    daemons.push(daemon);

    await expect(
      startDaemon({ generationEntry: mockEntry, layout: home.layout })
    ).rejects.toThrow(ProcessHeldError);

    const received: { readonly method: string; readonly params: unknown }[] =
      [];
    const wire = await openWire(home.layout.socket, (method, params) => {
      received.push({ method, params });
    });

    const hello = helloResultSchema.parse(
      await wire.request(DAEMON_METHODS.hello)
    );
    expect(hello).toMatchObject({
      artifacts: home.layout.artifacts,
      pid: process.pid,
      protocol: PROTOCOL,
      state: home.layout.state,
    });

    const opaquePayload = {
      nested: { array: [1, "two", { deep: true }], empty: null },
      unicode: "marbles-✓",
    };
    const opaqueReply = await wire.request(
      "custom.unknown.opaqueMethod",
      opaquePayload
    );
    expect(opaqueReply).toMatchObject({
      echoed: { method: "custom.unknown.opaqueMethod", params: opaquePayload },
      genId: "1",
    });

    for (const internal of ["retire", "stop", "load", "start", "peerRequest"]) {
      expect(await wire.request(internal, { probe: true })).toMatchObject({
        echoed: { method: internal, params: { probe: true } },
        genId: "1",
      });
    }

    const status = stewardStatusSchema.parse(
      await wire.request(DAEMON_METHODS.status)
    );
    expect(status.pid).toBe(process.pid);
    expect(status.generations).toHaveLength(1);
    const [gen1] = status.generations;
    expect(gen1?.id).toBe("1");
    expect(gen1?.role).toBe("current");
    expect(gen1?.pid).toBeGreaterThan(0);
    expect(gen1?.started).toBe(nodeStartedAt(gen1?.pid ?? 0));
    expect(readProcessGenerations(home.layout.state)).toEqual(
      status.generations
    );

    const received2: { readonly method: string; readonly params: unknown }[] =
      [];
    const wire2 = await openWire(home.layout.socket, (method, params) => {
      received2.push({ method, params });
    });
    const sub1 = (await wire.request(DAEMON_METHODS.subscribe, {
      id: "ws-opaque",
    })) as { readonly clientId: string };
    const sub2 = (await wire2.request(DAEMON_METHODS.subscribe, {
      id: "ws-other",
    })) as { readonly clientId: string };
    expect(sub1.clientId).toBeTruthy();
    expect(sub2.clientId).not.toBe(sub1.clientId);

    await wire.request("mock.notify", {
      method: CLIENT_NOTIFICATIONS.line,
      params: { id: "ws-opaque", line: "hello unicast" },
      to: sub1.clientId,
    });
    await wire.request("mock.notify", {
      method: CLIENT_NOTIFICATIONS.changed,
      params: { workspace: "ws-opaque" },
      to: "999999",
    });
    await wire.request("mock.notify", {
      method: CLIENT_NOTIFICATIONS.generation,
      params: {},
      to: "*",
    });
    await wire.request("mock.log", { line: "[ws-opaque] opaque log line" });
    await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 5000 });
    await vi.waitFor(() => expect(received2).toHaveLength(1), {
      timeout: 5000,
    });
    expect(received).toEqual([
      {
        method: CLIENT_NOTIFICATIONS.line,
        params: { id: "ws-opaque", line: "hello unicast" },
      },
      { method: CLIENT_NOTIFICATIONS.generation, params: {} },
    ]);
    expect(received2).toEqual([
      { method: CLIENT_NOTIFICATIONS.generation, params: {} },
    ]);
    expect(logs).toContain("[ws-opaque] opaque log line");

    wire2.close();
    await vi.waitFor(
      async () => {
        const closed = (await wire.request("mock.closedClients")) as {
          readonly closedClients: readonly string[];
        };
        expect(closed.closedClients).toContain(sub2.clientId);
      },
      { interval: 25, timeout: 5000 }
    );

    await wire.request(DAEMON_METHODS.shutdown);
    await daemon.closed;
    daemons.pop();
    expect(processAlive(gen1?.pid ?? 0)).toBe(false);
    expect(readProcess(home.layout.state)?.alive).not.toBe(true);
    expect(existsSync(home.layout.socket)).toBe(false);
  }, 30_000);

  it("rolls back failed candidate reloads, suppresses repeated refused fingerprints, promotes swaps, relays peerCall and peer_gone, and retries steward_retry_retiring at most once", async () => {
    const home = testHome({ providers: false });
    const mockEntry = writeMockGeneration(home.path);
    const controlDir = join(home.path, "control");
    const daemon = await startDaemon({
      generationEntry: mockEntry,
      layout: home.layout,
      print: () => undefined,
    });
    daemons.push(daemon);

    const wire = await openWire(home.layout.socket);
    const initial = (await wire.request("opaque.ping", { n: 1 })) as {
      readonly genId: string;
      readonly pid: number;
    };
    expect(initial.genId).toBe("1");

    writeFileSync(join(controlDir, "fail-load"), "fp-broken");
    const refused1 = await wire.request("mock.triggerReload", {
      fingerprint: "fp-broken",
      reason: "bad edit",
    });
    expect(refused1).toMatchObject({
      details: { reason: "mock load failure" },
      error: "mock refused load: fp-broken",
      ok: false,
    });

    const loadsAfterFirstRefusal = readLoadCount(controlDir);
    const refused2 = await wire.request("mock.triggerReload", {
      fingerprint: "fp-broken",
      reason: "same bad edit",
    });
    expect(refused2).toMatchObject({ ok: false, refused: true });
    expect(readLoadCount(controlDir)).toBe(loadsAfterFirstRefusal);

    expect(
      await wire.request("opaque.stillServing", { ok: true })
    ).toMatchObject({ genId: "1", pid: initial.pid });

    writeFileSync(join(controlDir, "hold-retire-1"), "hold");
    rmSync(join(controlDir, "fail-load"), { force: true });

    const promoted = await wire.request("mock.triggerReload", {
      fingerprint: "fp-good",
      reason: "fixed edit",
    });
    expect(promoted).toMatchObject({ id: "3", ok: true });

    const status = stewardStatusSchema.parse(
      await wire.request(DAEMON_METHODS.status)
    );
    expect(status.generations.map((g) => [g.id, g.role])).toEqual([
      ["3", "current"],
      ["1", "retiring"],
    ]);

    const currentPeers = (await wire.request("mock.peers")) as {
      readonly genId: string;
      readonly peers: readonly { readonly id: string; readonly pid: number }[];
    };
    expect(currentPeers.genId).toBe("3");
    expect(currentPeers.peers.map((p) => p.id)).toEqual(["1"]);

    const peerReply = await wire.request("mock.peerCall", {
      genId: "1",
      method: "opaque.peerWork",
      params: { runId: "rn-1" },
    });
    expect(peerReply).toMatchObject({
      fromGenId: "1",
      fromPid: initial.pid,
      method: "opaque.peerWork",
      params: { runId: "rn-1" },
      retiring: true,
    });

    const loadsBeforeSuperseded = readLoadCount(controlDir);
    const staleForced = await wire.request("mock.peerCall", {
      genId: "1",
      method: "mock.triggerReload",
      params: { force: true, reason: "stale forced reload" },
    });
    expect(staleForced).toMatchObject({ ok: false, superseded: true });
    expect(readLoadCount(controlDir)).toBe(loadsBeforeSuperseded);

    rmSync(join(controlDir, "hold-retire-1"), { force: true });
    await vi.waitFor(
      async () => {
        const afterExit = (await wire.request("mock.peers")) as {
          readonly peers: readonly unknown[];
        };
        expect(afterExit.peers).toEqual([]);
      },
      { interval: 50, timeout: 10_000 }
    );

    await expect(
      wire.request("mock.peerCall", {
        genId: "1",
        method: "opaque.peerWork",
        params: { runId: "rn-1" },
      })
    ).rejects.toMatchObject({ code: PEER_GONE_CODE });

    writeFileSync(join(controlDir, "bounce-once"), "1");
    expect(await wire.request("mock.retryOnce")).toMatchObject({
      handledBy: "3",
    });

    await expect(wire.request("mock.alwaysBounce")).rejects.toMatchObject({
      code: STEWARD_RETRY_RETIRING_CODE,
    });
  }, 30_000);

  it("recovers automatically with bounded backoff when current crashes unexpectedly", async () => {
    const home = testHome({ providers: false });
    const mockEntry = writeMockGeneration(home.path);
    const controlDir = join(home.path, "control");
    const clock = handClock();
    const daemon = await startDaemon({
      clock,
      generationEntry: mockEntry,
      layout: home.layout,
      print: () => undefined,
    });
    daemons.push(daemon);

    const wire = await openWire(home.layout.socket);
    const first = (await wire.request("opaque.ping")) as {
      readonly genId: string;
      readonly pid: number;
    };
    expect(first.genId).toBe("1");

    await wire.request("mock.crash");
    await vi.waitFor(() => expect(processAlive(first.pid)).toBe(false), {
      interval: 25,
      timeout: 5000,
    });
    await vi.waitFor(
      async () => expect((await daemon.idle()).scheduled).toBe(true),
      { interval: 25, timeout: 5000 }
    );
    const beforeAdvance = stewardStatusSchema.parse(
      await wire.request(DAEMON_METHODS.status)
    );
    expect(beforeAdvance.generations).toEqual([]);

    await expect(wire.request("opaque.ping")).rejects.toMatchObject({
      code: "not_ready",
    });
    expect(readLoadCount(controlDir)).toBe(1);

    clock.advance(1000);
    await daemon.idle();

    const recovered = (await wire.request("opaque.ping")) as {
      readonly genId: string;
      readonly pid: number;
    };
    expect(recovered.genId).toBe("2");
    expect(recovered.pid).not.toBe(first.pid);
  }, 30_000);

  it("deduplicates concurrent client requests during crash recovery into a single generation spawn", async () => {
    const home = testHome({ providers: false });
    const mockEntry = writeMockGeneration(home.path);
    const controlDir = join(home.path, "control");
    const clock = handClock();
    const daemon = await startDaemon({
      clock,
      generationEntry: mockEntry,
      layout: home.layout,
      print: () => undefined,
    });
    daemons.push(daemon);

    const wire = await openWire(home.layout.socket);
    const first = (await wire.request("opaque.ping")) as {
      readonly genId: string;
      readonly pid: number;
    };
    expect(first.genId).toBe("1");
    expect(readLoadCount(controlDir)).toBe(1);

    await wire.request("mock.crash");
    await vi.waitFor(() => expect(processAlive(first.pid)).toBe(false), {
      interval: 25,
      timeout: 5000,
    });
    await vi.waitFor(
      async () => expect((await daemon.idle()).scheduled).toBe(true),
      { interval: 25, timeout: 5000 }
    );

    const holdLoad = join(controlDir, "hold-load");
    writeFileSync(holdLoad, "hold");
    clock.advance(1000);
    await vi.waitFor(
      () => expect(existsSync(join(controlDir, "load-entered-2"))).toBe(true),
      { interval: 25, timeout: 10_000 }
    );

    const pendingReplies = Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        wire.request("opaque.concurrent", { i })
      )
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readLoadCount(controlDir)).toBe(2);

    rmSync(holdLoad, { force: true });
    const replies = (await pendingReplies) as readonly {
      readonly genId: string;
      readonly pid: number;
    }[];
    expect(readLoadCount(controlDir)).toBe(2);
    for (const reply of replies) {
      expect(reply.genId).toBe("2");
      expect(reply.pid).toBe(replies[0]?.pid);
    }
  }, 30_000);

  it("preserves live prior-claim orphan generations across steward restart without routing peer calls to them", async () => {
    const home = testHome({ providers: false });
    const mockEntry = writeMockGeneration(home.path);
    const orphan = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 20000)"],
      {
        stdio: "ignore",
      }
    );
    children.push(orphan);
    const orphanPid = orphan.pid ?? 0;
    expect(orphanPid).toBeGreaterThan(0);
    const orphanStarted = nodeStartedAt(orphanPid);
    expect(orphanStarted).not.toBeNull();

    mkdirSync(home.layout.state, { recursive: true });
    writeFileSync(
      join(home.layout.state, "process.json"),
      JSON.stringify({
        generations: [
          {
            id: "1",
            pid: orphanPid,
            role: "current",
            started: orphanStarted,
          },
        ],
        host: "daemon",
        pid: 999_999,
        startedAt: new Date().toISOString(),
        version: 1,
      })
    );

    const daemon = await startDaemon({
      generationEntry: mockEntry,
      layout: home.layout,
      print: () => undefined,
    });
    daemons.push(daemon);

    const wire = await openWire(home.layout.socket);
    const ping = (await wire.request("opaque.ping")) as {
      readonly genId: string;
      readonly pid: number;
    };
    expect(ping.genId).toBe("2");

    const status = stewardStatusSchema.parse(
      await wire.request(DAEMON_METHODS.status)
    );
    expect(status.generations).toEqual([
      expect.objectContaining({ id: "2", pid: ping.pid, role: "current" }),
      {
        id: "1",
        pid: orphanPid,
        role: "retiring",
        started: orphanStarted,
      },
    ]);
    expect(readProcessGenerations(home.layout.state)).toEqual(
      status.generations
    );

    await expect(
      wire.request("mock.peerCall", {
        genId: "1",
        method: "opaque.ping",
      })
    ).rejects.toMatchObject({ code: PEER_GONE_CODE });

    orphan.kill("SIGTERM");
    await vi.waitFor(() => expect(processAlive(orphanPid)).toBe(false), {
      interval: 25,
      timeout: 5000,
    });

    const afterExit = stewardStatusSchema.parse(
      await wire.request(DAEMON_METHODS.status)
    );
    expect(afterExit.generations).toEqual([
      expect.objectContaining({ id: "2", pid: ping.pid, role: "current" }),
    ]);
  }, 30_000);

  it("enforces zero direct or transitive database, drizzle, domain, route, contract, fingerprint, or workspace imports in daemon.ts and daemon-entry.ts", () => {
    const srcRoot = resolvePath(import.meta.dirname, "..", "..", "src");
    const appRoot = resolvePath(srcRoot, "..");
    const pkgJsonPath = resolvePath(appRoot, "package.json");
    const roots = [
      resolvePath(srcRoot, "process", "daemon.ts"),
      resolvePath(srcRoot, "process", "daemon-entry.ts"),
    ];
    const transpiler = new Transpiler({ loader: "ts" });
    const visited = new Set<string>();
    const queue = [...roots];
    const violations: string[] = [];

    const isAllowedExternal = (specifier: string): boolean => {
      if (ALLOWED_EXACT_PACKAGES.has(specifier)) {
        return true;
      }
      if (specifier.startsWith("node:") && specifier !== "node:sqlite") {
        return true;
      }
      return specifier.startsWith("@foundry/lib/node/");
    };

    const resolveLocal = (
      fromFile: string,
      specifier: string
    ): { readonly path: string; readonly traverse: boolean } | null => {
      let base: string;
      if (specifier.startsWith("~/")) {
        base = resolvePath(srcRoot, specifier.slice(2));
      } else if (specifier.startsWith(".")) {
        base = resolvePath(dirname(fromFile), specifier);
      } else {
        return null;
      }
      const direct = statSync(base, { throwIfNoEntry: false });
      if (direct?.isFile()) {
        return {
          path: base,
          traverse: base.endsWith(".ts") || base.endsWith(".tsx"),
        };
      }
      const candidates = direct?.isDirectory()
        ? [join(base, "index.ts"), join(base, "index.tsx")]
        : [`${base}.ts`, `${base}.tsx`];
      for (const candidate of candidates) {
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
          return { path: candidate, traverse: true };
        }
      }
      return { path: base, traverse: false };
    };

    const isForbiddenLocalPath = (resolvedPath: string): boolean => {
      if (resolvedPath === pkgJsonPath) {
        return false;
      }
      const rel = relative(srcRoot, resolvedPath).replaceAll("\\", "/");
      if (rel.startsWith("..")) {
        return true;
      }
      if (FORBIDDEN_LOCAL_FILES.has(rel)) {
        return true;
      }
      return FORBIDDEN_LOCAL_PREFIXES.some((prefix) => rel.startsWith(prefix));
    };

    while (queue.length > 0) {
      const file = queue.pop();
      if (file === undefined || visited.has(file)) {
        continue;
      }
      visited.add(file);
      const source = readFileSync(file, "utf8").replace(SHEBANG_RE, "");
      for (const entry of transpiler.scanImports(source)) {
        const specifier = entry.path;
        const resolved = resolveLocal(file, specifier);
        if (resolved === null) {
          if (!isAllowedExternal(specifier)) {
            violations.push(`${file} -> ${specifier}`);
          }
          continue;
        }
        if (isForbiddenLocalPath(resolved.path)) {
          violations.push(`${file} -> ${specifier} (${resolved.path})`);
          continue;
        }
        if (resolved.traverse && !visited.has(resolved.path)) {
          queue.push(resolved.path);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
