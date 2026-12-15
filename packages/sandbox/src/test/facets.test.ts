import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContainerSpecInput, createContainers } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import {
  createCloudFakeDriver,
  createFakeDriver,
} from "@foundry/sandbox/testing";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fakeFetch } from "./helpers/fetch";

const SPEC: ContainerSpecInput = {
  expose: [{ port: 3000 }],
  image: "docker.io/oven/bun:1",
};

afterEach(() => {
  vi.useRealTimers();
});

describe("a container's facets", () => {
  it("resolves cwd alike for exec, spawn, start and shell, and refuses a cwd outside the guest", async () => {
    const cwds: string[] = [];
    const record = (_argv: string[], options: { readonly cwd: string }) => {
      cwds.push(options.cwd);
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    const runtime = createFakeDriver({
      exec: record,
      process: record,
      spawn: (argv, options) => record(argv, options) as never,
    });
    const containers = createContainers({
      defaults: { workdir: "/srv" },
      driver: runtime,
      instanceLabel: "cwd",
    });
    const container = await containers.start({});
    const execStream = runtime.handles[0]?.execStream?.bind(runtime.handles[0]);
    if (runtime.handles[0] !== undefined) {
      runtime.handles[0].execStream = (command, options) => {
        cwds.push(options.cwd);
        return execStream?.(command, options) as never;
      };
    }
    await container.commands.exec(["true"], { cwd: "app" });
    await container.processes?.spawn?.(["true"], { cwd: "app/src" });
    await container.processes?.start(["true"], { cwd: "/opt/./tool" });
    await container.shell?.open({ cwd: "app" });
    await container.commands.exec(["true"]);
    expect(cwds, "resolved alike").toEqual([
      "/srv/app",
      "/srv/app/src",
      "/opt/tool",
      "/srv/app",
      "/srv",
    ]);
    for (const [label, run] of [
      ["exec", () => container.commands.exec(["true"], { cwd: "../etc" })],
      [
        "spawn",
        () => container.processes?.spawn?.(["true"], { cwd: "../etc" }),
      ],
      ["start", () => container.processes?.start(["true"], { cwd: "../etc" })],
      ["shell", () => container.shell?.open({ cwd: "../etc" })],
    ] as const) {
      await expect(
        Promise.resolve().then((): Promise<unknown> | undefined => run()),
        label
      ).rejects.toMatchObject({
        code: "invalid_contract",
      });
    }
    await containers.shutdown();
  });

  it("refuses every operation on every facet once closed, and cancels a running piped process", async () => {
    let signal: AbortSignal | undefined;
    const runtime = createFakeDriver({
      spawn: (_argv, options) => {
        ({ signal } = options);
        return {} as never;
      },
    });
    const root = await mkdtemp(join(tmpdir(), "sandbox-facets-"));
    onTestFinished(() => rm(root, { force: true, recursive: true }));
    const containers = createContainers({
      driver: runtime,
      instanceLabel: "closed",
      store: new MemoryContainerStore(),
    });
    const container = await containers.start({
      expose: [{ port: 3000 }],
      mounts: [
        {
          access: "read-only",
          id: "data",
          source: { kind: "host-directory", path: root },
          target: "/workspace/data",
        },
      ],
    });
    const {
      commands,
      files: guestFiles,
      ports,
      processes,
      services,
      shell,
      volumes,
    } = container;
    if (volumes === undefined || services === undefined) {
      throw new Error("expected volumes and services");
    }
    await services.start({
      argv: ["serve"],
      id: "program",
      readiness: { kind: "started" },
    });
    await processes?.spawn?.(["serve"]);
    expect(signal?.aborted, "running").toBe(false);
    await container.close();
    expect(signal?.aborted, "cancelled on close").toBe(true);
    for (const run of [
      () => commands.exec(["true"]),
      () => guestFiles.copyIn({}),
      () => guestFiles.copyOut("."),
      () => guestFiles.isDirectory("."),
      () => guestFiles.list("."),
      () => guestFiles.list(".", { recursive: true }),
      () => guestFiles.lstat?.("a"),
      () => guestFiles.readDirectory?.("."),
      () => guestFiles.readFile("a"),
      () => guestFiles.readLink?.("a"),
      () => guestFiles.realpath?.("a"),
      () => guestFiles.replaceFile?.("a", new Uint8Array()),
      () =>
        guestFiles.watch?.(
          ".",
          () => undefined,
          () => undefined
        ),
      () => guestFiles.writeFile("a", "a"),
      () => ports?.endpoint(3000),
      () => processes?.spawn?.(["true"]),
      () => processes?.start(["true"]),
      () => services.list(),
      () =>
        services.start({
          argv: ["serve"],
          id: "late",
          readiness: { kind: "started" },
        }),
      () => services.stop("program"),
      () => shell?.open(),
      () => volumes.list(),
      () => volumes.unmount("data"),
    ]) {
      await expect(
        Promise.resolve().then((): Promise<unknown> | undefined => run()),
        String(run)
      ).rejects.toMatchObject({ code: "invalid_transition" });
    }
    await containers.shutdown();
  });

  it.each(["close", "restart", "shutdown"] as const)(
    "stops an active watcher on %s",
    async (ending) => {
      const containers = createContainers({
        driver: createFakeDriver(),
        instanceLabel: "watch",
      });
      const container = await containers.start({});
      vi.useFakeTimers();
      let changes = 0;
      await container.files.watch?.(
        ".",
        () => {
          changes += 1;
        },
        () => undefined
      );
      await vi.advanceTimersByTimeAsync(2000);
      await {
        close: () => container.close(),
        restart: () => containers.restart(container.id),
        shutdown: () => containers.shutdown(),
      }[ending]();
      await vi.advanceTimersByTimeAsync(5000);
      expect(changes, "no polls after it ended").toBe(2);
      await containers.shutdown();
    }
  );

  it("frees a service id once stopped or never ready, and terminates a service once however often asked", async () => {
    const containers = createContainers({
      driver: createFakeDriver(),
      instanceLabel: "services",
    });
    const { services } = await containers.start(SPEC);
    if (services === undefined) {
      throw new Error("expected services");
    }
    const input = {
      argv: ["serve"],
      id: "program",
      readiness: { kind: "started" },
      terminationGraceMs: 0,
    } as const;
    const first = await services.start(input);
    const [a, b] = await Promise.all([first.terminate(), first.terminate()]);
    expect(a, "the same exit").toEqual(b);
    expect(a, "terminated").toMatchObject({
      exitCode: 143,
      terminationRequested: true,
    });
    await services.stop("program");
    expect(await services.list(), "freed").toEqual([]);
    await expect(
      services.start({
        ...input,
        readiness: { kind: "tcp", port: 9999, timeoutMs: 10 },
      }),
      "never ready"
    ).rejects.toThrow("is not exposed");
    expect(await services.start(input), "the id free again").toMatchObject({
      status: "ready",
    });
    await containers.shutdown();
  });

  it("refuses an HTTP readiness path off the endpoint's origin, never sending its headers there", async () => {
    vi.useFakeTimers();
    const requests: string[] = [];
    const containers = createContainers({
      driver: createCloudFakeDriver(),
      fetch: fakeFetch((input) => {
        requests.push(String(input));
        return Promise.resolve(new Response("ok"));
      }),
      instanceLabel: "origin",
    });
    const container = await containers.start({
      expose: [{ access: "private", port: 3000, protocol: "https" }],
    });
    const refused = expect(
      container.services?.start({
        argv: ["serve"],
        id: "web",
        readiness: {
          intervalMs: 10,
          kind: "http",
          path: "https://attacker.example/steal",
          port: 3000,
          timeoutMs: 60,
        },
        terminationGraceMs: 0,
      }),
      "never ready"
    ).rejects.toMatchObject({ code: "provider_failed" });
    await vi.advanceTimersByTimeAsync(100);
    await refused;
    expect(requests, "nothing sent").toEqual([]);
    await containers.shutdown();
  });

  it("scopes unmounting to the container's own mounts, and gives no volumes without mounts", async () => {
    const root = await mkdtemp(join(tmpdir(), "sandbox-mounts-"));
    onTestFinished(() => rm(root, { force: true, recursive: true }));
    const containers = createContainers({
      driver: createFakeDriver(),
      instanceLabel: "mounts",
    });
    const c = await containers.start({
      mounts: [
        {
          access: "read-write",
          id: "data",
          source: { kind: "host-directory", path: root },
          target: "/home/user",
        },
      ],
    });
    await c.volumes?.unmount("data");
    await c.volumes?.unmount("data");
    expect(await c.volumes?.list(), "unmounted").toEqual([]);
    await expect(
      c.volumes?.unmount("another-container"),
      "another's"
    ).rejects.toThrow("does not belong");
    expect(
      (await containers.start({})).volumes,
      "no mounts, no volumes"
    ).toBeUndefined();
    await containers.shutdown();
  });

  it("reserves service ids synchronously, uses injected clock for timestamps, and rejects unsafe exec env", async () => {
    let tick = 10_000;
    const gate = Promise.withResolvers<void>();
    const driver = createFakeDriver();
    const origCreate = driver.create.bind(driver);
    driver.create = async (input, signal) => {
      const handle = await origCreate(input, signal);
      const origStart = handle.startProcess?.bind(handle);
      if (origStart !== undefined) {
        let first = true;
        handle.startProcess = async (command, options) => {
          if (first) {
            first = false;
            await gate.promise;
          }
          return origStart(command, options);
        };
      }
      return handle;
    };
    const containers = createContainers({
      clock: () => {
        tick += 100;
        return tick;
      },
      driver,
      instanceLabel: "facet-guards",
    });
    const container = await containers.start(SPEC);

    const firstStart = container.services?.start({
      argv: ["serve"],
      id: "web",
      readiness: { kind: "started" },
    });
    await expect(
      container.services?.start({
        argv: ["serve"],
        id: "web",
        readiness: { kind: "started" },
      }),
      "concurrent duplicate service id rejected immediately"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    gate.resolve();
    const service = await firstStart;
    expect(service?.startedAt, "startedAt uses injected clock").toBeGreaterThan(
      10_000
    );
    expect(service?.readyAt, "readyAt uses injected clock").toBeGreaterThan(
      service?.startedAt ?? 0
    );

    const badEnvs: readonly Readonly<Record<string, string>>[] = [
      { "BAD=KEY": "1" },
      { "BAD\0KEY": "1" },
      { "": "1" },
      { OK: "bad\0val" },
    ];
    for (const badEnv of badEnvs) {
      await expect(
        container.commands.exec(["true"], { environment: badEnv }),
        `reject unsafe env ${JSON.stringify(badEnv)}`
      ).rejects.toMatchObject({ code: "invalid_contract" });
    }
    await containers.shutdown();
  });

  it("hardens spec validation, container cancellation, resume, and pause races", async () => {
    let driverResumeCalls = 0;
    let handleResumeCalls = 0;
    const driver = createCloudFakeDriver();
    driver.resumeResource = () => {
      driverResumeCalls += 1;
      return Promise.resolve();
    };
    const origConnect = driver.connect?.bind(driver);
    if (origConnect !== undefined) {
      driver.connect = async (name, spec, signal) => {
        const handle = await origConnect(name, spec, signal);
        if (handle !== undefined) {
          const origResume = handle.resume?.bind(handle);
          handle.resume = async () => {
            handleResumeCalls += 1;
            await origResume?.();
          };
        }
        return handle;
      };
    }

    const containers = createContainers({
      driver,
      instanceLabel: "spec-and-races",
      mountTargetRoot: "/workspace",
    });

    await expect(
      containers.start({
        mounts: [
          {
            access: "read-only",
            id: "esc",
            source: { kind: "volume", name: "v1" },
            target: "/workspace/..\\etc",
          },
        ],
      }),
      "backslash in POSIX guest path rejected"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    await expect(
      containers.start({
        mounts: [
          {
            access: "read-only",
            id: "m1",
            source: { kind: "volume", name: "v1" },
            target: "/workspace/data",
          },
          {
            access: "read-only",
            id: "m2",
            source: { kind: "volume", name: "v2" },
            target: "/workspace/data/",
          },
        ],
      }),
      "duplicate mount target differing by trailing slash rejected"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      containers.start({}, preAborted.signal),
      "pre-aborted start rejects before writing row"
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(
      await containers.list(),
      "no dangling row on pre-aborted start"
    ).toEqual([]);

    const live = await containers.start({
      labels: { "com.foundry.sandbox": "0" },
    });
    expect(
      driver.handles.at(-1)?.spec.labels["com.foundry.sandbox"],
      "caller cannot overwrite base sandbox label"
    ).toBe("1");

    await expect(
      containers.restart(live.id, undefined, preAborted.signal),
      "pre-aborted restart does not destroy live container"
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(
      driver.handles.at(-1)?.removed,
      "live container preserved after pre-aborted restart"
    ).toBe(false);

    await containers.pause(live.id);
    const resumed = await containers.resume(live.id);
    expect(
      [driverResumeCalls, handleResumeCalls],
      "resume invokes driver.resumeResource without double-calling handle.resume"
    ).toEqual([1, 0]);
    await resumed.close();
    await containers.shutdown();
  });
});
