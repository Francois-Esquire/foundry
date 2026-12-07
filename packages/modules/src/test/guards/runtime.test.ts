import type { ArtifactId } from "@foundry/artifacts";
import {
  ensureInstallation,
  installationIdSchema,
  ModuleStoreConflictError,
  moduleIdSchema,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import {
  createModuleGateway,
  type ModuleTransport,
} from "@foundry/modules/gateway";
import {
  createContainerModuleProgramRuntime,
  createModulePlatform,
  type ModuleProgramLaunch,
  ModuleProgramRuntimeError,
  ModuleRuntimeCleanupError,
} from "@foundry/modules/platform";
import {
  type ModuleDatabase,
  SqliteModuleStore,
} from "@foundry/modules/store/sqlite";
import { type Container, createContainers } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createCloudFakeDriver } from "@foundry/sandbox/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createServiceSpies,
  wrapContainerServices,
} from "../helpers/cloud-runtime";
import { runningInstallation } from "../helpers/gateway-host";
import {
  API_DESTINATIONS,
  forecastInstallationId,
  launch,
  NETWORKED,
  type PlatformHost,
  platformHost,
  weatherProvider,
} from "../helpers/platform-host";
import { libsqlDatabases } from "../helpers/sqlite";

describe("cloud runtime", () => {
  const memoryDb = libsqlDatabases("memory");
  const hosts: PlatformHost[] = [];
  const platforms: ReturnType<typeof createModulePlatform>[] = [];
  const kept: ModuleProgramLaunch = {
    ...launch,
    lifetime: { whenReleased: "keep" },
  };
  const HOUR = 3_600_000;

  async function host() {
    const created = await platformHost();
    hosts.push(created);
    return created;
  }

  function replica(
    h: PlatformHost,
    ownership: NonNullable<
      Parameters<typeof createModulePlatform>[0]["ownership"]
    >
  ) {
    const platform = createModulePlatform({
      artifacts: h.artifacts,
      checkouts: h.checkouts,
      containers: h.containers.value,
      fetch: h.fetch,
      files: h.files.value,
      ownership,
      providers: [weatherProvider],
      store: h.store.value,
      transport: h.transport.value,
    });
    platforms.push(platform);
    return platform;
  }

  afterEach(async () => {
    await Promise.all(
      platforms
        .splice(0)
        .map((platform) => platform.programs.shutdown("test complete"))
    );
    await Promise.all(hosts.splice(0).map((created) => created.dispose()));
  });

  it("detaches to a row nobody holds while a committed lease renewal is still answering", async () => {
    const h = await host();
    const { programs } = replica(h, {
      holder: "replica-a",
      kind: "lease",
      renewIntervalMs: 5,
      ttlMs: HOUR,
    });
    const runtime = await programs.start({
      expectedGeneration: h.installation.generation,
      installationId: forecastInstallationId,
      launch: kept,
    });
    const committed = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    h.store.once("renewInstallationLease", async (input) => {
      const renewed = await h.registry.renewInstallationLease(input);
      committed.resolve();
      await answer.promise;
      return renewed;
    });
    await committed.promise;

    try {
      await programs.detach({
        installationId: forecastInstallationId,
        reason: "handoff",
      });
      const detached = {
        enabled: true,
        holder: null,
        leaseExpiresAt: null,
        runtimeInstanceId: runtime.runtimeInstanceId,
        status: "detached",
      };
      expect(await h.row(), "after detach").toMatchObject(detached);
      answer.resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await h.row(), "after the late renewal answer").toMatchObject(
        detached
      );
    } finally {
      answer.resolve();
    }
  });

  it("refuses to start over another replica's live Program without stopping its container", async () => {
    const h = await host();
    const now = Date.now();
    const held = {
      holder: "replica-a",
      installationId: forecastInstallationId,
      now,
    } as const;
    const starting = await h.registry.startInstallation({
      ...held,
      by: "user",
      expectedGeneration: h.installation.generation,
      leaseExpiresAt: now + HOUR,
    });
    const container = await h.sandbox.start({});
    await h.registry.setInstallationContainerId({
      containerId: container.id,
      expectedGeneration: starting.generation,
      installationId: forecastInstallationId,
      now,
    });
    const active = await h.registry.settleInstallation({
      ...held,
      expectedGeneration: starting.generation,
      leaseExpiresAt: now + HOUR,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("replica-a-runtime"),
      to: "active",
    });
    const replicaB = replica(h, {
      holder: "replica-b",
      kind: "lease",
      ttlMs: 60_000,
    });

    await expect(
      replicaB.programs.start({
        expectedGeneration: active.generation,
        installationId: forecastInstallationId,
        launch: kept,
      })
    ).rejects.toMatchObject({ code: "already-active" });

    expect(h.events, "container stops").toEqual([]);
    expect(h.liveHandles(), "containers").toHaveLength(1);
    expect(h.services, "Program services").toEqual([]);
    expect(await h.row(), "replica A's row").toEqual(active);
  });

  it.each([
    ["the store is down", "outage"],
    ["renewals hang", "hang"],
  ] as const)(
    "fences its own Program once its lease runs out while %s",
    async (_story, fault) => {
      const h = await host();
      if (fault === "outage") {
        const outage = () => {
          h.store.once("renewInstallationLease", outage);
          return Promise.reject(new Error("database unavailable"));
        };
        h.store.once("renewInstallationLease", outage);
      } else {
        h.store.once(
          "renewInstallationLease",
          () => new Promise(() => undefined)
        );
      }
      const { programs } = replica(h, {
        holder: "replica-a",
        kind: "lease",
        renewIntervalMs: 30,
        ttlMs: 200,
      });

      await programs.start({
        expectedGeneration: h.installation.generation,
        installationId: forecastInstallationId,
        launch: kept,
      });
      expect(
        await programs.active(forecastInstallationId),
        "while leased"
      ).not.toBe(null);

      await expect
        .poll(() => programs.active(forecastInstallationId), {
          interval: 20,
          timeout: 2000,
        })
        .toBeNull();
    }
  );

  it("keeps Installation ids that differ only in case and punctuation on separate volumes", async () => {
    const h = await host();
    const driver = createCloudFakeDriver();
    const { startService, stopService } = createServiceSpies();
    const containers = wrapContainerServices(
      createContainers({
        driver,
        instanceLabel: "volume-names",
        mountTargetRoot: "/foundry",
        store: new MemoryContainerStore(),
      }),
      startService,
      stopService
    );
    const runtime = createContainerModuleProgramRuntime({
      artifacts: h.artifacts,
      containers,
      fetch: h.fetch,
      store: h.store.value,
      transport: h.transport.value,
    });

    try {
      for (const name of ["Tenant/A", "tenant-a"]) {
        const id = installationIdSchema.parse(name);
        const installation = await ensureInstallation({
          installationId: id,
          now: 0,
          store: h.registry,
          version: h.v1,
        });
        await runtime.start({
          files: { installationId: id },
          generation: installation.generation,
          installationId: id,
          launch,
          version: h.v1,
        });
      }
      const volumes = driver.handles.map(
        (handle) =>
          handle.spec.mounts.find((mount) => mount.target === "/foundry/files")
            ?.source
      );

      expect(volumes, "both mounted on volumes").toEqual([
        expect.objectContaining({ kind: "volume" }),
        expect.objectContaining({ kind: "volume" }),
      ]);
      expect(volumes[0], "distinct volumes").not.toEqual(volumes[1]);
    } finally {
      await containers.shutdown();
    }
  });

  it("closes a session whose Program stream only ends once its transport closes", async () => {
    const running = await runningInstallation([]);
    const transportClosed = Promise.withResolvers<void>();
    let closeCalls = 0;
    async function* frames() {
      yield { kind: "ready", mode: "runtime", protocol: 1 } as const;
      await transportClosed.promise;
    }
    const transport: ModuleTransport = {
      close: () => {
        closeCalls += 1;
        transportClosed.resolve();
        return Promise.resolve();
      },
      closed: transportClosed.promise,
      incoming: frames(),
      send: () => Promise.resolve(),
    };
    const session = await createModuleGateway({
      handshakeTimeoutMs: 500,
      heartbeatIntervalMs: 500,
      store: running.store,
    }).connect({ capabilities: [], runtime: running.runtime, transport });

    await session.close("shutdown");

    expect(closeCalls, "transport closes").toBe(1);
    expect(await session.closed, "session closed").toEqual({
      code: "requested",
      reason: "shutdown",
    });
  });

  it("refuses a guarded write that a store without transactions cannot make atomic, writing nothing", async () => {
    const database = await memoryDb.open();
    const withoutTransactions = new Proxy(database, {
      get(target, property, receiver) {
        if (property === "transaction") {
          return () => Promise.reject(new Error("no interactive transactions"));
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ModuleDatabase;
    const store = new SqliteModuleStore({
      database: withoutTransactions,
      maintainPositions: false,
      maxParameters: 99,
      scope: "without-transactions",
      transactions: false,
    });
    const a = {
      artifactId: "a-1" as ArtifactId,
      id: moduleIdSchema.parse("a"),
    };
    const b = {
      artifactId: "b-1" as ArtifactId,
      id: moduleIdSchema.parse("b"),
    };
    await store.commit({ putModules: [a, b] });

    await expect(
      store.commit({
        preconditions: { moduleArtifactIds: { [a.id]: a.artifactId } },
        putModules: [{ ...b, artifactId: "b-2" as ArtifactId }],
      }),
      "guard on another row"
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    await expect(
      store.commit({
        preconditions: {
          moduleArtifactIds: { [a.id]: a.artifactId, [b.id]: b.artifactId },
        },
        putModules: [
          { ...a, artifactId: "a-2" as ArtifactId },
          { ...b, artifactId: "b-2" as ArtifactId },
        ],
      }),
      "guards on two rows"
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    expect(
      [await store.getModule(a.id), await store.getModule(b.id)],
      "after the refusals"
    ).toEqual([a, b]);

    await store.commit({
      preconditions: { moduleArtifactIds: { [a.id]: a.artifactId } },
      putModules: [{ ...a, artifactId: "a-2" as ArtifactId }],
    });
    expect(await store.getModule(a.id), "guard on its own row").toEqual({
      ...a,
      artifactId: "a-2",
    });
  });
});

const CONTAINER_EGRESS_CUT = /egress has been cut/;

const CONTAINER_CONTAINMENT_FAILED = /containment failed/;

describe("containers", () => {
  const hosts: PlatformHost[] = [];

  const BOUNDED_KEEP = { ttlMs: 120_000, whenReleased: "keep" } as const;

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(hosts.splice(0).map((created) => created.dispose()));
  });

  async function networkedHost() {
    const h = await platformHost({ capabilities: [], extra: NETWORKED });
    hosts.push(h);
    await h.grantNetwork(API_DESTINATIONS);
    return h;
  }

  function recordingPermits(h: PlatformHost) {
    const { authorization } = h.registry;
    const signals: AbortSignal[] = [];
    const recording = Object.create(authorization, {
      authorize: {
        value: async (...args: Parameters<typeof authorization.authorize>) => {
          const outcome = await authorization.authorize(...args);
          if (outcome.kind === "permitted") {
            signals.push(outcome.permit.signal);
          }
          return outcome;
        },
      },
    }) as typeof authorization;
    return { authorization: recording, signals };
  }

  function withoutStop(h: PlatformHost) {
    const { stop: _stop, ...rest } = h.containers.value;
    return rest;
  }

  function closeFails(container: Container, error: Error): Container {
    return Object.create(container, {
      close: {
        configurable: true,
        value: async () => {
          await container.close();
          throw error;
        },
      },
    }) as Container;
  }

  function stopEvents(h: PlatformHost) {
    return h.events.filter((event) => event.startsWith("stop "));
  }

  async function released(
    h: PlatformHost,
    runtime: ReturnType<PlatformHost["runtime"]>,
    lifetime: typeof BOUNDED_KEEP | undefined
  ) {
    const handle = await runtime.start({
      ...h.runtimeInput(h.v1, 0),
      launch: {
        ...h.runtimeInput(h.v1, 0).launch,
        ...(lifetime === undefined ? {} : { lifetime }),
      },
    });
    if (lifetime === undefined) {
      await handle.stop("stopped");
    } else {
      await handle.detach?.("handoff");
    }
    const row = await h.row();
    const { attach } = runtime;
    if (attach === undefined || row === undefined) {
      throw new Error("Expected an attachable container runtime and a row");
    }
    return {
      attach: () =>
        attach({
          containerId: handle.runtimeInstanceId,
          generation: row.generation,
          installationId: forecastInstallationId,
          runtimeInstanceId: handle.runtimeInstanceId,
          version: h.v1,
        }),
      containerId: handle.runtimeInstanceId,
    };
  }

  it("releases a reattached container without stopping it when its Gateway connection fails, and gives back its network permit", async () => {
    for (const [name, lifetime, status] of [
      ["stops on release", undefined, "stopped"],
      ["kept on release", BOUNDED_KEEP, "running"],
    ] as const) {
      const h = await networkedHost();
      const permits = recordingPermits(h);
      const runtime = h.runtime({ authorization: permits.authorization });
      const subject = await released(h, runtime, lifetime);
      const connectError = new Error("gateway refused");
      h.transport.once("connect", () => Promise.reject(connectError));

      await expect(subject.attach(), `${name}: attach`).rejects.toBe(
        connectError
      );

      expect(stopEvents(h), `${name}: never stopped`).toEqual([]);
      expect(h.liveHandles(), `${name}: driver`).toHaveLength(
        status === "running" ? 1 : 0
      );
      expect(
        (await h.sandbox.get(subject.containerId))?.status,
        `${name}: container`
      ).toBe(status);
      await h.revokeAll("revoked after the failed attach");
      expect(
        permits.signals.at(-1)?.aborted,
        `${name}: permit already given back`
      ).toBe(false);
    }

    const h = await networkedHost();
    const runtime = h.runtime();
    const subject = await released(h, runtime, undefined);
    const connectError = new Error("gateway refused");
    const closeError = new Error("close failed");
    h.transport.once("connect", () => Promise.reject(connectError));
    h.containers.once("open", async (id, signal) =>
      closeFails(await h.containers.value.open(id, signal), closeError)
    );

    const failure: unknown = await subject
      .attach()
      .catch((error: unknown) => error);

    expect(failure, "failed release").toBeInstanceOf(ModuleRuntimeCleanupError);
    expect(failure, "both failures").toMatchObject({
      cause: { errors: [connectError, closeError] },
    });
  });

  it("turns down a detach it cannot honor with a rejection, never a throw", async () => {
    const h = await networkedHost();
    const handle = await h.runtime().start(h.runtimeInput(h.v1, 0));

    let pending: Promise<void> | undefined;
    expect(() => {
      pending = handle.detach?.("handoff");
    }, "call").not.toThrow();
    await expect(pending, "outcome").rejects.toMatchObject({
      code: "detach-unsupported",
    });

    await handle.stop("stopped");
    expect(h.liveHandles(), "after stop").toEqual([]);
  });

  it("stops a kept container on stop even when closing it fails, and only closes one that stops on release", async () => {
    const closeError = new Error("close failed");
    const stopError = new Error("stop failed");

    const closing = await networkedHost();
    closing.containers.once("start", async (spec, signal) =>
      closeFails(await closing.containers.value.start(spec, signal), closeError)
    );
    const kept = await closing
      .runtime({ lifetime: BOUNDED_KEEP })
      .start(closing.runtimeInput(closing.v1, 0));
    await expect(kept.stop("stopped"), "close fails").rejects.toMatchObject({
      cause: closeError,
    });
    expect(stopEvents(closing), "still stopped").toEqual([
      `stop ${kept.runtimeInstanceId}`,
    ]);
    expect(
      (await closing.sandbox.get(kept.runtimeInstanceId))?.status,
      "kept container after stop"
    ).toBe("stopped");

    const both = await networkedHost();
    both.containers.once("start", async (spec, signal) =>
      closeFails(await both.containers.value.start(spec, signal), closeError)
    );
    both.containers.once("stop", () => Promise.reject(stopError));
    const failing = await both
      .runtime({ lifetime: BOUNDED_KEEP })
      .start(both.runtimeInput(both.v1, 0));
    const failure: unknown = await failing
      .stop("stopped")
      .catch((error: unknown) => error);
    expect(failure, "close and stop fail").toBeInstanceOf(AggregateError);
    const { cause } = failure as AggregateError;
    expect(cause, "cause").toBeInstanceOf(AggregateError);
    expect((cause as AggregateError).errors, "both failures").toEqual([
      closeError,
      stopError,
    ]);

    const plain = await networkedHost();
    const handle = await plain.runtime().start(plain.runtimeInput(plain.v1, 0));
    await handle.stop("stopped");
    expect(stopEvents(plain), "stops on release").toEqual([]);
    expect(plain.liveHandles(), "closed").toEqual([]);
  });

  it("refuses to reattach a kept container whose network Grant was revoked, and says whether its egress was cut", async () => {
    const stopError = new Error("stop failed");
    const cases = [
      [
        "stopped",
        (_h: PlatformHost) => undefined,
        CONTAINER_EGRESS_CUT,
        undefined,
      ],
      [
        "stop fails",
        (h: PlatformHost) =>
          h.containers.once("stop", () => Promise.reject(stopError)),
        CONTAINER_CONTAINMENT_FAILED,
        stopError,
      ],
      [
        "driver cannot stop",
        undefined,
        CONTAINER_CONTAINMENT_FAILED,
        undefined,
      ],
    ] as const;
    for (const [name, arrange, message, cause] of cases) {
      const h = await networkedHost();
      const runtime = h.runtime({
        lifetime: BOUNDED_KEEP,
        ...(arrange === undefined ? { containers: withoutStop(h) } : {}),
      });
      const subject = await released(h, runtime, BOUNDED_KEEP);
      await h.revokeAll("revoked while detached");
      arrange?.(h);
      const opened = vi.fn();
      h.containers.once("open", (id, signal) => {
        opened(id);
        return h.containers.value.open(id, signal);
      });

      const failure: unknown = await subject
        .attach()
        .catch((error: unknown) => error);

      expect(failure, `${name}: error`).toBeInstanceOf(
        ModuleProgramRuntimeError
      );
      expect(failure, `${name}: reason`).toMatchObject({
        code: "network-unauthorized",
        message: expect.stringMatching(message) as unknown,
      });
      expect((failure as Error).cause, `${name}: cause`).toBe(cause);
      expect(opened, `${name}: never reopened`).not.toHaveBeenCalled();
      expect(
        (await h.sandbox.get(subject.containerId))?.status,
        `${name}: container`
      ).toBe(
        arrange === undefined || cause !== undefined ? "running" : "stopped"
      );
    }
  });

  it("warns when the egress cut after a revoke cannot stop a reattached kept container", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const stopError = new Error("stop failed");
    for (const [name, driverStops] of [
      ["stop fails", true],
      ["driver cannot stop", false],
    ] as const) {
      const h = await networkedHost();
      const runtime = h.runtime({
        lifetime: BOUNDED_KEEP,
        ...(driverStops ? {} : { containers: withoutStop(h) }),
      });
      const subject = await released(h, runtime, BOUNDED_KEEP);
      await subject.attach();
      if (driverStops) {
        h.containers.once("stop", () => Promise.reject(stopError));
      }

      await h.revokeAll("network revoked while attached");

      await vi.waitFor(() => {
        expect(warn, `${name}: warned`).toHaveBeenCalledWith(
          expect.stringContaining(subject.containerId),
          driverStops ? stopError : expect.any(Error)
        );
      });
      expect(
        (await h.sandbox.get(subject.containerId))?.status,
        `${name}: still running`
      ).toBe("running");
    }
  });
});
