import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storageChecks } from "@foundry/core/testing/storage";
import {
  CONTAINER_ENVIRONMENT_ID_LABEL,
  CONTAINER_ID_LABEL,
  CONTAINER_INSTANCE_LABEL,
  CONTAINER_MANAGED_BY_LABEL,
  CONTAINER_MANAGED_BY_VALUE,
  CONTAINER_SANDBOX_BASE_LABEL,
  CONTAINER_STORE_LABEL,
  type ContainerSpecInput,
  createContainers,
  normalizeSandboxPath,
  type Sandbox,
  SandboxError,
  sandboxEventSchema,
} from "@foundry/sandbox";
import { prepareSandboxProcess } from "@foundry/sandbox/node";
import type { ContainerStore } from "@foundry/sandbox/store";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { SqliteContainerStore } from "@foundry/sandbox/store/sqlite";
import {
  createCloudFakeDriver,
  createFakeDriver,
  type FakeExecHandler,
} from "@foundry/sandbox/testing";
import { describeContainerStore } from "@foundry/sandbox/testing/store";
import {
  createSandboxToolkit,
  createSandboxToolSchemas,
  type SandboxToolEvent,
} from "@foundry/sandbox/tools";
import { createVirtualSandbox } from "@foundry/sandbox/virtual";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeFetch } from "./helpers/fetch";
import { hostProcess } from "./helpers/host-process";
import { RecordingStore } from "./helpers/recording-store";
import { libsqlDatabases } from "./helpers/sqlite";

const memory = libsqlDatabases("memory");
const files = libsqlDatabases("file");

const STORES: [string, () => Promise<ContainerStore>][] = [
  ["memory", () => Promise.resolve(new MemoryContainerStore())],
  [
    "SQLite in memory",
    async () =>
      new SqliteContainerStore({ database: await memory.open(), scope: "s" }),
  ],
  [
    "SQLite on a file",
    async () =>
      new SqliteContainerStore({ database: await files.open(), scope: "s" }),
  ],
];

const MIB = 1024 * 1024;
const ALPINE = "docker.io/library/alpine:3";
const BUN = "docker.io/oven/bun:1";
const START = Date.parse("2026-11-29T00:00:00.000Z");
const NO_OPTIONS = {};

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true }))
  );
});

async function scratch(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sandbox-test-")));
  roots.push(root);
  return root;
}

function steppingClock(): () => number {
  let now = START;
  return () => {
    now += 1000;
    return now;
  };
}

const text = (bytes: Uint8Array | undefined): string =>
  new TextDecoder().decode(bytes);

const reporting: FakeExecHandler = (argv, options) => ({
  exitCode: argv[0] === "false" ? 1 : 0,
  stderr: "",
  stdout: JSON.stringify({
    argv,
    cwd: options.cwd,
    env: options.env,
    user: options.user ?? null,
  }),
});

const ran = async (
  sandbox: Sandbox,
  ...args: Parameters<Sandbox["commands"]["exec"]>
) => JSON.parse((await sandbox.commands.exec(...args)).stdout);

describe.each(STORES)("containers on the %s store", (_name, open) => {
  it("are started in every variant, used, shared, restarted, paused, released, recovered and removed", async () => {
    const root = await scratch();
    const store = new RecordingStore(await open());
    const lines: string[] = [];
    const probes: string[] = [];
    const runtime = createFakeDriver({
      connect: true,
      exec: reporting,
      inventory: { pageSize: 1 },
      pause: true,
      probePort: () => true,
      spawn: (argv) => hostProcess(argv),
    });
    const containers = createContainers({
      clock: steppingClock(),
      defaults: {
        env: { TZ: "UTC" },
        expose: [{ port: 8080 }],
        image: ALPINE,
        labels: { team: "core" },
        lifetime: { idleTimeoutMs: 60_000 },
        network: "open",
        pull: "never",
        resources: { cpus: 2 },
        workdir: "/srv",
      },
      driver: runtime,
      fetch: fakeFetch((input) => {
        probes.push(String(input));
        return Promise.resolve(new Response("ok"));
      }),
      holder: "worker-a",
      instanceLabel: "sweep",
      mountTargetRoot: "/mnt",
      report: (line) => lines.push(line),
      store,
    });
    const own = await store.identity();
    const native = (id: string) =>
      runtime.handles.filter(
        (handle) => handle.spec.labels[CONTAINER_ID_LABEL] === id
      );
    expect(containers.capabilities, "capabilities").toMatchObject({
      listing: true,
      pause: true,
      reconnect: true,
    });

    const webSpec: ContainerSpecInput = {
      expose: [{ port: 3000 }, { port: 5173, protocol: "ws" }],
      labels: { [CONTAINER_ENVIRONMENT_ID_LABEL]: "forged", tier: "web" },
      network: {
        destinations: [{ host: "API.Example.com" }],
        mode: "allowlist",
      },
      publicEnvironment: { NODE_ENV: "test", TZ: "Asia/Tokyo" },
      resources: { cpus: 3.2, memoryBytes: 512 * MIB + 1, pids: 64 },
      secrets: [{ hosts: ["api.example.com"], name: "TOKEN" }],
      workdir: "/home/app",
    };
    const plain = await containers.start({});
    const web = await containers.start(webSpec);
    const mounted = await containers.start({
      mounts: [
        {
          access: "read-only",
          id: "data",
          source: { kind: "host-directory", path: root },
          target: "/mnt/data",
        },
        {
          access: "read-write",
          id: "cache",
          source: { kind: "volume", name: "cache" },
          target: "/mnt/cache",
        },
      ],
    });
    const kept = await containers.start({
      image: BUN,
      lifetime: { whenReleased: "keep" },
    });

    expect(native(plain.id)[0]?.spec, "defaults fill an empty spec").toEqual({
      cpus: 2,
      env: { TZ: "UTC" },
      expose: [{ port: 8080 }],
      image: ALPINE,
      labels: {
        [CONTAINER_SANDBOX_BASE_LABEL]: "1",
        team: "core",
        [CONTAINER_MANAGED_BY_LABEL]: CONTAINER_MANAGED_BY_VALUE,
        [CONTAINER_INSTANCE_LABEL]: "sweep",
        [CONTAINER_ID_LABEL]: plain.id,
        [CONTAINER_STORE_LABEL]: own,
        [CONTAINER_ENVIRONMENT_ID_LABEL]: `${plain.id}-1`,
      },
      lifetime: { idleTimeoutMs: 60_000 },
      memoryMib: 1024,
      mounts: [],
      name: `${plain.id}-1`,
      network: "open",
      pull: "never",
      secrets: [],
      workdir: "/srv",
    });
    expect(
      native(web.id)[0]?.spec,
      "a spec of its own over the defaults"
    ).toMatchObject({
      cpus: 4,
      env: { NODE_ENV: "test", TZ: "Asia/Tokyo" },
      expose: [{ port: 3000 }, { port: 5173, protocol: "ws" }],
      labels: {
        [CONTAINER_ENVIRONMENT_ID_LABEL]: `${web.id}-1`,
        team: "core",
        tier: "web",
      },
      memoryMib: 513,
      network: {
        destinations: [{ host: "api.example.com" }],
        mode: "allowlist",
      },
      pidsLimit: 64,
      secrets: [{ hosts: ["api.example.com"], name: "TOKEN" }],
      workdir: "/home/app",
    });
    expect(native(mounted.id)[0]?.spec.mounts, "mounts").toEqual([
      {
        access: "read-only",
        id: "data",
        source: { kind: "host-directory", path: root },
        target: "/mnt/data",
      },
      {
        access: "read-write",
        id: "cache",
        source: { kind: "volume", name: "cache" },
        target: "/mnt/cache",
      },
    ]);
    expect(
      native(web.id)[0]?.directories,
      "workdir made before handover"
    ).toEqual(["/home/app"]);
    expect(web.row, "row after start").toMatchObject({
      createdAt: START + 1000 * 3,
      holder: "worker-a",
      id: web.id,
      nativeId: `${web.id}-1`,
      status: "running",
    });
    expect(JSON.parse(web.row.spec), "spec recorded as given").toMatchObject({
      network: { destinations: [{ host: "api.example.com" }] },
      workdir: "/home/app",
    });
    expect(await containers.get(web.id), "get").toEqual(web.row);
    expect(
      (await containers.list()).map((row) => row.id),
      "list"
    ).toEqual([plain.id, web.id, mounted.id, kept.id]);
    expect(plain.volumes, "no mounts, no volumes").toBeUndefined();
    expect(plain, "no native handle").not.toHaveProperty("native");

    await web.files.writeFile("notes/a.txt", "alpha");
    await web.files.copyIn({
      "/etc/motd": "banner",
      "notes/b.bin": new Uint8Array([0, 255]),
    });
    expect(
      text(await web.files.readFile("/home/app/notes/a.txt")),
      "read back"
    ).toBe("alpha");
    expect(text(await web.files.readFile("/etc/motd")), "copied in").toBe(
      "banner"
    );
    expect(await web.files.list("notes"), "one level").toEqual([
      { path: "/home/app/notes/a.txt", type: "file" },
      { path: "/home/app/notes/b.bin", type: "file" },
    ]);
    expect(
      (await web.files.list("/home", { recursive: true }))
        .map((entry) => entry.path)
        .sort(),
      "the whole tree"
    ).toEqual([
      "/home/app",
      "/home/app/notes",
      "/home/app/notes/a.txt",
      "/home/app/notes/b.bin",
    ]);
    expect(await web.files.copyOut("notes"), "copied out").toEqual({
      "/home/app/notes/a.txt": new TextEncoder().encode("alpha"),
      "/home/app/notes/b.bin": new Uint8Array([0, 255]),
    });
    expect(
      Object.keys(await web.files.copyOut("notes/a.txt")),
      "one file out"
    ).toEqual(["/home/app/notes/a.txt"]);
    await expect(
      web.files.copyOut("absent"),
      "nothing to copy out"
    ).rejects.toMatchObject({
      code: "invalid_contract",
    });
    expect(await web.files.isDirectory("notes"), "a directory").toBe(true);
    expect(await web.files.isDirectory("notes/a.txt"), "a file").toBe(false);
    await expect(
      web.files.writeFile("../escape", "x"),
      "traversal"
    ).rejects.toMatchObject({
      code: "invalid_contract",
    });

    const { storage } = web;
    expect(storage?.separator, "storage separator").toBe("/");
    expect(await storage?.lstat("notes/a.txt"), "lstat").toEqual({
      type: "file",
    });
    expect(await storage?.readDirectory("notes"), "readDirectory").toEqual([
      { name: "a.txt", type: "file" },
      { name: "b.bin", type: "file" },
    ]);
    expect(await storage?.realpath?.("notes"), "realpath").toBe(
      "/home/app/notes"
    );
    await storage?.replaceFile("notes/a.txt", new TextEncoder().encode("beta"));
    await storage?.writeFile("notes/c.txt", "gamma");
    expect(text(await storage?.readFile("notes/a.txt")), "replaced").toBe(
      "beta"
    );
    expect(
      text(await web.files.readFile("notes/c.txt")),
      "storage writes"
    ).toBe("gamma");
    await expect(
      storage?.readLink?.("notes/a.txt"),
      "not a link"
    ).rejects.toThrow();
    expect(web.files.lstat, "files carry storage").toBeTypeOf("function");

    expect(await ran(web, "echo hi"), "a shell line").toEqual({
      argv: ["sh", "-c", "echo hi"],
      cwd: "/home/app",
      env: { NODE_ENV: "test", TZ: "Asia/Tokyo" },
      user: null,
    });
    expect(
      await ran(web, ["ls", "-l"], {
        cwd: "notes",
        environment: { TZ: "UTC", X: "1" },
        user: "app",
      }),
      "argv with options"
    ).toEqual({
      argv: ["ls", "-l"],
      cwd: "/home/app/notes",
      env: { NODE_ENV: "test", TZ: "UTC", X: "1" },
      user: "app",
    });
    expect(
      await web.commands.exec(["false"]),
      "a failing command"
    ).toMatchObject({ exitCode: 1 });

    const shell = await web.shell?.open({
      command: "bash",
      cwd: "notes",
      environment: { X: "1" },
    });
    const chunks: string[] = [];
    const unsubscribe = shell?.onData((chunk) => chunks.push(chunk));
    shell?.write("ls\n");
    unsubscribe?.();
    shell?.write("ignored\n");
    await shell?.close();
    await shell?.close();
    expect(chunks, "the shell's stream").toEqual(["ls\n"]);
    expect(native(web.id)[0]?.commands.at(-1), "the shell ran").toEqual([
      "sh",
      "-c",
      "bash",
    ]);

    const started = await web.processes?.start(["serve"], { cwd: "notes" });
    expect(started?.status, "process running").toBe("running");
    await started?.terminate();
    expect(await started?.wait(), "process ended").toEqual({
      exitCode: 137,
      stderr: "",
      stdout: "",
    });
    expect(started?.status, "process terminated").toBe("terminated");
    await started?.kill?.();

    const piped = prepareSandboxProcess(async () => {
      const spawned = await web.processes?.spawn?.(["cat"]);
      if (spawned === undefined) {
        throw new Error("no spawn");
      }
      return spawned;
    });
    const output = Array.fromAsync(piped.stdout);
    piped.stderr.resume();
    piped.stdin.end("piped bytes");
    expect(
      Buffer.concat(await output).toString(),
      "piped through a real process"
    ).toBe("piped bytes");
    expect(await piped.exited, "piped exit").toEqual({ exitCode: 0 });

    const { services } = web;
    const program = await services?.start({
      argv: ["bun", "start"],
      environment: { PORT: "3000" },
      id: "program",
      readiness: { kind: "started" },
    });
    const api = await services?.start({
      argv: ["bun", "api"],
      id: "api",
      readiness: { kind: "tcp", port: 3000, timeoutMs: 1000 },
    });
    const site = await services?.start({
      argv: ["bun", "site"],
      id: "site",
      readiness: { kind: "http", path: "/health", port: 5173, timeoutMs: 1000 },
    });
    expect(
      [program?.status, api?.status, site?.status],
      "services ready"
    ).toEqual(["ready", "ready", "ready"]);
    expect(probes, "http readiness on the endpoint").toEqual([
      "ws://127.0.0.1:45173/health",
    ]);
    expect(
      (await services?.list())?.map((service) => service.id),
      "services listed"
    ).toEqual(["program", "api", "site"]);
    await services?.stop("api");
    expect(await api?.wait(), "a stopped service").toMatchObject({
      exitCode: 143,
      terminationRequested: true,
    });
    expect(api?.status, "service terminated").toBe("terminated");
    expect(
      (await services?.list())?.map((service) => service.id),
      "after stop"
    ).toEqual(["program", "site"]);

    expect(await web.ports?.endpoint(3000), "loopback endpoint").toEqual({
      access: "loopback",
      host: "127.0.0.1",
      port: 43_000,
      protocol: "http",
      url: "http://127.0.0.1:43000",
    });
    expect(await web.ports?.endpoint(9999), "unexposed port").toBeUndefined();

    expect(await mounted.volumes?.list(), "volumes").toEqual([
      { access: "read-only", id: "data", target: "/mnt/data" },
      { access: "read-write", id: "cache", target: "/mnt/cache" },
    ]);
    await mounted.volumes?.unmount("data");
    await mounted.volumes?.unmount("data");
    expect(await mounted.volumes?.list(), "after unmount").toEqual([
      { access: "read-write", id: "cache", target: "/mnt/cache" },
    ]);
    await expect(
      mounted.volumes?.unmount("elsewhere"),
      "a foreign mount"
    ).rejects.toThrow("does not belong");

    const second = await containers.open(web.id);
    expect(second.files, "a second handle shares the sandbox").toBe(web.files);
    await web.close();
    await web.close();
    expect(native(web.id)[0]?.removed, "kept while a handle is open").toBe(
      false
    );
    await second.close();
    expect(native(web.id)[0]?.removed, "removed at the last close").toBe(true);
    expect(
      (await containers.get(web.id))?.status,
      "stopped at the last close"
    ).toBe("stopped");
    await expect(
      web.commands.exec("true"),
      "a closed handle"
    ).rejects.toMatchObject({
      code: "invalid_transition",
    });

    const reopened = await containers.open(web.id);
    expect(reopened.row, "reopened under the next name").toMatchObject({
      nativeId: `${web.id}-2`,
      status: "running",
    });
    expect(reopened.files, "a new sandbox").not.toBe(web.files);
    await containers.restart(web.id, { ...webSpec, image: BUN });
    expect(
      native(web.id).map((handle) => [handle.spec.image, handle.removed]),
      "restarted live"
    ).toEqual([
      [ALPINE, true],
      [ALPINE, true],
      [BUN, false],
    ]);
    await containers.restart(web.id);
    expect(reopened.row, "restarted again with the stored spec").toMatchObject({
      nativeId: `${web.id}-4`,
      status: "running",
    });
    expect(native(web.id).at(-1)?.spec.image, "stored spec").toBe(BUN);
    await reopened.close();

    await plain.close();
    await containers.restart(plain.id, { image: BUN });
    expect(native(plain.id), "a detached restart boots nothing").toHaveLength(
      1
    );
    const replain = await containers.open(plain.id);
    expect(
      native(plain.id).at(-1)?.spec.image,
      "the next open boots the new spec"
    ).toBe(BUN);
    await replain.close();
    await containers.stop(plain.id);
    await containers.delete(plain.id);
    expect(await containers.get(plain.id), "deleted").toBeNull();
    expect(
      native(plain.id).every((handle) => handle.removed),
      "nothing left of it"
    ).toBe(true);

    await kept.close();
    const [keptNative] = native(kept.id);
    expect(
      [keptNative?.disconnected, keptNative?.removed],
      "kept on release"
    ).toEqual([true, false]);
    expect((await containers.get(kept.id))?.status, "kept running").toBe(
      "running"
    );
    const rejoined = await containers.open(kept.id);
    expect(native(kept.id), "reconnected, not rebooted").toHaveLength(1);
    expect(keptNative?.disconnected, "reconnected").toBe(false);
    await containers.pause(kept.id);
    expect(
      [keptNative?.paused, keptNative?.disconnected],
      "paused live"
    ).toEqual([true, true]);
    expect(
      (await containers.list({ status: "paused" })).map((row) => row.id),
      "paused rows"
    ).toEqual([kept.id]);
    await expect(
      rejoined.commands.exec("true"),
      "a paused handle"
    ).rejects.toMatchObject({
      code: "invalid_transition",
    });
    const resumed = await containers.resume(kept.id);
    expect([keptNative?.paused, resumed.row.status], "resumed").toEqual([
      false,
      "running",
    ]);
    await resumed.close();
    await containers.pause(kept.id);
    expect(keptNative?.nativeStatus, "paused detached").toBe("paused");
    const again = await containers.resume(kept.id);
    await again.close();
    await rejoined.close();
    await containers.stop(kept.id);
    expect([keptNative?.stopped, keptNative?.removed], "stopped").toEqual([
      true,
      true,
    ]);
    expect((await containers.get(kept.id))?.status, "stopped row").toBe(
      "stopped"
    );

    expect(
      (
        await containers.list({
          holder: "worker-a",
          status: ["running", "stopped"],
        })
      ).map((row) => row.status),
      "filtered list"
    ).toEqual(["stopped", "running", "stopped"]);
    expect(
      await containers.list({ holder: "worker-b" }),
      "another holder"
    ).toEqual([]);

    const orphaned = await containers.start({});
    await store.commit({ deleteContainers: [orphaned.id] });
    const next = createContainers({
      driver: runtime,
      holder: "worker-b",
      instanceLabel: "sweep",
      store,
    });
    const recovered = await next.recover((row) => row.holder === "worker-a");
    expect(
      recovered,
      "a restarted process recovers what the dead one left"
    ).toEqual({
      conflicts: [],
      kept: [],
      passedOver: [],
      removed: [web.id, mounted.id, kept.id],
      swept: [`${orphaned.id}-1`],
    });
    expect(await next.list(), "nothing left").toEqual([]);
    expect(
      runtime.handles.every((handle) => handle.removed),
      "every VM gone"
    ).toBe(true);
    expect(await next.sweep(), "nothing to sweep").toEqual([]);
    expect(lines, "nothing reported").toEqual([]);

    expect(
      store
        .events()
        .filter(([, id]) => id === kept.id)
        .map(([type]) => type),
      "events"
    ).toEqual([
      "sandbox.created",
      "sandbox.started",
      "sandbox.paused",
      "sandbox.resumed",
      "sandbox.paused",
      "sandbox.resumed",
      "sandbox.stopped",
      "sandbox.destroyed",
    ]);
    for (const event of store.writes.flatMap((write) => write.events ?? [])) {
      expect(sandboxEventSchema.parse(event), "event shape").toEqual(event);
    }

    await next.shutdown();
    await next.shutdown();
    await expect(next.start({}), "after shutdown").rejects.toThrow("shut down");
  });
});

const PORTABLE: [
  string,
  () => Promise<{ dispose: () => Promise<void>; sandbox: Sandbox }>,
][] = [
  [
    "virtual",
    () =>
      Promise.resolve({
        dispose: () => Promise.resolve(),
        sandbox: createVirtualSandbox({ environment: { GREETING: "hi" } }),
      }),
  ],
  [
    "container",
    async () => {
      const containers = createContainers({
        defaults: { env: { GREETING: "hi" } },
        driver: createFakeDriver({
          exec: (argv, options) => {
            const line = argv[0] === "sh" ? argv[2] : undefined;
            if (line === "printf '%s' \"$GREETING\"") {
              return {
                exitCode: 0,
                stderr: "",
                stdout: options.env.GREETING ?? "",
              };
            }
            if (line !== undefined) {
              return { exitCode: 0, stderr: "", stdout: "shell value" };
            }
            return { exitCode: 0, stderr: "", stdout: argv.slice(2).join(" ") };
          },
        }),
        instanceLabel: "portable",
      });
      const container = await containers.start({});
      return { dispose: () => containers.shutdown(), sandbox: container };
    },
  ],
];

describe.each(PORTABLE)("a %s sandbox", (_name, create) => {
  it("runs commands and keeps files the way every sandbox does", async () => {
    const { dispose, sandbox } = await create();
    const base = sandbox.workingDirectory;
    const binary = new Uint8Array([0, 1, 127, 255]);
    expect(
      await sandbox.commands.exec(["printf", "%s", "argv value"]),
      "argv"
    ).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "argv value",
    });
    expect(
      await sandbox.commands.exec("printf '%s' 'shell value'"),
      "shell"
    ).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "shell value",
    });
    expect(
      (await sandbox.commands.exec("printf '%s' \"$GREETING\"")).stdout,
      "environment"
    ).toBe("hi");
    await sandbox.files.writeFile("text.txt", "portable");
    await sandbox.files.copyIn({
      "tree/binary.dat": binary,
      "tree/nested/deep.txt": "deep",
    });
    expect(text(await sandbox.files.readFile("./text.txt")), "text").toBe(
      "portable"
    );
    expect(
      await sandbox.files.readFile(`${base}/tree/binary.dat`),
      "bytes"
    ).toEqual(binary);
    expect(await sandbox.files.copyOut("tree"), "copied out").toEqual({
      [`${base}/tree/binary.dat`]: binary,
      [`${base}/tree/nested/deep.txt`]: new TextEncoder().encode("deep"),
    });
    expect(new Set(await sandbox.files.list("tree")), "one level").toEqual(
      new Set([
        { path: `${base}/tree/binary.dat`, type: "file" },
        { path: `${base}/tree/nested`, type: "directory" },
      ])
    );
    expect(
      (await sandbox.files.list("tree", { recursive: true })).length,
      "the whole tree"
    ).toBe(3);
    expect(
      await sandbox.files.list("text.txt"),
      "a file lists nothing"
    ).toEqual([]);
    expect(
      await sandbox.files.list("absent"),
      "an absent path lists nothing"
    ).toEqual([]);
    expect(
      [
        await sandbox.files.isDirectory("tree"),
        await sandbox.files.isDirectory("text.txt"),
        await sandbox.files.isDirectory("absent"),
      ],
      "isDirectory"
    ).toEqual([true, false, false]);
    expect(normalizeSandboxPath("./tree//value", base), "normalized").toBe(
      `${base}/tree/value`
    );
    await expect(
      sandbox.files.writeFile("../../host.txt", "x"),
      "traversal"
    ).rejects.toMatchObject({
      code: "invalid_contract",
    });
    await expect(
      Promise.resolve().then(() => sandbox.files.readFile("")),
      "an empty path"
    ).rejects.toMatchObject({
      code: "invalid_contract",
    });
    await dispose();
  });
});

describe("the toolkit on a virtual sandbox", () => {
  it("reads, writes, edits, greps, globs, moves and runs, under guards and a path policy", async () => {
    const sandbox = createVirtualSandbox({
      files: {
        "README.md": "readme TODO\n",
        "src/a.ts": "let x = 1;\nlet x = 2;\n// TODO fix\n",
        "src/nested/b.ts": "export const b = 1;\n",
        "src/nested/c.txt": "c",
      },
    });
    const events: SandboxToolEvent[] = [];
    let now = 1000;
    const asked: [string, boolean][] = [];
    const toolkit = createSandboxToolkit(sandbox, {
      audit: { record: (event) => events.push(event) },
      limits: { maxCallsPerMinute: 100, maxOutputChars: 200 },
      now: () => now,
      resolvePath: (path, { create }) => {
        asked.push([path, create]);
        return Promise.resolve(
          path.replace("/workspace/link", "/workspace/src")
        );
      },
    });
    const { instructions, tools } = toolkit;
    const run = (name: keyof typeof tools, input: Record<string, unknown>) =>
      tools[name].execute(input, NO_OPTIONS);
    const grep = (input: Record<string, unknown>) =>
      run("grep", {
        case_insensitive: false,
        line_numbers: false,
        output_mode: "content",
        ...input,
      });

    expect(Object.keys(tools), "tool order").toEqual([
      "read",
      "write",
      "edit",
      "grep",
      "glob",
      "cd",
      "bash",
    ]);
    expect(instructions, "instructions").toBe(
      createSandboxToolSchemas().instructions
    );
    expect(await run("read", { file_path: "src/a.ts" }), "read").toBe(
      "     1\tlet x = 1;\n     2\tlet x = 2;\n     3\t// TODO fix\n     4\t"
    );
    expect(
      await run("read", { file_path: "src/a.ts", limit: 1, offset: 2 }),
      "paged"
    ).toBe("     2\tlet x = 2;");
    expect(
      await run("read", { file_path: "src/a.ts", offset: 99 }),
      "out of range"
    ).toBe("(no lines in range)");
    expect(
      await run("write", { content: "", file_path: "empty.txt" }),
      "write nothing"
    ).toBe("Wrote 0 bytes to /workspace/empty.txt");
    expect(await run("read", { file_path: "empty.txt" }), "read nothing").toBe(
      "(empty file)"
    );
    expect(
      await run("write", { content: "y", file_path: "link/one.txt" }),
      "write through the policy"
    ).toBe("Wrote 1 byte to /workspace/link/one.txt");
    expect(
      text(await sandbox.files.readFile("src/one.txt")),
      "written where the policy said"
    ).toBe("y");
    await expect(
      run("edit", {
        file_path: "src/a.ts",
        new_string: "const x",
        old_string: "let x",
      }),
      "ambiguous"
    ).rejects.toThrow("not unique");
    await expect(
      run("edit", { file_path: "src/a.ts", new_string: "x", old_string: "x" }),
      "identical"
    ).rejects.toThrow("identical");
    await expect(
      run("edit", {
        file_path: "src/a.ts",
        new_string: "x",
        old_string: "absent",
      }),
      "absent"
    ).rejects.toThrow("not found");
    expect(
      await run("edit", {
        file_path: "src/a.ts",
        new_string: "const x",
        old_string: "let x",
        replace_all: true,
      }),
      "replace all"
    ).toBe("Edited /workspace/src/a.ts (2 replacements).");
    expect(
      await run("edit", {
        file_path: "src/a.ts",
        new_string: "// DONE",
        old_string: "// TODO fix",
      }),
      "one edit"
    ).toBe("Edited /workspace/src/a.ts (1 replacement).");
    expect(await grep({ pattern: "TODO" }), "grep content").toBe(
      "/workspace/README.md:readme TODO"
    );
    expect(
      await grep({
        case_insensitive: true,
        output_mode: "files_with_matches",
        pattern: "todo",
      }),
      "grep files"
    ).toBe("/workspace/README.md");
    expect(
      await grep({ output_mode: "count", path: "src/nested", pattern: "b" }),
      "grep count"
    ).toBe("/workspace/src/nested/b.ts:1\n/workspace/src/nested/c.txt:0");
    expect(
      await grep({ glob: "*.ts", line_numbers: true, pattern: "const" }),
      "grep by glob"
    ).toBe(
      "/workspace/src/a.ts:1:const x = 1;\n/workspace/src/a.ts:2:const x = 2;\n/workspace/src/nested/b.ts:1:export const b = 1;"
    );
    expect(
      await grep({ glob: "*.rs", pattern: "const" }),
      "grep by glob, nothing"
    ).toBe("No matches found.");
    expect(await grep({ pattern: "absent" }), "no match").toBe(
      "No matches found."
    );
    await expect(grep({ pattern: "[" }), "grep failure").rejects.toThrow(
      "grep failed"
    );
    await expect(
      grep({ glob: "*.ts", path: "nowhere", pattern: "x" }),
      "find failure"
    ).rejects.toThrow("grep failed");
    expect(await run("glob", { pattern: "**/*.ts" }), "glob").toBe(
      "src/a.ts\nsrc/nested/b.ts"
    );
    expect(
      await run("glob", { path: "src", pattern: "*.ts" }),
      "glob in a directory"
    ).toBe("src/a.ts");
    expect(await run("glob", { pattern: "**/*.rs" }), "glob nothing").toBe(
      "No files found."
    );
    expect(
      await run("glob", { path: "/", pattern: "workspace/README.md" }),
      "glob from the root"
    ).toBe("README.md");
    await expect(
      run("cd", { path: "nowhere" }),
      "cd nowhere"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    expect(await run("cd", { path: "src/nested" }), "cd").toBe(
      "Working directory is now /workspace/src/nested (2 entries)."
    );
    expect(toolkit.workingDirectory, "moved").toBe("/workspace/src/nested");
    expect(
      await run("read", { file_path: "c.txt" }),
      "relative to the new directory"
    ).toBe("     1\tc");
    await expect(
      run("read", { file_path: "../a.ts" }),
      "only cd walks up"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    await sandbox.files.writeFile("/workspace/void/.keep", "");
    await sandbox.commands.exec("rm /workspace/void/.keep");
    expect(
      await run("cd", { path: "../../void" }),
      "cd up into an empty directory"
    ).toBe("Working directory is now /workspace/void (it is empty).");
    expect(
      await run("cd", { path: "/workspace/./src/.." }),
      "cd absolute"
    ).toContain("/workspace (");
    expect(await run("bash", { command: "pwd" }), "bash").toBe("/workspace");
    expect(await run("bash", { command: "true" }), "bash quiet").toBe(
      "(no output)"
    );
    expect(
      await run("bash", { command: "echo out; echo err >&2; exit 3" }),
      "bash result"
    ).toBe("out\n[stderr]\nerr\n[exit code 3]");
    expect(
      String(await run("bash", { command: "printf '%0300d' 0" })).length,
      "clipped"
    ).toBe(200);
    expect(
      await run("bash", { command: "echo fast", timeout: 1000 }),
      "bash timeout unused"
    ).toBe("fast");
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      tools.bash.execute(
        { command: "sleep 1" },
        { abortSignal: aborted.signal }
      ),
      "bash cancelled"
    ).rejects.toMatchObject({ code: "cancelled" });

    expect(asked.slice(0, 2), "the path policy sees resolved paths").toEqual([
      ["/workspace/src/a.ts", false],
      ["/workspace/src/a.ts", false],
    ]);
    expect(asked, "writes ask to create").toContainEqual([
      "/workspace/link/one.txt",
      true,
    ]);
    expect(
      events.find(
        (event) => event.tool === "cd" && event.outcome === "allowed"
      ),
      "cd records where it landed"
    ).toMatchObject({
      path: "/workspace/src/nested",
    });
    expect(
      events.find((event) => event.truncated === true),
      "clipped output recorded"
    ).toMatchObject({ tool: "bash" });
    expect(
      events
        .filter((event) => event.tool === "edit")
        .map((event) => event.outcome),
      "edit outcomes"
    ).toEqual(["failed", "failed", "failed", "allowed", "allowed"]);
    expect(
      events.find(
        (event) => event.tool === "read" && event.outcome === "refused"
      ),
      "a refusal"
    ).toMatchObject({
      reason: "invalid_contract",
    });

    expect(
      await sandbox.files.copyOut("README.md"),
      "one virtual file out"
    ).toEqual({
      "/workspace/README.md": new TextEncoder().encode("readme TODO\n"),
    });
    await sandbox.commands.exec("ln -s README.md link.md");
    expect(await sandbox.files.readLink("link.md"), "a virtual link").toBe(
      "README.md"
    );
    const policed = createSandboxToolkit(sandbox, {
      audit: { record: (event) => events.push(event) },
      resolvePath: (path) => {
        if (path.endsWith("secret")) {
          return Promise.reject(
            Object.assign(new Error("denied"), { reason: "policy" })
          );
        }
        if (path.endsWith("private")) {
          return Promise.reject(
            new SandboxError("provider_failed", "hidden", {
              details: { reason: "hidden" },
            })
          );
        }
        return Promise.resolve(path);
      },
    });
    await expect(
      policed.tools.read.execute({ file_path: "secret" }, NO_OPTIONS),
      "a host policy refusal"
    ).rejects.toThrow("denied");
    await expect(
      policed.tools.read.execute({ file_path: "private" }, NO_OPTIONS),
      "a refusal with details"
    ).rejects.toThrow("hidden");
    expect(
      events.slice(-2).map((event) => [event.outcome, event.reason]),
      "refusals keep their reasons"
    ).toEqual([
      ["refused", "policy"],
      ["refused", "hidden"],
    ]);
    expect(
      await policed.tools.bash.execute(
        { command: "echo both", timeout: 1000 },
        { abortSignal: new AbortController().signal }
      ),
      "a timeout and a caller's signal together"
    ).toBe("both");

    const limited = createSandboxToolkit(sandbox, {
      audit: {
        record: () => {
          throw new Error("audit sink down");
        },
      },
      limits: { maxCallsPerMinute: 1 },
      now: () => now,
      tools: ["read"],
    });
    expect(limited.instructions, "a fixed working directory").toContain(
      "the working directory `/workspace` unless"
    );
    expect(instructions, "cd moves it").toContain(
      "starts at `/workspace` and `cd` moves"
    );
    await limited.tools.read.execute({ file_path: "README.md" }, NO_OPTIONS);
    await expect(
      limited.tools.read.execute({ file_path: "README.md" }, NO_OPTIONS),
      "rate"
    ).rejects.toThrow("Rate limit reached");
    now += 61_000;
    expect(
      await limited.tools.read.execute({ file_path: "README.md" }, NO_OPTIONS),
      "the window rolls"
    ).toContain("readme");

    const schemas = createSandboxToolSchemas({ workingDirectory: "/srv" });
    expect(schemas.instructions, "schemas name the directory").toContain(
      "`/srv`"
    );
    for (const name of Object.keys(tools) as (keyof typeof tools)[]) {
      expect(schemas.tools[name], `${name} schema`).toEqual({
        description: tools[name].description,
        inputSchema: tools[name].inputSchema,
      });
    }
  });
});

describe("a virtual sandbox's storage", () => {
  for (const check of storageChecks) {
    it(check.name, async () => {
      const sandbox = createVirtualSandbox({
        files: { "kept.txt": "original", "nested/value.txt": "nested" },
      });
      await sandbox.bash.fs.mkdir("/workspace/empty");
      await sandbox.bash.fs.symlink("kept.txt", "/workspace/link");
      await check.run({
        failNextDirectoryRead() {
          vi.spyOn(sandbox.bash.fs, "lstat").mockRejectedValueOnce(
            new Error("entry inspection failed")
          );
        },
        failNextReplacement() {
          vi.spyOn(sandbox.bash.fs, "mv").mockRejectedValueOnce(
            new Error("rename failed")
          );
        },
        root: sandbox.workingDirectory,
        storage: sandbox.files,
      });
    });
  }

  it("is the same filesystem its commands change, and tells a watcher about every change", async () => {
    const sandbox = createVirtualSandbox({
      files: { "a.txt": "initial" },
      workingDirectory: "/work/./",
    });
    expect(sandbox.workingDirectory, "normalized working directory").toBe(
      "/work"
    );
    let changes = 0;
    const subscription = await sandbox.files.watch(
      "/work",
      () => {
        changes += 1;
      },
      () => undefined
    );
    await sandbox.bash.fs.chmod("/work/a.txt", 0o755);
    await sandbox.files.replaceFile(
      "a.txt",
      new TextEncoder().encode("updated")
    );
    expect(
      await sandbox.commands.exec("cat a.txt"),
      "commands see replaced bytes"
    ).toMatchObject({ stdout: "updated" });
    expect(
      (await sandbox.bash.fs.stat("/work/a.txt")).mode,
      "permissions kept"
    ).toBe(0o755);
    for (const command of [
      "echo changed > a.txt",
      "echo appended >> a.txt",
      "mkdir empty",
      "cp a.txt b.txt",
      "mv b.txt c.txt",
      "ln -s a.txt link.txt",
      "rm c.txt",
      "touch a.txt",
      "ln a.txt hard.txt",
    ]) {
      const before = changes;
      expect((await sandbox.commands.exec(command)).exitCode, command).toBe(0);
      expect(changes, `${command} observed`).toBeGreaterThan(before);
    }
    expect(await sandbox.files.list("."), "links listed").toContainEqual({
      path: "/work/link.txt",
      type: "symlink",
    });
    expect(
      await sandbox.files.copyOut("link.txt"),
      "a link copies out as nothing"
    ).toEqual({});
    expect(await sandbox.files.lstat("link.txt"), "lstat a link").toEqual({
      type: "symlink",
    });
    await expect(
      sandbox.files.replaceFile("link.txt", new Uint8Array()),
      "replace a link"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    await expect(
      sandbox.files.readFile("empty"),
      "read a directory"
    ).rejects.toMatchObject({ code: "provider_failed" });
    await subscription.close();
    const before = changes;
    await sandbox.commands.exec("echo stopped > a.txt");
    expect(changes, "unsubscribed").toBe(before);
    expect(
      await createVirtualSandbox().files.list("/workspace"),
      "another sandbox sees none of it"
    ).toEqual([]);
    expect(
      (await sandbox.commands.exec(["echo first; echo second"])).exitCode,
      "argv[0] is one name"
    ).toBe(127);
    expect(
      (await sandbox.commands.exec(["printf", "%s", "$HOME"])).stdout,
      "argv unexpanded"
    ).toBe("$HOME");
    expect(
      (await sandbox.commands.exec(["it's"])).stderr,
      "quoted name"
    ).toContain("it's");
    await expect(
      sandbox.commands.exec(["", "x"]),
      "an empty command"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    await expect(
      sandbox.commands.exec("  "),
      "a blank line"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      sandbox.commands.exec("echo hi", { signal: cancelled.signal }),
      "cancelled"
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(
      (
        await sandbox.commands.exec("pwd", {
          cwd: "empty",
          environment: { A: "1" },
        })
      ).stdout.trim(),
      "cwd"
    ).toBe("/work/empty");
    expect(
      () => createVirtualSandbox({ workingDirectory: "work" }),
      "a relative working directory"
    ).toThrow("must be absolute");
  });
});

describe("containers refusing", () => {
  it("refuse what a caller may not do, and change nothing", async () => {
    const root = await scratch();
    const runtime = createFakeDriver({
      capabilities: { lifetime: {}, secrets: false },
    });
    const containers = createContainers({
      driver: runtime,
      instanceLabel: "refusals",
      mountTargetRoot: "/mnt",
    });
    const bare = createContainers({
      driver: { ...createFakeDriver(), capabilities: undefined },
      instanceLabel: "bare",
    });
    const closed = createContainers({
      driver: createFakeDriver(),
      instanceLabel: "closed",
    });
    await closed.shutdown();
    const repeated = createContainers({
      defaults: { expose: [{ port: 3000 }, { port: 3000 }] },
      driver: createFakeDriver(),
      instanceLabel: "repeated",
    });
    const outOfRange = createContainers({
      defaults: { expose: [{ port: 70_000 }] },
      driver: createFakeDriver(),
      instanceLabel: "range",
    });
    const live = await containers.start({ expose: [{ port: 3000 }] });
    const stopped = await containers.start({});
    await stopped.close();
    const { services } = live;
    if (services === undefined) {
      throw new Error("expected services");
    }
    await services.start({
      argv: ["serve"],
      id: "taken",
      readiness: { kind: "started" },
    });
    const service =
      (input: Partial<Parameters<typeof services.start>[0]>) => () =>
        services.start({
          argv: ["serve"],
          id: "svc",
          readiness: { kind: "started" },
          ...input,
        });
    const before = await containers.list();

    const refusals: [string, () => Promise<unknown>, Record<string, string>][] =
      [
        [
          "an unknown id",
          () => containers.open("nowhere"),
          { code: "not_found" },
        ],
        [
          "an invalid spec",
          () => containers.start({ expose: [{ port: 3000 }, { port: 3000 }] }),
          { code: "invalid_contract" },
        ],
        [
          "an unknown spec field",
          () => containers.start({ gpu: true } as ContainerSpecInput),
          { code: "invalid_contract" },
        ],
        [
          "a public environment secret",
          () => containers.start({ publicEnvironment: { API_KEY: "x" } }),
          { code: "invalid_contract" },
        ],
        [
          "a relative workdir",
          () => containers.start({ workdir: "srv" }),
          { code: "invalid_contract" },
        ],
        [
          "a mount outside the target root",
          () =>
            containers.start({
              mounts: [
                {
                  access: "read-only",
                  id: "data",
                  source: { kind: "host-directory", path: root },
                  target: "/elsewhere",
                },
              ],
            }),
          { code: "invalid_contract" },
        ],
        [
          "repeated mount targets",
          () =>
            containers.start({
              mounts: [
                {
                  access: "read-only",
                  id: "a",
                  source: { kind: "volume", name: "a" },
                  target: "/mnt/a",
                },
                {
                  access: "read-only",
                  id: "b",
                  source: { kind: "volume", name: "b" },
                  target: "/mnt/a",
                },
              ],
            }),
          { code: "invalid_contract" },
        ],
        [
          "secrets the driver cannot bind",
          () =>
            containers.start({
              secrets: [{ hosts: ["api.example.com"], name: "T" }],
            }),
          { code: "unsupported" },
        ],
        [
          "a TTL the driver cannot enforce",
          () => containers.start({ lifetime: { ttlMs: 1 } }),
          { code: "unsupported" },
        ],
        [
          "an idle timeout the driver cannot enforce",
          () => containers.start({ lifetime: { idleTimeoutMs: 1 } }),
          { code: "unsupported" },
        ],
        [
          "an endpoint access the driver lacks",
          () => containers.start({ expose: [{ access: "public", port: 80 }] }),
          { code: "unsupported" },
        ],
        [
          "any network on a driver declaring none",
          () => bare.start({}),
          { code: "unsupported" },
        ],
        [
          "a mount kind the driver lacks",
          () =>
            bare.start({
              mounts: [
                {
                  access: "read-only",
                  id: "v",
                  source: { kind: "volume", name: "v" },
                  target: "/v",
                },
              ],
              network: "none" as const,
            }),
          { code: "unsupported" },
        ],
        [
          "deleting a live container",
          () => containers.delete(live.id),
          { code: "invalid_transition" },
        ],
        [
          "stopping a live container",
          () => containers.stop(live.id),
          { code: "invalid_transition" },
        ],
        [
          "deleting an unknown id",
          () => containers.delete("nowhere"),
          { code: "not_found" },
        ],
        [
          "resuming a running container",
          () => containers.resume(live.id),
          { code: "unsupported" },
        ],
        [
          "pausing on a driver that cannot",
          () => containers.pause(live.id),
          { code: "unsupported" },
        ],
        [
          "a service with a bad id",
          service({ id: "Bad Id" }),
          { code: "invalid_contract" },
        ],
        [
          "a service with an empty argument",
          service({ argv: ["serve", ""] }),
          { code: "invalid_contract" },
        ],
        [
          "a service with too many arguments",
          service({
            argv: ["serve", ...Array.from({ length: 256 }, () => "x")],
          }),
          { code: "invalid_contract" },
        ],
        [
          "a service with too long a grace",
          service({ terminationGraceMs: 30_001 }),
          { code: "invalid_contract" },
        ],
        [
          "a service with a bad environment name",
          service({ environment: { "1X": "y" } }),
          { code: "invalid_contract" },
        ],
        [
          "a service with unbounded readiness",
          service({ readiness: { kind: "tcp", port: 3000, timeoutMs: 0 } }),
          { code: "invalid_contract" },
        ],
        [
          "a service with too fast a poll",
          service({
            readiness: {
              intervalMs: 1,
              kind: "http",
              port: 3000,
              timeoutMs: 10,
            },
          }),
          { code: "invalid_contract" },
        ],
        [
          "a service id already taken",
          service({ id: "taken" }),
          { code: "invalid_contract" },
        ],
        [
          "a readiness port not exposed",
          service({ readiness: { kind: "tcp", port: 9999, timeoutMs: 10 } }),
          { code: "invalid_contract" },
        ],
        [
          "TCP readiness the driver cannot probe",
          service({ readiness: { kind: "tcp", port: 3000, timeoutMs: 10 } }),
          { code: "unsupported" },
        ],
        [
          "stopping an unknown service",
          () => services.stop("nowhere"),
          { code: "invalid_contract" },
        ],
        [
          "opening after shutdown",
          () => closed.open("x"),
          { code: "invalid_transition" },
        ],
        [
          "default ports repeated",
          () => repeated.start({}),
          { code: "invalid_contract" },
        ],
        [
          "a default port out of range",
          () => outOfRange.start({}),
          { code: "invalid_contract" },
        ],
        [
          "starting after shutdown",
          () => closed.start({}),
          { code: "invalid_transition" },
        ],
        [
          "sweeping after shutdown",
          () => closed.sweep(),
          { code: "invalid_transition" },
        ],
        [
          "recovering after shutdown",
          () => closed.recover(() => true),
          { code: "invalid_transition" },
        ],
      ];
    for (const [label, attempt, expected] of refusals) {
      await expect(
        Promise.resolve().then(attempt),
        label
      ).rejects.toMatchObject(expected);
    }
    expect(
      (await containers.list()).slice(before.length).map((row) => row.status),
      "a refused capability leaves a failed row"
    ).toEqual(["failed", "failed", "failed", "failed", "failed"]);
    expect(runtime.handles, "no VM booted for a refusal").toHaveLength(2);
    expect(
      (await services.list()).map((each) => each.id),
      "only the first service"
    ).toEqual(["taken"]);
    await containers.shutdown();
  });
});

describe("containers on a cloud driver", () => {
  it("are handed between stateless workers, reached through private endpoints, and cleaned up without an inventory", async () => {
    const store = new RecordingStore(new MemoryContainerStore());
    const failStop: string[] = [];
    const failRemove: string[] = [];
    const driver = createCloudFakeDriver({
      inventory: { failRemove, failStop },
    });
    const requests: { headers: unknown; redirect: unknown; url: string }[] = [];
    const fetch = fakeFetch((input, init) => {
      requests.push({
        headers: init?.headers,
        redirect: init?.redirect,
        url: String(input),
      });
      return Promise.resolve(new Response("ok"));
    });
    const worker = (holder: string) =>
      createContainers({
        driver,
        fetch,
        holder,
        instanceLabel: "cloud",
        store,
      });
    const a = worker("worker-a");
    expect(a.capabilities, "declared capabilities").toMatchObject({
      listing: false,
      mounts: ["volume"],
    });

    const first = await a.start({
      expose: [
        { access: "private", port: 3000, protocol: "https" },
        { access: "public", port: 80, protocol: "http" },
      ],
      image: "ghcr.io/foundry/agent:v1",
      lifetime: {
        idleTimeoutMs: 300_000,
        ttlMs: 3_600_000,
        whenReleased: "keep",
      },
      network: "internet",
      secrets: [{ hosts: ["api.anthropic.com"], name: "ANTHROPIC_API_KEY" }],
    });
    expect(first.row.nativeId, "the driver's own resource name").toBe("sbx-1");
    expect(
      [first.shell, first.storage, first.processes?.spawn],
      "facets the driver lacks"
    ).toEqual([undefined, undefined, undefined]);
    await first.files.writeFile("hello.txt", "persisted in cloud");
    await first.close();
    expect(
      [driver.handles[0]?.disconnected, driver.handles[0]?.removed],
      "released, kept"
    ).toEqual([true, false]);
    await a.shutdown();

    const b = worker("worker-b");
    const writes = store.writes.length;
    const second = await b.open(first.id);
    expect(driver.handles, "reconnected, not recreated").toHaveLength(1);
    expect((await b.get(first.id))?.holder, "claimed by the new worker").toBe(
      "worker-b"
    );
    expect(
      store.writes.slice(writes).flatMap((write) => write.events ?? []),
      "no second start"
    ).toEqual([]);
    expect(
      text(await second.files.readFile("hello.txt")),
      "its files survived"
    ).toBe("persisted in cloud");
    expect(
      await second.ports?.endpoint(3000),
      "a private endpoint carries its credential"
    ).toEqual({
      access: "private",
      headers: { authorization: "Bearer token-sbx-1" },
      protocol: "https",
      url: "https://3000-sbx-1.cloud.sandbox.test",
    });
    expect(
      await second.ports?.endpoint(80),
      "a public endpoint carries none"
    ).toEqual({
      access: "public",
      protocol: "http",
      url: "http://80-sbx-1.cloud.sandbox.test",
    });
    const web = await second.services?.start({
      argv: ["bun", "server.ts"],
      id: "web",
      readiness: {
        intervalMs: 10,
        kind: "http",
        path: "/healthz",
        port: 3000,
        timeoutMs: 1000,
      },
    });
    expect(web?.status, "ready over HTTP").toBe("ready");
    expect(
      requests,
      "the probe stays on the endpoint's origin with its headers"
    ).toEqual([
      {
        headers: { authorization: "Bearer token-sbx-1" },
        redirect: "manual",
        url: "https://3000-sbx-1.cloud.sandbox.test/healthz",
      },
    ]);

    await b.pause(first.id);
    expect(
      (await b.list({ status: "paused" })).map((row) => row.id),
      "paused"
    ).toEqual([first.id]);
    const resumed = await b.resume(first.id);
    expect(
      [resumed.row.status, driver.handles.length],
      "resumed in place"
    ).toEqual(["running", 1]);
    await resumed.close();
    await second.close();

    await b.restart(first.id, {
      image: "ghcr.io/foundry/agent:v2",
      lifetime: { whenReleased: "keep" },
    });
    expect(
      (await b.get(first.id))?.status,
      "a changed spec marks it for replacement"
    ).toBe("restarting");
    const replaced = await b.open(first.id);
    expect(
      driver.handles.map((handle) => [
        handle.id,
        handle.spec.image,
        handle.removed,
      ]),
      "replaced on open"
    ).toEqual([
      ["sbx-1", "ghcr.io/foundry/agent:v1", true],
      ["sbx-2", "ghcr.io/foundry/agent:v2", false],
    ]);
    await replaced.close();

    failStop.push("sbx-2");
    failRemove.push("sbx-2");
    await expect(
      b.stop(first.id),
      "a resource that will not go"
    ).rejects.toMatchObject({ code: "provider_failed" });
    await expect(b.sweep(), "still stuck").rejects.toThrow(
      "could not remove sbx-2"
    );
    failStop.length = 0;
    failRemove.length = 0;
    expect(await b.sweep(), "swept once it goes").toEqual(["sbx-2"]);
    await b.stop(first.id);
    await b.delete(first.id);
    const extra = await b.start({ lifetime: { whenReleased: "keep" } });
    await extra.close();
    await b.stop(extra.id);
    expect(
      [driver.handles.at(-1)?.removed, (await b.get(extra.id))?.status],
      "a kept resource stopped directly"
    ).toEqual([true, "stopped"]);
    await b.delete(extra.id);
    expect(await b.list(), "gone").toEqual([]);
    expect(
      driver.handles.every((handle) => handle.removed),
      "every resource removed"
    ).toBe(true);
    await b.shutdown();
  });
});

describe("services and watchers over time", () => {
  it("wait for readiness, give up on time, settle exits, and stop polling when the container goes", async () => {
    vi.useFakeTimers();
    let listening = false;
    const containers = createContainers({
      driver: createFakeDriver({ probePort: () => listening }),
      fetch: fakeFetch(() => Promise.reject(new Error("connection refused"))),
      instanceLabel: "clock",
    });
    const container = await containers.start({ expose: [{ port: 3000 }] });
    const { services } = container;
    if (services === undefined) {
      throw new Error("expected services");
    }

    const slow = services.start({
      argv: ["serve"],
      id: "slow",
      readiness: { intervalMs: 100, kind: "tcp", port: 3000, timeoutMs: 1000 },
    });
    await vi.advanceTimersByTimeAsync(250);
    expect((await services.list())[0]?.status, "still starting").toBe(
      "starting"
    );
    listening = true;
    await vi.advanceTimersByTimeAsync(100);
    const ready = await slow;
    expect(
      [ready.status, typeof ready.readyAt],
      "ready once it listens"
    ).toEqual(["ready", "number"]);

    const late = services.start({
      argv: ["serve"],
      id: "late",
      readiness: { kind: "http", port: 3000, timeoutMs: 300 },
      terminationGraceMs: 0,
    });
    const refused = expect(late, "never ready").rejects.toThrow(
      "did not become ready before timeout"
    );
    await vi.advanceTimersByTimeAsync(1000);
    await refused;
    expect(
      (await services.list()).map((each) => each.id),
      "a service that never came up is forgotten"
    ).toEqual(["slow"]);

    let changes = 0;
    await container.files.watch?.(
      ".",
      () => {
        changes += 1;
      },
      () => undefined
    );
    const closed = await container.files.watch?.(
      ".",
      () => {
        changes += 100;
      },
      () => undefined
    );
    await closed?.close();
    await vi.advanceTimersByTimeAsync(2000);
    expect(changes, "guest storage is polled").toBe(2);
    await container.close();
    await vi.advanceTimersByTimeAsync(5000);
    expect(changes, "polling ends with the container").toBe(2);

    const settling = createContainers({
      driver: createFakeDriver({
        process: (argv) => {
          if (argv[0] === "lost") {
            throw new Error("exec session ended without exit event");
          }
          return argv[0] === "crash"
            ? { exitCode: 1, stderr: "boom", stdout: "" }
            : new Promise<never>(() => undefined);
        },
      }),
      instanceLabel: "settling",
    });
    const host = await settling.start({ expose: [{ port: 3000 }] });
    const crashing = host.services?.start({
      argv: ["crash"],
      id: "crash",
      readiness: { kind: "http", port: 3000, timeoutMs: 1000 },
    });
    const exited = expect(crashing, "exits before readiness").rejects.toThrow(
      "exited before readiness"
    );
    await vi.advanceTimersByTimeAsync(10);
    await exited;
    const lost = await host.services?.start({
      argv: ["lost"],
      id: "lost",
      readiness: { kind: "started" },
    });
    expect(
      await lost?.wait(),
      "a lost session settles as killed"
    ).toMatchObject({
      exitCode: 137,
      terminationRequested: false,
    });
    expect(lost?.status, "lost").toBe("exited");
    expect(
      await lost?.terminate(),
      "terminating a settled service"
    ).toMatchObject({ exitCode: 137 });
    const done = await host.services?.start({
      argv: ["crash"],
      id: "done",
      readiness: { kind: "started" },
    });
    expect(await done?.wait(), "output kept apart from control").toMatchObject({
      exitCode: 1,
      stderr: "boom",
      terminationRequested: false,
    });
    const quick = await host.processes?.start(["crash"]);
    expect(
      [await quick?.wait(), quick?.status],
      "a process that exits"
    ).toEqual([{ exitCode: 1, stderr: "boom", stdout: "" }, "exited"]);
    await quick?.terminate();
    await settling.shutdown();
    await containers.shutdown();
  });
});

describeContainerStore(
  "memory",
  () => {
    const stores = new Map<string, ContainerStore>();
    return (scope) => {
      const store = stores.get(scope) ?? new MemoryContainerStore();
      stores.set(scope, store);
      return store;
    };
  },
  { hooked: false }
);

for (const location of ["memory", "file"] as const) {
  const databases = libsqlDatabases(location);
  describeContainerStore(
    `SQLite on libSQL (${location})`,
    async () => {
      const database = await databases.open();
      return (scope) => new SqliteContainerStore({ database, scope });
    },
    {
      hooked: true,
      recording: async () => {
        const database = await databases.open();
        await database.run(
          sql`CREATE TABLE "recorded_events" ("seq" integer PRIMARY KEY AUTOINCREMENT, "payload" text NOT NULL)`
        );
        let failNext = false;
        const stores = new Map<string, ContainerStore>();
        return {
          failNextCommit: () => {
            failNext = true;
          },
          recorded: async () =>
            (
              await database.all<{ payload: string }>(
                sql`SELECT "payload" FROM "recorded_events" ORDER BY "seq"`
              )
            ).map((row) => JSON.parse(row.payload)),
          stores: (scope) => {
            const store =
              stores.get(scope) ??
              new SqliteContainerStore({
                database,
                onCommit: async (transaction, write) => {
                  for (const event of write.events ?? []) {
                    await transaction.run(
                      sql`INSERT INTO "recorded_events" ("payload") VALUES (${JSON.stringify(event)})`
                    );
                  }
                  if (failNext) {
                    failNext = false;
                    throw new Error("host refused the commit");
                  }
                },
                scope,
              });
            stores.set(scope, store);
            return store;
          },
        };
      },
    }
  );
}
