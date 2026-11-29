import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTAINER_ENVIRONMENT_ID_LABEL,
  CONTAINER_ID_LABEL,
  CONTAINER_INSTANCE_LABEL,
  CONTAINER_MANAGED_BY_LABEL,
  CONTAINER_MANAGED_BY_VALUE,
  CONTAINER_SANDBOX_BASE_LABEL,
  CONTAINER_STORE_LABEL,
  type Container,
  type ContainerSpecInput,
  type Containers,
  containerRowSchema,
  containerSpecSchema,
  createContainers,
  isAbsoluteGuestPath,
  type Sandbox,
  sandboxEventSchema,
} from "@foundry/sandbox";
import { prepareSandboxProcess } from "@foundry/sandbox/node";
import type { ContainerStore } from "@foundry/sandbox/store";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { SqliteContainerStore } from "@foundry/sandbox/store/sqlite";
import {
  createFakeDriver,
  type FakeDriver,
  type FakeExecHandler,
} from "@foundry/sandbox/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { text } from "./helpers/containers";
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
  describe("container lifecycle", () => {
    let root: string;
    let store: RecordingStore;
    let lines: string[];
    let probes: string[];
    let runtime: FakeDriver;
    let containers: Containers;
    let own: string;
    let plain: Container;
    let web: Container;
    let mounted: Container;
    let kept: Container;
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

    const native = (id: string) =>
      runtime.handles.filter(
        (handle) => handle.spec.labels[CONTAINER_ID_LABEL] === id
      );

    beforeEach(async () => {
      root = await scratch();
      store = new RecordingStore(await open());
      lines = [];
      probes = [];
      runtime = createFakeDriver({
        connect: true,
        exec: reporting,
        inventory: { pageSize: 1 },
        pause: true,
        probePort: () => true,
        spawn: (argv) => hostProcess(argv),
      });
      containers = createContainers({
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

      own = await store.identity();
      plain = await containers.start({});
      web = await containers.start(webSpec);
      mounted = await containers.start({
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

      kept = await containers.start({
        image: BUN,
        lifetime: { whenReleased: "keep" },
      });
    });

    it("starts containers from the defaults, a spec of its own, mounts and a kept lifetime, and reads them back", async () => {
      expect(containers.capabilities, "capabilities").toMatchObject({
        listing: true,
        pause: true,
        reconnect: true,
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

      for (const event of store.writes.flatMap((write) => write.events ?? [])) {
        expect(sandboxEventSchema.parse(event), "event shape").toEqual(event);
      }
      expect(lines, "nothing reported").toEqual([]);
    });

    it("writes and reads files, runs commands, a shell, processes and services, and reaches ports and volumes", async () => {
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
      expect(await storage?.realpath("notes"), "realpath").toBe(
        "/home/app/notes"
      );
      await storage?.replaceFile(
        "notes/a.txt",
        new TextEncoder().encode("beta")
      );
      await storage?.writeFile("notes/c.txt", "gamma");
      expect(text(await storage?.readFile("notes/a.txt")), "replaced").toBe(
        "beta"
      );
      expect(
        text(await web.files.readFile("notes/c.txt")),
        "storage writes"
      ).toBe("gamma");
      await expect(
        storage?.readLink("notes/a.txt"),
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
        readiness: {
          kind: "http",
          path: "/health",
          port: 5173,
          timeoutMs: 1000,
        },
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

      for (const event of store.writes.flatMap((write) => write.events ?? [])) {
        expect(sandboxEventSchema.parse(event), "event shape").toEqual(event);
      }
      expect(lines, "nothing reported").toEqual([]);
    });

    it("shares a container between two opens, stops it at the last close, reopens and restarts it, and deletes one restarted while released", async () => {
      const second = await containers.open(web.id);
      expect(second.files, "a second handle shares the sandbox").toBe(
        web.files
      );
      await web.close();
      await web.close();
      expect(native(web.id)[0]?.removed, "kept while a handle is open").toBe(
        false
      );
      await second.close();
      expect(native(web.id)[0]?.removed, "removed at the last close").toBe(
        true
      );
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
      expect(
        reopened.row,
        "restarted again with the stored spec"
      ).toMatchObject({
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

      for (const event of store.writes.flatMap((write) => write.events ?? [])) {
        expect(sandboxEventSchema.parse(event), "event shape").toEqual(event);
      }
      expect(lines, "nothing reported").toEqual([]);
    });

    it("keeps a container on release, reconnects, pauses, resumes, stops and deletes it", async () => {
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

      await containers.delete(kept.id);
      expect(await containers.get(kept.id), "deleted").toBeNull();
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
      expect(lines, "nothing reported").toEqual([]);
    });

    it("lists by holder and status, then recovers on a new worker what a dead one left", async () => {
      await web.close();
      await plain.close();
      await containers.delete(plain.id);
      await kept.close();
      await containers.stop(kept.id);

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
      for (const event of store.writes.flatMap((write) => write.events ?? [])) {
        expect(sandboxEventSchema.parse(event), "event shape").toEqual(event);
      }

      await next.shutdown();
      await next.shutdown();
      await expect(next.start({}), "after shutdown").rejects.toThrow(
        "shut down"
      );
    });
  });
});

describe("container refusals", () => {
  it("refuses what a caller may not do, and changes nothing", async () => {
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

describe("container specs", () => {
  it("converts resources to VM units, rounding memory up, and stamps an id label no caller can forge", async () => {
    const runtime = createFakeDriver();
    const containers = createContainers({
      driver: runtime,
      instanceLabel: "units",
    });
    await containers.start({
      labels: { [CONTAINER_ENVIRONMENT_ID_LABEL]: "forged" },
      resources: { cpus: 1.5, memoryBytes: 512 * 1024 * 1024 + 1, pids: 256 },
    });
    expect(runtime.handles[0]?.spec, "units").toMatchObject({
      cpus: 2,
      memoryMib: 513,
      pidsLimit: 256,
    });
    expect(
      runtime.handles[0]?.spec.labels[CONTAINER_ENVIRONMENT_ID_LABEL],
      "not forged"
    ).toBe(runtime.handles[0]?.id);
    await containers.shutdown();
  });

  it("normalizes exact destinations and refuses any host that is not one", () => {
    expect(
      containerSpecSchema.parse({
        network: {
          destinations: [{ host: "API.OpenAI.com", ports: [443] }],
          mode: "allowlist",
        },
      }).network,
      "lowercased"
    ).toEqual({
      destinations: [{ host: "api.openai.com", ports: [443] }],
      mode: "allowlist",
    });
    for (const host of [
      "https://api.openai.com",
      "*.openai.com",
      "api.openai.com:443",
      "127.0.0.1",
      "api.openai.com/",
      "api.openai.com\u0000",
    ]) {
      expect(
        containerSpecSchema.safeParse({
          network: { destinations: [{ host }], mode: "allowlist" },
        }).success,
        host
      ).toBe(false);
    }
  });

  it("accepts OS-agnostic absolute guest paths, Windows drives included, and nothing that walks up", () => {
    expect(
      [
        "/workspace/src",
        "C:\\workspace\\src",
        "C:/workspace/src",
        "C:\\workspace\\..\\escape",
        "relative/path",
        "/a//b",
        "/a/\0",
      ].map(isAbsoluteGuestPath),
      "paths"
    ).toEqual([true, true, true, false, false, false, false]);
    expect(
      containerSpecSchema.parse({ workdir: "C:\\workspace" }).workdir,
      "a Windows workdir"
    ).toBe("C:\\workspace");
  });

  it("reads rows with any id and numeric timestamp the stores accept", () => {
    const row = {
      createdAt: 1.5,
      id: "",
      nativeId: undefined,
      spec: "{}",
      status: "starting",
      updatedAt: -1,
    } as const;
    expect(containerRowSchema.parse(row), "loose").toEqual(row);
    expect(
      containerRowSchema.safeParse({ ...row, createdAt: Number.NaN }).success,
      "NaN"
    ).toBe(true);
    expect(
      containerRowSchema.safeParse({ ...row, createdAt: "1" }).success,
      "text"
    ).toBe(false);
    expect(
      containerRowSchema.safeParse({ ...row, status: "hibernating" }).success,
      "unknown status"
    ).toBe(false);
  });
});

describe("services and watchers over time", () => {
  it("waits for readiness, gives up on time, settles exits, and stops polling when the container goes", async () => {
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
