import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve as resolvePath } from "node:path";
import {
  nodeStartedAt,
  processAlive,
} from "@foundry/lib/node/process-identity";
import { Transpiler } from "bun";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Channel, socketTransport, type Transport } from "~/process/channel";
import { type Daemon, startDaemon } from "~/process/daemon";
import { FileDigests } from "~/process/fingerprint";
import {
  GenerationRetiringError,
  GenerationRuntime,
  isPeerTimeout,
} from "~/process/generation/runtime";
import { SourceWatcher } from "~/process/generation/source-watcher";
import { WorkspaceCoordinator } from "~/process/generation/workspace-coordinator";
import {
  ProcessHeldError,
  readProcess,
  readProcessGenerations,
} from "~/process/instance";
import {
  CLIENT_NOTIFICATIONS,
  DAEMON_METHODS,
  GENERATION_METHODS,
  helloResultSchema,
  type Message,
  PEER_GONE_CODE,
  PEER_TIMEOUT_CODE,
  PROTOCOL,
  RemoteError,
  STEWARD_NOTIFICATIONS,
  STEWARD_RETRY_RETIRING_CODE,
  stewardStatusSchema,
} from "~/process/protocol";
import { hostCommands } from "~/process/routes/host";
import { dialSocket } from "~/process/transport";
import { HostedWorkspaces } from "~/workspace/hosted";
import { handClock } from "../helpers/clock";
import { testHome } from "../helpers/home";

const SHEBANG_RE = /^#!.*\r?\n/;
const ALLOWED_EXACT_PACKAGES = new Set([
  "@foundry/core/paths",
  "@foundry/lib/json",
  "@noble/hashes/sha2.js",
  "@noble/hashes/utils.js",
  "zod",
]);
const FORBIDDEN_LOCAL_PREFIXES = [
  "database/",
  "process/generation/",
  "process/routes/",
  "workspace/",
];
const FORBIDDEN_LOCAL_FILES = new Set([
  "process/contract.ts",
  "process/contract-schemas.ts",
  "process/fingerprint.ts",
]);

function readLogCount(controlDir: string, file: string): number {
  const path = join(controlDir, file);
  if (!existsSync(path)) {
    return 0;
  }
  return readFileSync(path, "utf8")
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

async function openWire(
  socketPath: string,
  onNotification?: (method: string, params: unknown) => void
): Promise<Channel> {
  const socket = await dialSocket(socketPath);
  const channel = new Channel(socketTransport(socket), {
    ...(onNotification === undefined ? {} : { notification: onNotification }),
  });
  channels.push(channel);
  return channel;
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

setTimeout(() => process.exit(0), 20_000).unref();
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i], val = process.argv[i + 1];
  if (key?.startsWith("--") && val !== undefined) args.set(key.slice(2), val);
}
const tokenPromise = (async () => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8").trim();
})();
const controlDir = ${JSON.stringify(controlDir)};
let genId = "0", peers: { id: string; pid: number; started: string | null }[] = [], retiring = false, nextReqId = 1;
const closedClients: string[] = [];
const registered = Promise.withResolvers<void>();
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
const socket = connect(args.get("socket") ?? "");
socket.setEncoding("utf8");
for (const ev of ["close", "error"] as const) socket.once(ev, () => {
  if (existsSync(join(controlDir, "hold-disconnect-" + genId))) {
    waitRemoved(join(controlDir, "hold-disconnect-" + genId)).then(() => process.exit(0));
    return;
  }
  process.exit(ev === "error" ? 1 : 0);
});
for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => process.exit(0));

const send = (msg: unknown) => { if (!socket.destroyed) socket.write(JSON.stringify(msg) + "\\n"); };
const request = (method: string, params?: unknown) => new Promise((resolve, reject) => {
  const id = nextReqId++;
  pending.set(id, { reject, resolve });
  send(params === undefined ? { id, method } : { id, method, params });
});
const readControl = (name: string) => { const f = join(controlDir, name); return existsSync(f) ? readFileSync(f, "utf8").trim() : undefined; };
const takeControl = (name: string) => { const v = readControl(name); if (v !== undefined) rmSync(join(controlDir, name), { force: true }); return v; };
const waitRemoved = (file: string) => !existsSync(file) ? Promise.resolve() : new Promise<void>((r) => {
  const t = setInterval(() => { if (!existsSync(file)) { clearInterval(t); r(); } }, 20);
});
const coded = (code: string, msg: string) => Object.assign(new Error(msg), { code });

async function handleClient(method: string, params: unknown, clientId?: string): Promise<unknown> {
  if (method === "mock.triggerReload") return await request("steward.reload", params);
  if (method === "mock.peerCall") return await request("steward.peerCall", params);
  if (method === "mock.peers") return { genId, peers, pid: process.pid };
  if (method === "mock.closedClients") return { closedClients };
  if (method === "mock.crash") { setTimeout(() => process.exit(1), 10); return { crashing: true, genId, pid: process.pid }; }
  if (method === "mock.disconnect") {
    setTimeout(() => socket.destroy(), 10);
    return { disconnecting: true, genId, pid: process.pid };
  }
  if (method === "mock.notify") { send({ method: "steward.notify", params }); return { sent: true }; }
  if (method === "mock.log") { send({ method: "steward.log", params }); return { logged: true }; }
  if (method === "mock.retryOnce") {
    if (takeControl("bounce-once") !== undefined) throw coded("steward_retry_retiring", "retiring bounce");
    return { handledBy: genId, pid: process.pid };
  }
  if (method === "mock.alwaysBounce") {
    appendFileSync(join(controlDir, "bounces.log"), genId + "\\n");
    throw coded("steward_retry_retiring", "still retiring");
  }
  if (retiring) throw coded("steward_retry_retiring", "retiring");
  return { clientId: clientId ?? null, echoed: { method, params: params ?? null }, genId, pid: process.pid };
}

async function handleRequest(method: string, params: unknown): Promise<unknown> {
  await registered.promise;
  if (method === "load") {
    appendFileSync(join(controlDir, "loads.log"), genId + "\\n");
    const holdLoad = join(controlDir, "hold-load");
    if (existsSync(holdLoad)) {
      writeFileSync(join(controlDir, "load-entered-" + genId), String(process.pid));
      await waitRemoved(holdLoad);
    }
    const fail = readControl("fail-load");
    if (fail !== undefined) {
      return { details: { reason: "mock load failure" }, error: "mock refused load: " + fail, identity: { pid: process.pid, started: null }, ok: false };
    }
    return { ok: true };
  }
  if (method === "start") {
    peers = ((params ?? {}) as { peers?: typeof peers }).peers ?? [];
    const retryMsg = readControl("retry-start");
    if (retryMsg !== undefined) {
      return { error: retryMsg, ok: true, retry: true };
    }
    return { ok: true };
  }
  if (method === "retire") {
    retiring = true;
    waitRemoved(join(controlDir, "hold-retire-" + genId)).then(() => setTimeout(() => process.exit(0), 20));
    if (existsSync(join(controlDir, "fail-retire-" + genId))) {
      throw new Error("retire timed out");
    }
    return null;
  }
  if (method === "stop") { setTimeout(() => process.exit(0), 10); return null; }
  if (method === "peerRequest") {
    const req = (params ?? {}) as { method: string; params?: unknown };
    if (req.method === "mock.triggerReload") return await request("steward.reload", req.params);
    return { fromGenId: genId, fromPid: process.pid, method: req.method, params: req.params ?? null, retiring };
  }
  if (method === "clientRequest") {
    const req = (params ?? {}) as { clientId?: string; method: string; params?: unknown };
    return handleClient(req.method, req.params, req.clientId);
  }
  throw coded("unknown_command", "unknown generation method: " + method);
}

let buf = "";
socket.on("data", (chunk: string) => {
  buf += chunk;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line) as { error?: { code?: string; message: string }; id?: number; method?: string; params?: unknown; result?: unknown };
    if (msg.id !== undefined && msg.method === undefined) {
      const w = pending.get(msg.id);
      if (w) {
        pending.delete(msg.id);
        if (msg.error) w.reject(coded(msg.error.code ?? "failed", msg.error.message));
        else w.resolve(msg.result);
      }
    } else if (msg.id !== undefined && msg.method !== undefined) {
      const reqId = msg.id;
      handleRequest(msg.method, msg.params).then(
        (result) => send(result === undefined ? { id: reqId } : { id: reqId, result }),
        (error: unknown) => {
          const rec = error as { code?: string };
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
    } else if (msg.method === "peers") {
      peers = ((msg.params ?? {}) as { peers?: typeof peers }).peers ?? [];
    } else if (msg.method === "clientClosed") {
      const clientId = ((msg.params ?? {}) as { clientId?: string }).clientId;
      if (clientId) closedClients.push(clientId);
    }
  }
});
socket.once("connect", async () => {
  const token = await tokenPromise;
  const reply = (await request("register", { token })) as { id?: string } | undefined;
  if (reply?.id) genId = reply.id;
  registered.resolve();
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
      state: home.layout.marblesDir,
    });

    const opaquePayload = {
      nested: { array: [1, "two", { deep: true }], empty: null },
      unicode: "marbles-✓",
    };
    expect(
      await wire.request("custom.unknown.opaqueMethod", opaquePayload)
    ).toMatchObject({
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
    expect(readProcessGenerations(home.layout.marblesDir)).toEqual(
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
    expect(readProcess(home.layout.marblesDir)?.alive).not.toBe(true);
    expect(existsSync(home.layout.socket)).toBe(false);
  }, 30_000);

  it("rolls back failed candidate reloads, promotes swaps, relays peerCall and peer_gone, notifies peers without restarting current when a retiring peer dies, and bounds retiring retries", async () => {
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

    writeFileSync(join(controlDir, "fail-load"), "bad-edit");
    const refused = await wire.request("mock.triggerReload", {
      reason: "bad edit",
    });
    expect(refused).toMatchObject({
      details: { reason: "mock load failure" },
      error: "mock refused load: bad-edit",
      ok: false,
    });
    expect(
      await wire.request("opaque.stillServing", { ok: true })
    ).toMatchObject({ genId: "1", pid: initial.pid });

    writeFileSync(join(controlDir, "hold-retire-1"), "hold");
    rmSync(join(controlDir, "fail-load"), { force: true });

    const promoted = (await wire.request("mock.triggerReload", {
      reason: "fixed edit",
    })) as { readonly id: string; readonly ok: boolean; readonly pid: number };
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

    expect(
      await wire.request("mock.peerCall", {
        genId: "1",
        method: "opaque.peerWork",
        params: { runId: "rn-1" },
      })
    ).toMatchObject({
      fromGenId: "1",
      fromPid: initial.pid,
      method: "opaque.peerWork",
      params: { runId: "rn-1" },
      retiring: true,
    });

    const loadsBeforeSuperseded = readLogCount(controlDir, "loads.log");
    expect(
      await wire.request("mock.peerCall", {
        genId: "1",
        method: "mock.triggerReload",
        params: { force: true, reason: "stale forced reload" },
      })
    ).toMatchObject({ ok: false, superseded: true });
    expect(readLogCount(controlDir, "loads.log")).toBe(loadsBeforeSuperseded);

    process.kill(initial.pid, "SIGKILL");
    await vi.waitFor(
      async () => {
        const afterExit = (await wire.request("mock.peers")) as {
          readonly genId: string;
          readonly peers: readonly unknown[];
          readonly pid: number;
        };
        expect(afterExit.peers).toEqual([]);
        expect(afterExit.genId).toBe("3");
        expect(afterExit.pid).toBe(promoted.pid);
      },
      { interval: 50, timeout: 10_000 }
    );
    expect(await daemon.idle()).toEqual({ scheduled: false });
    expect(readLogCount(controlDir, "loads.log")).toBe(loadsBeforeSuperseded);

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
    expect(readLogCount(controlDir, "bounces.log")).toBe(4);
  }, 30_000);

  it("recovers automatically with bounded backoff when current crashes and deduplicates concurrent requests during recovery", async () => {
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
    expect(readLogCount(controlDir, "loads.log")).toBe(1);

    await wire.request("mock.crash");
    await vi.waitFor(() => expect(processAlive(first.pid)).toBe(false), {
      interval: 25,
      timeout: 5000,
    });
    await vi.waitFor(
      async () => expect((await daemon.idle()).scheduled).toBe(true),
      { interval: 25, timeout: 5000 }
    );
    expect(
      stewardStatusSchema.parse(await wire.request(DAEMON_METHODS.status))
        .generations
    ).toEqual([]);
    await expect(wire.request("opaque.ping")).rejects.toMatchObject({
      code: "not_ready",
    });
    expect(readLogCount(controlDir, "loads.log")).toBe(1);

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
    expect(readLogCount(controlDir, "loads.log")).toBe(2);

    rmSync(holdLoad, { force: true });
    const replies = (await pendingReplies) as readonly {
      readonly genId: string;
      readonly pid: number;
    }[];
    expect(readLogCount(controlDir, "loads.log")).toBe(2);
    for (const reply of replies) {
      expect(reply.genId).toBe("2");
      expect(reply.pid).toBe(replies[0]?.pid);
      expect(reply.pid).not.toBe(first.pid);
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

    mkdirSync(home.layout.marblesDir, { recursive: true });
    writeFileSync(
      join(home.layout.marblesDir, "process.json"),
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
      { id: "1", pid: orphanPid, role: "retiring", started: orphanStarted },
    ]);
    expect(readProcessGenerations(home.layout.marblesDir)).toEqual(
      status.generations
    );

    await expect(
      wire.request("mock.peerCall", { genId: "1", method: "opaque.ping" })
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
    const pkgJsonPath = resolvePath(srcRoot, "..", "package.json");
    const transpiler = new Transpiler({ loader: "ts" });
    const visited = new Set<string>();
    const queue = [
      resolvePath(srcRoot, "process", "daemon.ts"),
      resolvePath(srcRoot, "process", "daemon-entry.ts"),
    ];
    const violations: string[] = [];

    const isAllowedExternal = (specifier: string): boolean =>
      ALLOWED_EXACT_PACKAGES.has(specifier) ||
      (specifier.startsWith("node:") && specifier !== "node:sqlite") ||
      specifier.startsWith("@foundry/lib/node/");

    const resolveLocal = (fromFile: string, specifier: string) => {
      let base: string | null = null;
      if (specifier.startsWith("~/")) {
        base = resolvePath(srcRoot, specifier.slice(2));
      } else if (specifier.startsWith(".")) {
        base = resolvePath(dirname(fromFile), specifier);
      }
      if (base === null) {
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
      const match = candidates.find((c) =>
        statSync(c, { throwIfNoEntry: false })?.isFile()
      );
      return match
        ? { path: match, traverse: true }
        : { path: base, traverse: false };
    };

    const isForbiddenLocal = (resolvedPath: string): boolean => {
      if (resolvedPath === pkgJsonPath) {
        return false;
      }
      const rel = relative(srcRoot, resolvedPath).replaceAll("\\", "/");
      return (
        rel.startsWith("..") ||
        FORBIDDEN_LOCAL_FILES.has(rel) ||
        FORBIDDEN_LOCAL_PREFIXES.some((prefix) => rel.startsWith(prefix))
      );
    };

    while (queue.length > 0) {
      const file = queue.pop();
      if (file === undefined || visited.has(file)) {
        continue;
      }
      visited.add(file);
      const source = readFileSync(file, "utf8").replace(SHEBANG_RE, "");
      for (const entry of transpiler.scanImports(source)) {
        const resolved = resolveLocal(file, entry.path);
        if (resolved === null) {
          if (!isAllowedExternal(entry.path)) {
            violations.push(`${file} -> ${entry.path}`);
          }
          continue;
        }
        if (isForbiddenLocal(resolved.path)) {
          violations.push(`${file} -> ${entry.path} (${resolved.path})`);
        } else if (resolved.traverse && !visited.has(resolved.path)) {
          queue.push(resolved.path);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("recovers from a disconnected generation without wedging routing or killing the draining orphan, leaves slow retire alive, and bounds start-retry loops", async () => {
    const home = testHome({ providers: false });
    const mockEntry = writeMockGeneration(home.path);
    const controlDir = join(home.path, "control");
    const clock = handClock();
    const lines: string[] = [];
    const daemon = await startDaemon({
      clock,
      generationEntry: mockEntry,
      layout: home.layout,
      print: (line) => lines.push(line),
    });
    daemons.push(daemon);

    const wire = await openWire(home.layout.socket);
    const first = (await wire.request("opaque.ping")) as {
      readonly genId: string;
      readonly pid: number;
    };
    expect(first.genId).toBe("1");

    const holdDisconnect = join(controlDir, "hold-disconnect-1");
    writeFileSync(holdDisconnect, "1");
    await wire.request("mock.disconnect");
    await vi.waitFor(async () => {
      const status = stewardStatusSchema.parse(
        await wire.request(DAEMON_METHODS.status)
      );
      expect(
        status.generations.find((g) => g.id === "1")?.role,
        "disconnected gen demoted to retiring"
      ).toBe("retiring");
      expect((await daemon.idle()).scheduled).toBe(true);
    });

    clock.advance(1000);
    await daemon.idle();
    const second = (await wire.request("opaque.ping")) as {
      readonly genId: string;
      readonly pid: number;
    };
    expect(second.genId).toBe("2");
    expect(second.pid).not.toBe(first.pid);
    expect(processAlive(first.pid), "orphaned gen 1 left alive to drain").toBe(
      true
    );
    rmSync(holdDisconnect, { force: true });

    const holdRetire2 = join(controlDir, "hold-retire-2");
    writeFileSync(holdRetire2, "1");
    writeFileSync(join(controlDir, "fail-retire-2"), "1");
    const promoted = (await wire.request("mock.triggerReload", {
      force: true,
      reason: "slow retire test",
    })) as { readonly id: string; readonly ok: boolean; readonly pid: number };
    expect(promoted.ok).toBe(true);
    expect(promoted.id).toBe("3");
    expect(processAlive(second.pid), "retiring gen 2 not SIGKILLed").toBe(true);
    const statusAfterRetire = stewardStatusSchema.parse(
      await wire.request(DAEMON_METHODS.status)
    );
    expect(statusAfterRetire.generations.find((g) => g.id === "2")?.role).toBe(
      "retiring"
    );
    expect(statusAfterRetire.generations.find((g) => g.id === "3")?.role).toBe(
      "current"
    );
    rmSync(holdRetire2, { force: true });

    writeFileSync(join(controlDir, "retry-start"), "broken workspace");
    await wire.request("mock.triggerReload", {
      force: true,
      reason: "permanent start failure",
    });
    let swaps = 0;
    while ((await daemon.idle()).scheduled && swaps < 10) {
      clock.advance(30_000);
      await daemon.idle();
      swaps += 1;
    }
    expect(swaps).toBe(5);
    expect((await daemon.idle()).scheduled).toBe(false);
    expect(lines.join("\n")).toContain(
      "stopping automatic replacement retries"
    );
    rmSync(join(controlDir, "retry-start"), { force: true });
  }, 30_000);
});

describe("generation runtime and source watcher in-process", () => {
  it("suppresses repeated refused fingerprints locally including outside reads and reloads once fixed", async () => {
    const home = testHome({ providers: false });
    const root = join(home.path, "project");
    const outside = join(home.path, "outside.txt");
    mkdirSync(root, { recursive: true });
    const config = join(root, "marbles.config.ts");
    writeFileSync(config, "export const v = 1;\n");
    writeFileSync(outside, "broken");
    const record = { config, hosted: true, id: "ws-1", root };

    const outsideDigest = new FileDigests().of(outside) ?? "";
    const state: { fail: boolean; reloads: number } = {
      fail: true,
      reloads: 0,
    };
    const refusedLoads: string[] = [];
    const watcher = new SourceWatcher({
      debounceMs: 10,
      ignoredRoots: [home.layout.marblesDir],
      runtime: {
        acceptingWork: true,
        forwardLine: () => undefined,
        phase: "active",
        requestSteward: async (_method, params) => {
          state.reloads += 1;
          expect(
            typeof params === "object" &&
              params !== null &&
              "fingerprint" in params
          ).toBe(false);
          return state.fail
            ? {
                details: {
                  loads: [{ error: "boom", id: "ws-1", root }],
                  outside: { "ws-1": { [outside]: outsideDigest } },
                },
                error: "boom",
                ok: false,
              }
            : { id: "2", ok: true };
        },
      },
      selfScript: resolvePath(
        import.meta.dirname,
        "..",
        "..",
        "src",
        "process",
        "generation.ts"
      ),
      version: "0.0.0-test",
    });
    watcher.bind({
      announceSourceChanged: () => undefined,
      applyRefusedLoad: (why) => refusedLoads.push(why),
      listHostedRecords: async () => [record],
    });
    watcher.snapshotHosted([record]);

    writeFileSync(config, "export const v = 2;\n");
    await watcher.pollOnce();
    await vi.waitFor(() => expect(state.reloads).toBe(1), { timeout: 2000 });
    expect(refusedLoads).toEqual(["boom"]);

    await watcher.pollOnce();
    await new Promise((r) => setTimeout(r, 40));
    expect(state.reloads).toBe(1);

    state.fail = false;
    writeFileSync(outside, "fixed");
    await watcher.pollOnce();
    await vi.waitFor(() => expect(state.reloads).toBe(2), { timeout: 2000 });
    watcher.stop();
  });

  it("enforces Phase FSM transitions, single retiring boundary, peer departure recovery, and retire subscription retention", async () => {
    const sent: Message[] = [];
    const transport: Transport = {
      close: () => undefined,
      onClose: () => undefined,
      onMessage: () => undefined,
      send: (message) => sent.push(message),
    };
    const runtime = new GenerationRuntime(() => () => undefined);
    let departed = 0;
    const ended = Promise.withResolvers<void>();
    runtime.bind({
      coordinator: {
        escalateOrphanStop: () => undefined,
        leave: async () => undefined,
        load: async () => ({ ok: true }),
        recoverRuns: async () => {
          departed += 1;
        },
        retireHosts: () => [Promise.resolve({ ended: ended.promise })],
        start: async () => ({ ok: true }),
      },
      router: {
        handlePeerRequest: async () => null,
        routeClientCommand: async (method) => {
          if (method === "throw.retiring") {
            throw new GenerationRetiringError("mid-flight retire");
          }
          if (method === "throw.engine") {
            const err = new Error("engine retiring");
            err.name = "EngineRetiringError";
            throw err;
          }
          return { ok: true };
        },
      },
      watcher: { start: () => undefined, stop: () => undefined },
    });
    // Connect via in-memory transport with immediate register reply.
    let onMsg: ((m: Message) => void) | undefined;
    const duplex: Transport = {
      ...transport,
      onMessage: (h) => {
        onMsg = h;
      },
      send: (message) => {
        sent.push(message);
        if (
          "id" in message &&
          "method" in message &&
          message.method === DAEMON_METHODS.register
        ) {
          queueMicrotask(() =>
            onMsg?.({ id: message.id, result: { id: "7" } })
          );
        }
      },
    };
    await runtime.connect(duplex, "tok");
    expect(runtime.id).toBe("7");
    expect(runtime.phase).toBe("idle");

    await runtime.handleRequest(GENERATION_METHODS.load, {});
    expect(runtime.phase).toBe("staged");
    await runtime.handleRequest(GENERATION_METHODS.start, {
      peers: [{ id: "6", pid: 100, started: null }],
    });
    expect(runtime.phase).toBe("active");

    runtime.handleNotification(STEWARD_NOTIFICATIONS.peers, { peers: [] });
    expect(departed).toBe(1);

    await runtime.handleRequest(GENERATION_METHODS.clientRequest, {
      clientId: "c1",
      method: DAEMON_METHODS.subscribe,
      params: { id: "ws-1" },
    });
    await expect(
      runtime.handleRequest(GENERATION_METHODS.clientRequest, {
        clientId: "c1",
        method: "throw.retiring",
      })
    ).rejects.toMatchObject({ code: STEWARD_RETRY_RETIRING_CODE });
    await expect(
      runtime.handleRequest(GENERATION_METHODS.clientRequest, {
        clientId: "c1",
        method: "throw.engine",
      })
    ).rejects.toMatchObject({ code: STEWARD_RETRY_RETIRING_CODE });

    await runtime.handleRequest(GENERATION_METHODS.retire, {
      successor: { id: "8", pid: 200, started: null },
    });
    expect(runtime.phase).toBe("retiring");
    runtime.forwardLine("ws-1", "draining line");
    expect(
      sent.some(
        (m) =>
          "method" in m &&
          m.method === STEWARD_NOTIFICATIONS.notify &&
          (m.params as { method?: string }).method === CLIENT_NOTIFICATIONS.line
      )
    ).toBe(true);
    await expect(
      runtime.handleRequest(GENERATION_METHODS.clientRequest, {
        clientId: "c1",
        method: "workspaces.list",
      })
    ).rejects.toMatchObject({ code: STEWARD_RETRY_RETIRING_CODE });

    ended.resolve();
    await runtime.finished;
  });

  it("retries peer.unhost on peer_timeout without false detach rollback and drops detached failing loads before pruning", async () => {
    const home = testHome({ providers: false });
    const rootA = join(home.path, "a");
    const rootB = join(home.path, "b");
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    const configA = join(rootA, "marbles.config.ts");
    const configB = join(rootB, "marbles.config.ts");
    writeFileSync(
      configA,
      'import { step } from "@foundry.sh/marbles";\nexport const ok = step("ok").do(() => 1);\n'
    );
    writeFileSync(configB, 'throw new Error("broken b");\n');

    const runtime = new GenerationRuntime(() => () => undefined);
    let peerCalls = 0;
    const origPeerCall = runtime.peerCall.bind(runtime);
    runtime.peerCall = async (...args) => {
      peerCalls += 1;
      if (peerCalls <= 2) {
        if (peerCalls === 2) {
          runtime.handleNotification(STEWARD_NOTIFICATIONS.peers, {
            peers: [],
          });
        }
        throw new RemoteError({
          code: PEER_TIMEOUT_CODE,
          message: "timed out",
        });
      }
      return args.length > 0 ? null : origPeerCall(...args);
    };
    const watcher = new SourceWatcher({
      ignoredRoots: [home.layout.marblesDir],
      runtime,
      selfScript: resolvePath(
        import.meta.dirname,
        "..",
        "..",
        "src",
        "process",
        "generation.ts"
      ),
      version: "0.0.0-test",
    });
    const coordinator = new WorkspaceCoordinator({
      machine: home.layout,
      runtime,
      watcher,
    });
    watcher.bind(coordinator);
    runtime.bind({
      coordinator,
      router: {
        handlePeerRequest: async () => null,
        routeClientCommand: async () => null,
      },
      watcher,
    });

    try {
      const hosted = await coordinator.open();
      const wsA = home.layout.workspace(rootA);
      const wsB = home.layout.workspace(rootB);
      await hosted.registry.touch(wsA, configA, { hosted: true });
      await hosted.registry.touch(wsB, configB, { hosted: true });

      // Unhost B mid-stage so load() must resolve B's ID before pruning it.
      const origStage = hosted.stageRegistered.bind(hosted);
      hosted.stageRegistered = async () => {
        const staged = await origStage();
        await hosted.registry.unhost(wsB.id);
        return staged;
      };
      const loaded = await runtime.handleRequest(GENERATION_METHODS.load, {
        replacing: true,
      });
      expect(loaded).toMatchObject({ ok: true });

      await runtime.handleRequest(GENERATION_METHODS.start, {
        peers: [{ id: "1", pid: process.pid, started: null }],
      });

      // Finding 1: detach queued behind an in-flight reload must NOT exclude host from retireHosts().
      const releaseReload = Promise.withResolvers<unknown>();
      runtime.requestSteward = () => releaseReload.promise;
      const reloading = coordinator.reload(wsA.id);
      const queuedDetach = coordinator.detach(wsA.id);
      expect(coordinator.isDetaching(wsA.id)).toBe(false);
      expect(
        coordinator.retireHosts({ id: "9", pid: process.pid, started: null })
      ).toHaveLength(1);
      releaseReload.resolve({ ok: true, pid: process.pid });
      await reloading;
      await queuedDetach;
      expect(peerCalls).toBe(2);
      expect((await hosted.registry.read(wsA.id))?.hosted).toBe(false);

      // Finding 2: legacy pre-upgrade steward timeout message is recognized as peer timeout.
      expect(
        isPeerTimeout(
          new RemoteError({
            code: "failed",
            message: "peer call peer.unhost to generation 1 timed out",
          })
        )
      ).toBe(true);

      // Finding 3: unhostPeer awaits in-flight unregister close even after map removal.
      const closeGate = Promise.withResolvers<boolean>();
      let closeSettled = false;
      hosted.unregister = () =>
        closeGate.promise.finally(() => {
          closeSettled = true;
        });
      const retryUnhost = coordinator.unhostPeer(wsA.id);
      await new Promise((r) => setTimeout(r, 15));
      expect(closeSettled).toBe(false);
      closeGate.resolve(true);
      await retryUnhost;
      expect(closeSettled).toBe(true);

      // Finding 4: dashboard.snapshot re-validates host after peer gather.
      let hostAlive = true;
      const staleSnapshot = vi.fn();
      const cmds = hostCommands({
        hostFor: async () => {
          if (!hostAlive) {
            throw new Error("workspace is detaching");
          }
          return { snapshot: staleSnapshot } as unknown as Awaited<
            ReturnType<WorkspaceCoordinator["hostFor"]>
          >;
        },
        snapshotLiveWork: async () => {
          hostAlive = false;
          return { activities: [], runs: [] };
        },
      });
      await expect(
        cmds["dashboard.snapshot"]({ workspace: wsA.id })
      ).rejects.toThrow("workspace is detaching");
      expect(staleSnapshot).not.toHaveBeenCalled();
    } finally {
      await coordinator.leave(true);
    }
  });

  it("keeps failed #start() out of active phase, passes cancel options in leave(true), isolates schedules() errors, and clears dirtyRoots on refused reload", async () => {
    const sent: Message[] = [];
    const watcherStart = vi.fn();
    const runtime = new GenerationRuntime(() => () => undefined);
    runtime.bind({
      coordinator: {
        escalateOrphanStop: () => undefined,
        leave: async () => undefined,
        load: async () => ({ ok: true }),
        recoverRuns: async () => undefined,
        retireHosts: () => [],
        start: async () => ({ error: "start failed", ok: false }),
      },
      router: {
        handlePeerRequest: async () => null,
        routeClientCommand: async () => null,
      },
      watcher: { start: watcherStart, stop: () => undefined },
    });
    let onMsg: ((m: Message) => void) | undefined;
    await runtime.connect(
      {
        close: () => undefined,
        onClose: () => undefined,
        onMessage: (h) => {
          onMsg = h;
        },
        send: (m) => {
          sent.push(m);
          if (
            "id" in m &&
            "method" in m &&
            m.method === DAEMON_METHODS.register
          ) {
            onMsg?.({ id: m.id, result: { id: "9" } });
          }
        },
      },
      "tok"
    );
    await runtime.handleRequest(GENERATION_METHODS.load, {});
    expect(runtime.phase).toBe("staged");
    const startResult = await runtime.handleRequest(
      GENERATION_METHODS.start,
      {}
    );
    expect(startResult).toEqual({ error: "start failed", ok: false });
    expect(runtime.phase).toBe("staged");
    expect(watcherStart).not.toHaveBeenCalled();
    expect(
      sent.some(
        (m) =>
          "method" in m &&
          m.method === STEWARD_NOTIFICATIONS.notify &&
          (m.params as { method?: string } | undefined)?.method ===
            CLIENT_NOTIFICATIONS.generation
      )
    ).toBe(false);

    const home = testHome({ providers: false });
    const proj = join(home.path, "proj");
    mkdirSync(proj, { recursive: true });
    const config = join(proj, "marbles.config.ts");
    writeFileSync(config, "export const x = 1;\n");

    const stopCalls: unknown[] = [];
    const watcher = new SourceWatcher({
      debounceMs: 10,
      ignoredRoots: [home.layout.marblesDir],
      runtime: {
        acceptingWork: true,
        forwardLine: () => undefined,
        phase: "active",
        requestSteward: async () => ({
          details: { loads: [{ error: "bad syntax", id: "ws-1", root: proj }] },
          error: "bad syntax",
          ok: false,
        }),
      },
      selfScript: resolvePath(
        import.meta.dirname,
        "..",
        "..",
        "src",
        "process",
        "generation.ts"
      ),
      version: "0.0.0-test",
    });
    const coordinator = new WorkspaceCoordinator({
      machine: home.layout,
      runtime,
      watcher,
    });
    watcher.bind(coordinator);

    const hosted = await coordinator.open();
    const summary = await coordinator.attach(config);
    const live = hosted.find(summary.id);
    if (live === undefined) {
      throw new Error("expected hosted workspace");
    }

    const originalStop = live.engine.stop.bind(live.engine);
    vi.spyOn(live.engine, "stop").mockImplementation((opts) => {
      stopCalls.push(opts);
      return originalStop(opts);
    });
    await coordinator.leave(true);
    expect(stopCalls[0]).toEqual({ cancel: true, graceMs: 5000 });

    const runtime2 = new GenerationRuntime(() => () => undefined);
    const watcher2 = new SourceWatcher({
      debounceMs: 10,
      ignoredRoots: [home.layout.marblesDir],
      runtime: {
        acceptingWork: true,
        forwardLine: () => undefined,
        phase: "active",
        requestSteward: async () => ({
          details: { loads: [{ error: "broken", id: summary.id, root: proj }] },
          error: "broken",
          ok: false,
        }),
      },
      selfScript: resolvePath(
        import.meta.dirname,
        "..",
        "..",
        "src",
        "process",
        "generation.ts"
      ),
      version: "0.0.0-test",
    });
    const coordinator2 = new WorkspaceCoordinator({
      machine: home.layout,
      runtime: runtime2,
      watcher: watcher2,
    });
    runtime2.bind({
      coordinator: coordinator2,
      router: {
        handlePeerRequest: async () => null,
        routeClientCommand: async () => null,
      },
      watcher: { start: () => undefined, stop: () => undefined },
    });
    watcher2.bind(coordinator2);
    const origStage = HostedWorkspaces.prototype.stageRegistered;
    const schedSpy = vi.fn().mockRejectedValueOnce(new Error("transient busy"));
    const runStarted2 = Promise.withResolvers<void>();
    const runSpy = vi.fn(async (signal: AbortSignal) => {
      runStarted2.resolve();
      if (!signal.aborted) {
        await new Promise<void>((r) =>
          signal.addEventListener("abort", () => r(), { once: true })
        );
      }
    });
    vi.spyOn(HostedWorkspaces.prototype, "stageRegistered").mockImplementation(
      async function (this: HostedWorkspaces) {
        const staged = await origStage.call(this);
        return {
          ...staged,
          start: async (ids?: ReadonlySet<string>) => {
            const loaded = await staged.start(ids);
            const h = this.find(summary.id);
            if (h !== undefined) {
              h.engine.schedules = schedSpy as typeof h.engine.schedules;
              h.run = runSpy;
            }
            return loaded;
          },
        };
      }
    );
    try {
      await runtime2.handleRequest(GENERATION_METHODS.load, {});
      await runtime2.handleRequest(GENERATION_METHODS.start, {});
      await runStarted2.promise;
      expect(schedSpy).toHaveBeenCalledTimes(1);
      expect(runSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
      await coordinator2.leave(true);
    }

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const record = { config, hosted: true, id: "ws-dirty", root: proj };
    const printCount = vi.spyOn(FileDigests.prototype, "of");
    let reloadCalls = 0;
    let refuse = true;
    const dirtyWatcher = new SourceWatcher({
      debounceMs: 10,
      ignoredRoots: [home.layout.marblesDir],
      installationPollMs: 60_000,
      runtime: {
        acceptingWork: true,
        forwardLine: () => undefined,
        phase: "active",
        requestSteward: async () => {
          reloadCalls += 1;
          return refuse
            ? {
                details: {
                  loads: [
                    { error: "syntax error", id: "ws-dirty", root: proj },
                  ],
                },
                error: "syntax error",
                ok: false,
              }
            : { id: "2", ok: true };
        },
      },
      selfScript: resolvePath(
        import.meta.dirname,
        "..",
        "..",
        "src",
        "process",
        "generation.ts"
      ),
      version: "0.0.0-test",
    });
    let refusedCount = 0;
    dirtyWatcher.bind({
      announceSourceChanged: () => undefined,
      applyRefusedLoad: () => {
        refusedCount += 1;
      },
      listHostedRecords: async () => [record],
    });
    dirtyWatcher.snapshotHosted([record]);
    dirtyWatcher.start();
    try {
      writeFileSync(config, "export const x = (\n");
      await vi.waitFor(() => expect(refusedCount).toBe(1), { timeout: 3000 });
      await new Promise((r) => setTimeout(r, 150));
      printCount.mockClear();
      await vi.advanceTimersByTimeAsync(15_000);
      await new Promise((r) => setTimeout(r, 30));
      expect(
        printCount,
        "refused reload does not keep re-hashing on every 5s poll"
      ).not.toHaveBeenCalled();

      refuse = false;
      writeFileSync(config, "export const x = 2;\n");
      await vi.waitFor(() => expect(reloadCalls).toBe(2), { timeout: 3000 });
    } finally {
      dirtyWatcher.stop();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  }, 30_000);
});
