import { execFileSync } from "node:child_process";
import type { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { storageChecks } from "@foundry/core/testing";
import { tempDir } from "@foundry/lib/testing";
import {
  type Container,
  type ContainerSpecInput,
  createContainers,
} from "@foundry/sandbox";
import {
  prepareSandboxProcess,
  resolveHostMountSpecs,
} from "@foundry/sandbox/node";
import { createMicrosandboxDriver } from "@foundry/sandbox/providers/microsandbox";
import { createSandboxToolkit } from "@foundry/sandbox/tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runtime, sdk } = await vi.hoisted(async () =>
  (await import("./helpers/fake-microsandbox")).createFakeMicrosandbox()
);

vi.mock("microsandbox", () => sdk);

const MIB = 1024 * 1024;
const servers: Server[] = [];

beforeEach(() => runtime.reset());
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise((resolve) => server.close(resolve)))
  );
});

const scratch = () => tempDir("microsandbox-", { realpath: true });

async function booted(
  input: ContainerSpecInput = {},
  allowedMountRoots: string[] = []
) {
  const root = await scratch();
  const workdir = join(root, "guest");
  const containers = createContainers({
    defaults: { workdir },
    driver: createMicrosandboxDriver({
      allowedMountRoots: [root, ...allowedMountRoots],
    }),
    instanceLabel: "microsandbox",
    report: () => undefined,
  });
  const container = await containers.start(input);
  const vm = runtime.vms.get(container.row.nativeId ?? "");
  if (vm === undefined) {
    throw new Error("expected a booted VM");
  }
  return { container, containers, root, vm, workdir };
}

const text = (bytes: Uint8Array | undefined): string =>
  new TextDecoder().decode(bytes);

function listen(port: number): Promise<void> {
  const server = createServer((socket) => socket.end());
  servers.push(server);
  return new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
}

function piped(container: Container, argv: string[], signal?: AbortSignal) {
  return prepareSandboxProcess(async () => {
    const spawned = await container.processes?.spawn?.(
      argv,
      signal === undefined ? {} : { signal }
    );
    if (spawned === undefined) {
      throw new Error("no spawn");
    }
    return spawned;
  });
}

describe("the MicroSandbox driver", () => {
  it("checks its supported 0.8.x runtime range and installs once", async () => {
    const driver = createMicrosandboxDriver();
    for (const version of ["0.8.4", "0.8.5"]) {
      runtime.version = version;
      expect(await driver.isInstalled?.(), `runtime ${version}`).toBe(true);
    }
    for (const version of [
      null,
      "0.6.18",
      "0.7.16",
      "0.8.3",
      "0.9.0-rc.1",
      "0.9.0",
    ]) {
      runtime.version = version;
      expect(await driver.isInstalled?.(), `runtime ${String(version)}`).toBe(
        false
      );
    }
    runtime.installed = false;
    runtime.version = "0.8.4";
    expect(await driver.isInstalled?.(), "no runtime at all").toBe(false);
    runtime.installFails = true;
    await expect(driver.install?.(), "a failed download").rejects.toThrow(
      "download failed"
    );
    runtime.installFails = false;
    await Promise.all([driver.install?.(), driver.install?.()]);
    expect(runtime.installs, "retried, then installed once").toEqual([
      [{}, { force: true }],
      [{}, { force: true }],
    ]);
    expect(
      driver.manualRemovalHint?.("vm-1"),
      "names the msb command"
    ).toContain("msb rm -f vm-1");
  });

  it("boots a VM to the spec, runs real processes in it, moves files, and removes it", async () => {
    const extra = await scratch();
    await mkdir(join(extra, "tools"));
    const { container, containers, root, vm, workdir } = await booted(
      {
        expose: [{ port: 3000 }, { port: 5173, protocol: "ws" }],
        image: "docker.io/oven/bun:1",
        labels: { tier: "web" },
        lifetime: { whenReleased: "keep" },
        mounts: [
          {
            access: "read-only",
            id: "data",
            source: { kind: "host-directory", path: `${extra}/./` },
            target: "/mnt/data",
          },
          {
            access: "read-write",
            executable: true,
            id: "tools",
            source: { kind: "host-directory", path: join(extra, "tools") },
            target: "/mnt/tools",
          },
        ],
        network: {
          destinations: [
            { host: "api.example.com" },
            { host: "git.example.com", ports: [22, 443] },
          ],
          mode: "allowlist",
        },
        publicEnvironment: { NODE_ENV: "test" },
        resources: { cpus: 2, memoryBytes: 256 * MIB, pids: 128 },
      },
      [extra]
    );
    expect(vm.config, "the VM's configuration").toMatchObject({
      cpus: [2],
      detached: [true],
      envs: [{ NODE_ENV: "test" }],
      ephemeral: [true],
      image: ["docker.io/oven/bun:1"],
      memory: [256],
      pullPolicy: ["if-missing"],
      quietLogs: [],
      rlimit: ["nproc", 128],
    });
    expect(vm.labels, "labels").toMatchObject({ tier: "web" });
    expect(vm.mounts, "hardened mounts").toEqual([
      {
        flags: [
          `bind:${extra}`,
          "nosuid",
          "nodev",
          "statVirtualization:relaxed",
          "hostPermissions:private",
          "noexec",
          "readonly",
        ],
        target: "/mnt/data",
      },
      {
        flags: [
          `bind:${join(extra, "tools")}`,
          "nosuid",
          "nodev",
          "statVirtualization:relaxed",
          "hostPermissions:private",
        ],
        target: "/mnt/tools",
      },
    ]);
    expect(vm.network.policy?.[0], "egress only to the allowlist").toEqual({
      defaultEgress: "deny",
      defaultIngress: "allow",
      rules: [
        {
          action: "allow",
          destination: { domain: "api.example.com", kind: "domain" },
          direction: "egress",
          ports: [{ end: 443, start: 443 }],
          protocols: ["tcp"],
        },
        {
          action: "allow",
          destination: { domain: "git.example.com", kind: "domain" },
          direction: "egress",
          ports: [
            { end: 22, start: 22 },
            { end: 443, start: 443 },
          ],
          protocols: ["tcp"],
        },
      ],
    });
    expect(
      [
        vm.network.strict,
        vm.network.interceptedPorts,
        vm.network.verifyUpstream,
      ],
      "TLS interception"
    ).toEqual([[true], [[443, 22]], [true]]);
    const endpoint = await container.ports?.endpoint(3000);
    const binds = vm.network["all:portBind"] as [string, number, number][];
    expect(
      binds.map(([host, , guest]) => [host, guest]),
      "ports bound to loopback"
    ).toEqual([
      ["127.0.0.1", 3000],
      ["127.0.0.1", 5173],
    ]);
    expect(endpoint, "a loopback endpoint").toEqual({
      access: "loopback",
      host: "127.0.0.1",
      port: binds[0]?.[1],
      protocol: "http",
      url: `http://127.0.0.1:${binds[0]?.[1]}`,
    });
    expect((await container.ports?.endpoint(5173))?.protocol, "protocol").toBe(
      "ws"
    );
    expect(
      await container.ports?.endpoint(9999),
      "not exposed"
    ).toBeUndefined();

    expect(
      await container.commands.exec([
        "sh",
        "-c",
        "printf out; printf err >&2; exit 3",
      ]),
      "a real process"
    ).toEqual({
      exitCode: 3,
      stderr: "err",
      stdout: "out",
    });
    expect(
      (await container.commands.exec("pwd")).stdout.trim(),
      "runs in the workdir"
    ).toBe(workdir);
    expect(
      (
        await container.commands.exec(["sh", "-c", 'printf "$NODE_ENV $X"'], {
          environment: { X: "y" },
          user: "app",
        })
      ).stdout,
      "environment"
    ).toBe("test y");
    expect(vm.execs.at(-1)?.user, "user").toBe("app");
    const big = await container.commands.exec([
      "head",
      "-c",
      String(17 * MIB),
      "/dev/zero",
    ]);
    expect(big.stdout.length, "output kept to its last 16 MiB").toBe(16 * MIB);
    const signalled = await container.commands.exec(["echo", "done"], {
      signal: new AbortController().signal,
    });
    expect(
      [signalled.stdout, vm.execs.at(-1)?.disposed],
      "a signalled exec is disposed when done"
    ).toEqual(["done\n", 1]);
    const controller = new AbortController();
    const hanging = container.commands.exec(["sleep", "30"], {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(vm.execs.at(-1)?.cmd).toBe("sleep"));
    controller.abort();
    await expect(hanging, "an aborted exec").rejects.toThrow("exec aborted");
    expect(vm.execs.at(-1)?.disposed, "and disposed").toBe(1);
    const killed = await container.commands.exec(["sh", "-c", "kill -9 $$"]);
    expect(killed.exitCode, "killed by a signal").toBe(137);

    await container.files.writeFile("deep/nested/a.txt", "alpha");
    await container.files.copyIn({ "deep/b.bin": new Uint8Array([0, 255]) });
    expect(
      text(await container.files.readFile("deep/nested/a.txt")),
      "read back"
    ).toBe("alpha");
    expect(await container.files.list("deep"), "listed").toEqual([
      { path: `${workdir}/deep/b.bin`, type: "file" },
      { path: `${workdir}/deep/nested`, type: "directory" },
    ]);
    expect(
      await container.files.list("deep/b.bin"),
      "a file lists nothing"
    ).toEqual([]);
    expect(
      await container.files.list("absent"),
      "nothing lists nothing"
    ).toEqual([]);
    expect(
      Object.keys(await container.files.copyOut("deep")).sort(),
      "copied out"
    ).toEqual([`${workdir}/deep/b.bin`, `${workdir}/deep/nested/a.txt`]);
    expect(await container.files.isDirectory("absent"), "absent").toBe(false);

    const shell = await container.shell?.open();
    const said: string[] = [];
    shell?.onData((chunk) => said.push(chunk));
    shell?.write("echo hi\n");
    await vi.waitFor(() =>
      expect(said.join(""), "the shell answers").toBe("hi\n")
    );
    await shell?.close();
    await shell?.close();
    shell?.write("ignored\n");
    expect(
      vm.execs.find((each) => each.cmd === "/bin/sh")?.disposed,
      "a shell is disposed once"
    ).toBe(1);

    const cat = piped(container, ["cat"]);
    const echoed = Array.fromAsync(cat.stdout);
    cat.stderr.resume();
    cat.stdin.end(new Uint8Array([0, 128, 255, 10]));
    expect(
      Buffer.concat(await echoed),
      "bytes through a piped process"
    ).toEqual(Buffer.from([0, 128, 255, 10]));
    expect(await cat.exited, "piped exit").toEqual({ exitCode: 0 });
    const sleeper = piped(container, ["sleep", "30"]);
    sleeper.stdout.resume();
    sleeper.stderr.resume();
    await vi.waitFor(() => expect(vm.execs.at(-1)?.cmd).toBe("sleep"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(sleeper.kill("SIGTERM"), "signalled").toBe(true);
    expect(await sleeper.exited, "ends by its signal").toEqual({
      exitCode: 143,
    });
    expect(vm.execs.at(-1)?.signals, "SIGTERM delivered by number").toEqual([
      15,
    ]);

    await listen(endpoint?.port ?? 0);
    expect(
      await container.services?.start({
        argv: ["sleep", "30"],
        id: "api",
        readiness: { kind: "tcp", port: 3000, timeoutMs: 5000 },
      }),
      "ready once its port answers"
    ).toMatchObject({ status: "ready" });
    await container.services?.stop("api");
    const stubborn = await container.services?.start({
      argv: ["sh", "-c", "trap '' TERM; touch trapped; exec sleep 30"],
      id: "stubborn",
      readiness: { kind: "started" },
      terminationGraceMs: 0,
    });
    await vi.waitFor(() =>
      expect(existsSync(join(workdir, "trapped"))).toBe(true)
    );
    expect(await stubborn?.terminate(), "killed after its grace").toMatchObject(
      { exitCode: 137, terminationRequested: true }
    );
    const chatty = await container.services?.start({
      argv: ["head", "-c", String(3 * MIB + 7), "/dev/zero"],
      id: "chatty",
      readiness: { kind: "started" },
    });
    expect(
      (await chatty?.wait())?.stdout.length,
      "service output kept to its last MiB"
    ).toBe(MIB);

    await container.volumes?.unmount("data");
    expect(vm.execs.at(-1), "unmounted in the guest").toMatchObject({
      args: ["/mnt/data"],
      cmd: "umount",
    });
    runtime.umountFails = true;
    await expect(
      container.volumes?.unmount("tools"),
      "a busy mount"
    ).rejects.toMatchObject({ code: "provider_failed" });

    const { tools } = createSandboxToolkit(container);
    const aborted = await tools.bash.execute(
      { command: "sleep 30", timeout: 1 },
      {}
    );
    expect(aborted, "a command past its timeout").toContain(
      "Command timed out after 1ms"
    );

    await container.close();
    expect(runtime.vms.has(vm.name), "kept on release").toBe(true);
    const sweep = createContainers({
      driver: createMicrosandboxDriver(),
      instanceLabel: "microsandbox",
    });
    expect(await sweep.sweep(), "a VM of another store is passed over").toEqual(
      []
    );
    await containers.stop(container.id);
    expect(runtime.vms.has(vm.name), "stopped and removed").toBe(false);
    await containers.shutdown();
    expect(root, "scratch").toBeTruthy();
  });

  it("refuses work it cannot do, and mounts it must not make", async () => {
    const root = await scratch();
    const inside = join(root, "inside");
    const outside = await scratch();
    await mkdir(inside);
    await writeFile(join(root, "file"), "");
    await symlink(outside, join(root, "escape"));
    const { container, containers } = await booted();
    const mount = (path: string) => [
      {
        access: "read-only" as const,
        id: "m",
        source: { kind: "host-directory" as const, path },
        target: "/m",
      },
    ];
    const refusals: [
      string,
      () => Promise<unknown>,
      Record<string, string> | string,
    ][] = [
      [
        "an empty exec",
        () => container.commands.exec([]),
        { code: "invalid_contract" },
      ],
      [
        "an empty process",
        () => container.processes?.start([]) ?? Promise.resolve(),
        { code: "invalid_contract" },
      ],
      [
        "an empty spawn",
        () => container.processes?.spawn?.([]) ?? Promise.resolve(),
        { code: "invalid_contract" },
      ],
      [
        "an empty shell",
        () => container.shell?.open({ command: [] }) ?? Promise.resolve(),
        { code: "invalid_contract" },
      ],
      [
        "a cancelled exec",
        () =>
          container.commands.exec(["true"], { signal: AbortSignal.abort() }),
        { code: "cancelled" },
      ],
      [
        "a cancelled spawn",
        () =>
          container.processes?.spawn?.(["true"], {
            signal: AbortSignal.abort(),
          }) ?? Promise.resolve(),
        "aborted",
      ],
      [
        "host mounts with no trusted roots",
        () => resolveHostMountSpecs(mount(inside), []),
        "trusted host-root allowlist",
      ],
      [
        "a relative trusted root",
        () => resolveHostMountSpecs(mount(inside), ["relative"]),
        "must be absolute",
      ],
      [
        "a relative source",
        () => resolveHostMountSpecs(mount("relative"), [root]),
        "source must be absolute",
      ],
      [
        "a file source",
        () => resolveHostMountSpecs(mount(join(root, "file")), [root]),
        "must be a directory",
      ],
      [
        "a link out of the roots",
        () => resolveHostMountSpecs(mount(join(root, "escape")), [root]),
        "escapes the trusted host roots",
      ],
      [
        "a volume on the host resolver",
        () =>
          resolveHostMountSpecs(
            [
              {
                access: "read-only",
                id: "v",
                source: { kind: "volume", name: "v" },
                target: "/v",
              },
            ],
            [root]
          ),
        { code: "unsupported" },
      ],
      [
        "a volume on this driver",
        () =>
          containers.start({
            mounts: [
              {
                access: "read-only",
                id: "v",
                source: { kind: "volume", name: "v" },
                target: "/v",
              },
            ],
          }),
        { code: "unsupported" },
      ],
      [
        "internet egress on this driver",
        () => containers.start({ network: "internet" }),
        { code: "unsupported" },
      ],
    ];
    for (const [label, attempt, expected] of refusals) {
      const outcome = expect(Promise.resolve().then(attempt), label).rejects;
      await (typeof expected === "string"
        ? outcome.toThrow(expected)
        : outcome.toMatchObject(expected));
    }
    expect(
      await resolveHostMountSpecs(mount(`${inside}/`), [root]),
      "a trusted mount"
    ).toEqual([{ access: "read-only", id: "m", source: inside, target: "/m" }]);
    expect(
      await resolveHostMountSpecs([], []),
      "no mounts need no roots"
    ).toEqual([]);
    expect(
      await container.processes?.start(["true"]).then((each) => each.wait()),
      "still usable"
    ).toMatchObject({ exitCode: 0 });
    await containers.shutdown();
  });

  it("cleans up after an exec however its process ends", async () => {
    const { container, containers, vm } = await booted();
    runtime.launching = new Promise(() => undefined);
    const release = Promise.withResolvers<void>();
    runtime.launching = release.promise;
    const controller = new AbortController();
    const launching = container.processes?.spawn?.(["sleep", "30"], {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(vm.execs.at(-1)?.cmd).toBe("sleep"));
    controller.abort(new Error("launch aborted"));
    await expect(launching, "aborted while launching").rejects.toThrow(
      "launch aborted"
    );
    release.resolve();
    await vi.waitFor(() =>
      expect(vm.execs.at(-1)?.disposed, "the late handle is disposed").toBe(1)
    );
    runtime.launching = undefined;

    runtime.noStdin = true;
    await expect(
      container.processes?.spawn?.(["cat"]),
      "no stdin"
    ).rejects.toThrow("did not provide stdin");
    expect(vm.execs.at(-1)?.disposed, "disposed without stdin").toBe(1);
    runtime.noStdin = false;

    const quick = piped(container, ["true"]);
    quick.stdout.resume();
    quick.stderr.resume();
    expect(await quick.exited, "an exited process").toEqual({ exitCode: 0 });
    await vi.waitFor(() =>
      expect(vm.execs.at(-1)?.disposed, "disposed once it ends").toBe(1)
    );

    const running = piped(container, ["sleep", "30"]);
    running.stdout.resume();
    running.stderr.resume();
    await vi.waitFor(() => expect(vm.execs.at(-1)?.cmd).toBe("sleep"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(running.kill("SIGBOGUS"), "an unknown signal").toBe(true);
    await expect(running.exited, "fails the process").rejects.toThrow(
      "Unknown process signal"
    );

    const cancel = new AbortController();
    const cancelled = piped(container, ["sleep", "30"], cancel.signal);
    cancelled.stdout.resume();
    cancelled.stderr.resume();
    await vi.waitFor(() => expect(vm.execs.at(-1)?.cmd).toBe("sleep"));
    await new Promise((resolve) => setImmediate(resolve));
    cancel.abort(new Error("caller went away"));
    await expect(cancelled.exited, "cancelled while running").rejects.toThrow(
      "caller went away"
    );

    const draining = piped(container, [
      "head",
      "-c",
      String(4 * MIB),
      "/dev/zero",
    ]);
    draining.stderr.resume();
    let bytes = 0;
    for await (const chunk of draining.stdout) {
      bytes += (chunk as Uint8Array).byteLength;
    }
    expect([bytes, await draining.exited], "back-pressure drained").toEqual([
      4 * MIB,
      { exitCode: 0 },
    ]);
    await containers.shutdown();
  });

  it("removes VMs that are gone already, and retries those that will not go", async () => {
    const { container, containers, vm } = await booted();
    runtime.failRemove.add(vm.name);
    await expect(container.close(), "a VM that will not go").rejects.toThrow(
      "still running"
    );
    expect(runtime.vms.has(vm.name), "kept").toBe(true);
    runtime.failRemove.clear();
    await container.close();
    expect(runtime.vms.has(vm.name), "removed on the retry").toBe(false);

    const unresponsive = await containers.open(container.id);
    const live = runtime.vms.get(unresponsive.row.nativeId ?? "");
    if (!live) {
      throw new Error("expected a running VM");
    }
    live.gracefulStopFails = true;
    await unresponsive.close();
    expect(
      runtime.vms.has(live.name),
      "forced removal after graceful stop timed out"
    ).toBe(false);

    const again = await containers.open(container.id);
    runtime.vms.clear();
    await again.close();
    expect(
      (await containers.get(container.id))?.status,
      "a VM already gone counts as removed"
    ).toBe("stopped");
    await containers.shutdown();
  });

  it("evaluates dynamic allowedMountRoots callbacks at mount validation and container start time", async () => {
    const initialRoot = await scratch();
    const laterRoot = await scratch();
    const roots = [initialRoot];
    const driver = createMicrosandboxDriver({
      allowedMountRoots: () => [...roots],
    });
    const mount = [
      {
        access: "read-write" as const,
        executable: false,
        id: "workspace",
        source: { kind: "host-directory" as const, path: laterRoot },
        target: "/workspace",
      },
    ];
    await expect(
      driver.validateMounts?.(mount),
      "unregistered root rejected before dynamic addition"
    ).rejects.toThrow("trusted host roots");

    roots.push(laterRoot);
    await expect(
      driver.validateMounts?.(mount),
      "newly added root accepted dynamically"
    ).resolves.toBeUndefined();
  });
});

describe("MicroSandbox guest storage", () => {
  for (const check of storageChecks) {
    it(check.name, async () => {
      const { container, containers, workdir } = await booted();
      await mkdir(join(workdir, "nested"));
      await mkdir(join(workdir, "empty"));
      await writeFile(join(workdir, "kept.txt"), "original", { mode: 0o640 });
      await writeFile(join(workdir, "nested/value.txt"), "nested");
      await symlink("kept.txt", join(workdir, "link"));
      const { storage } = container;
      if (storage === undefined) {
        throw new Error("expected storage");
      }
      await check.run({
        failNextDirectoryRead() {
          runtime.failNextDirectoryRead = true;
        },
        failNextReplacement() {
          runtime.failNextRename = true;
        },
        root: workdir,
        storage,
      });
      await containers.shutdown();
    });
  }

  it("classifies special entries, keeps link targets and permissions, and reports guest command failures", async () => {
    const { container, containers, workdir } = await booted();
    const { storage } = container;
    execFileSync("mkfifo", [join(workdir, "pipe")]);
    const socket = createServer();
    servers.push(socket);
    await new Promise<void>((resolve) =>
      socket.listen(join(workdir, "sock"), resolve)
    );
    expect(await storage?.lstat("pipe"), "a pipe").toEqual({ type: "pipe" });
    expect(await storage?.lstat("sock"), "a socket").toEqual({
      type: "socket",
    });
    expect(
      (await storage?.readDirectory("/dev"))?.find(
        (entry) => entry.name === "null"
      ),
      "a device"
    ).toEqual({
      name: "null",
      type: "device",
    });
    expect(await storage?.lstat("/"), "the root").toEqual({
      type: "directory",
    });
    await symlink("../missing\n", join(workdir, "dangling"));
    expect(
      await storage?.readLink?.("dangling"),
      "a dangling target, newline and all"
    ).toBe("../missing\n");
    const newline = join(workdir, "line\n");
    await writeFile(newline, "original");
    await chmod(newline, 0o640);
    expect(
      await storage?.realpath?.("line\n"),
      "a path ending in a newline"
    ).toBe(newline);
    await storage?.replaceFile("line\n", new TextEncoder().encode("saved"));
    expect((await stat(newline)).mode % 0o1000, "permissions kept").toBe(0o640);
    await expect(
      storage?.replaceFile("pipe", new Uint8Array()),
      "not a regular file"
    ).rejects.toMatchObject({
      code: "invalid_contract",
    });
    await expect(
      storage?.realpath?.("absent"),
      "a failing guest command"
    ).rejects.toThrow();
    await containers.shutdown();
  });

  it("handles piped stdout backpressure without accumulating stream listeners", async () => {
    const { container, containers } = await booted();
    const proc = await container.processes?.spawn?.([
      process.execPath,
      "-e",
      "const chunk = Buffer.alloc(32768, 65); for (let i = 0; i < 30; i += 1) process.stdout.write(chunk);",
    ]);
    if (proc === undefined) {
      throw new Error("expected spawned process");
    }
    const stdout = proc.stdout as unknown as EventEmitter;
    let maxDrainListeners = 0;
    let maxCloseListeners = 0;
    let maxErrorListeners = 0;
    let totalRead = 0;
    for await (const chunk of proc.stdout) {
      maxDrainListeners = Math.max(
        maxDrainListeners,
        stdout.listenerCount("drain")
      );
      maxCloseListeners = Math.max(
        maxCloseListeners,
        stdout.listenerCount("close")
      );
      maxErrorListeners = Math.max(
        maxErrorListeners,
        stdout.listenerCount("error")
      );
      totalRead += (chunk as Uint8Array).byteLength;
      await new Promise((resolveTick) => setTimeout(resolveTick, 1));
    }
    expect(totalRead, "all 30 chunks delivered").toBe(30 * 32 * 1024);
    expect((await proc.exited).exitCode, "piped process exited 0").toBe(0);
    expect(
      maxDrainListeners,
      "drain listeners do not accumulate under backpressure"
    ).toBeLessThanOrEqual(1);
    expect(
      maxCloseListeners,
      "close listeners do not accumulate under backpressure"
    ).toBeLessThanOrEqual(4);
    expect(
      maxErrorListeners,
      "error listeners do not accumulate under backpressure"
    ).toBeLessThanOrEqual(4);
    await containers.shutdown();
  });
});
