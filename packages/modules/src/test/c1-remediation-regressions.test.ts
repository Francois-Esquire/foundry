import type { ArtifactId } from "@foundry/artifacts";
import { createContainers } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createCloudFakeDriver } from "@foundry/sandbox/testing";
import { describe, expect, it, vi } from "vitest";
import { moduleIdSchema, runtimeInstanceIdSchema } from "../domain";
import { ModuleStoreConflictError } from "../errors";
import { createModuleGateway } from "../gateway/module-gateway";
import type { ModuleTransport } from "../gateway/types";
import { resolveModuleOwnership } from "../platform/ownership";
import { createModulePlatform } from "../platform/platform";
import {
  type ActiveProgramRecord,
  detachLiveProgram,
  startLeaseRenewal,
} from "../platform/program-attachment";
import { createModuleProgramSupervisor } from "../platform/program-supervisor";
import { type ModuleDatabase, SqliteModuleStore } from "../store/sqlite";
import {
  createCloudModuleFixture,
  createIdleTransport,
  createServiceSpies,
  createStubFiles,
  wrapContainerServices,
} from "./helpers/cloud-runtime";
import { libsqlDatabases } from "./helpers/sqlite";

const memoryDb = libsqlDatabases("memory");

describe("C1 adversarial regression guards", () => {
  it("detaches with no holder left on the row while a committed renewal response is pending", async () => {
    const fixture = await createCloudModuleFixture();
    const runtimeInstanceId = runtimeInstanceIdSchema.parse("renewal-runtime");
    const starting = await fixture.store.startInstallation({
      by: "user",
      expectedGeneration: fixture.installation.generation,
      holder: "a",
      installationId: fixture.installationId,
      leaseExpiresAt: 3000,
      now: 0,
    });
    await fixture.store.settleInstallation({
      expectedGeneration: starting.generation,
      holder: "a",
      installationId: fixture.installationId,
      leaseExpiresAt: 3000,
      now: 0,
      runtimeInstanceId,
      to: "active",
    });
    const runtime = {
      contentId: fixture.version.contentId,
      generation: starting.generation,
      installationId: fixture.installationId,
      runtimeInstanceId,
    };
    const { transport } = createIdleTransport();
    const session = await createModuleGateway({ store: fixture.store }).connect(
      { capabilities: [], runtime, transport }
    );
    const active: ActiveProgramRecord = {
      handle: {
        detach: () => Promise.resolve(),
        runtimeInstanceId,
        stop: () => Promise.resolve(),
        transport,
      },
      leaseExpiresAt: 3000,
      runtime,
      session,
    };
    const committed = Promise.withResolvers<void>();
    const response = Promise.withResolvers<void>();
    const store = {
      renewInstallationLease: async (
        input: Parameters<typeof fixture.store.renewInstallationLease>[0]
      ) => {
        const result = await fixture.store.renewInstallationLease(input);
        if (input.holder === "a") {
          committed.resolve();
          await response.promise;
        }
        return result;
      },
      settleInstallation: (
        input: Parameters<typeof fixture.store.settleInstallation>[0]
      ) => fixture.store.settleInstallation(input),
    };
    const ownership = resolveModuleOwnership({
      holder: "a",
      kind: "lease",
      renewIntervalMs: 1,
      ttlMs: 3000,
    });
    active.stopRenewal = startLeaseRenewal({
      active,
      installationId: fixture.installationId,
      now: () => 10,
      onLeaseLost: () => undefined,
      ownership,
      store,
    });
    try {
      await committed.promise;
      await detachLiveProgram({
        active,
        holder: ownership.holder,
        installationId: fixture.installationId,
        now: () => 10,
        reason: "handoff",
        store,
      });
      expect(
        (await fixture.store.getGatewayContext(fixture.installationId))
          ?.installation
      ).toMatchObject({
        enabled: true,
        holder: null,
        leaseExpiresAt: null,
        runtimeInstanceId,
        status: "detached",
      });
    } finally {
      active.stopRenewal();
      response.resolve();
      await session.close("test complete");
    }
  });
  it("rejects a D1 condition on a different row before writing", async () => {
    const store = new SqliteModuleStore({
      database: await memoryDb.open(),
      maintainPositions: false,
      scope: "d1-unrelated-condition",
      transactions: false,
    });
    const a = {
      artifactId: "old" as ArtifactId,
      id: moduleIdSchema.parse("a"),
    };
    const b = {
      artifactId: "before" as ArtifactId,
      id: moduleIdSchema.parse("b"),
    };
    await store.commit({ putModules: [a, b] });
    await expect(
      store.commit({
        preconditions: { moduleArtifactIds: { [a.id]: a.artifactId } },
        putModules: [{ ...b, artifactId: "after" as ArtifactId }],
      })
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    expect(await store.getModule(b.id)).toEqual(b);
  });

  it("keeps distinct installation IDs on distinct writable volumes", async () => {
    const volumes: unknown[] = [];
    for (const installationName of ["Tenant/A", "tenant-a"]) {
      const fixture = await createCloudModuleFixture({ installationName });
      const driver = createCloudFakeDriver();
      const { startService, stopService } = createServiceSpies();
      const containers = wrapContainerServices(
        createContainers({
          driver,
          instanceLabel: "volume-collision",
          mountTargetRoot: "/foundry",
          store: new MemoryContainerStore(),
        }),
        startService,
        stopService
      );
      const platform = createModulePlatform({
        artifacts: fixture.artifacts,
        containers,
        fetch: vi.fn<typeof fetch>(() => Promise.resolve(new Response("ok"))),
        files: createStubFiles(),
        providers: [],
        store: fixture.store,
        transport: {
          connect: () => Promise.resolve(createIdleTransport().transport),
        },
      });
      try {
        await platform.programs.start({
          expectedGeneration: 0,
          installationId: fixture.installationId,
          launch: {
            files: "installation",
            resources: { cpus: 1, memoryBytes: 268_435_456 },
          },
        });
        volumes.push(driver.handles[0]?.spec.mounts[0]?.source);
      } finally {
        await platform.programs.shutdown("test complete");
      }
    }
    expect(volumes[0]).toBeDefined();
    expect(volumes[0]).not.toEqual(volumes[1]);
  });
  it("refuses start() without stopping a foreign holder's live container", async () => {
    const fixture = await createCloudModuleFixture({
      installationName: "live-foreign-start",
      moduleName: "live-foreign-mod",
    });
    const active = await fixture.store.startInstallation({
      by: "user",
      expectedGeneration: fixture.installation.generation,
      holder: "replica-a",
      installationId: fixture.installationId,
      leaseExpiresAt: Date.parse("2026-11-28T01:00:00.000Z"),
      now: Date.parse("2026-11-28T00:00:00.000Z"),
    });
    await fixture.store.setInstallationContainerId({
      containerId: "ctr-live-a",
      expectedGeneration: active.generation,
      installationId: fixture.installationId,
      now: Date.parse("2026-11-28T00:00:01.000Z"),
    });
    const settled = await fixture.store.settleInstallation({
      expectedGeneration: active.generation,
      holder: "replica-a",
      installationId: fixture.installationId,
      leaseExpiresAt: Date.parse("2026-11-28T01:00:00.000Z"),
      now: Date.parse("2026-11-28T00:00:02.000Z"),
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-a"),
      to: "active",
    });

    const stopRetainedContainer = vi.fn(() => Promise.resolve());
    const startRuntime = vi.fn(() =>
      Promise.reject(new Error("start should not run"))
    );
    const supervisorB = createModuleProgramSupervisor({
      files: createStubFiles(),
      gateway: createModuleGateway({ store: fixture.store }),
      now: () => Date.parse("2026-11-28T00:10:00.000Z"),
      ownership: { holder: "replica-b", kind: "lease", ttlMs: 60_000 },
      removeContainer: () => Promise.resolve(),
      runtime: { start: startRuntime },
      stopRetainedContainer,
      store: fixture.store,
      versions: fixture.versions,
    });

    await expect(
      supervisorB.start({
        expectedGeneration: settled.generation,
        installationId: fixture.installationId,
        launch: {
          files: "installation",
          lifetime: { whenReleased: "keep" },
          resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
        },
      })
    ).rejects.toMatchObject({ code: "already-active" });
    expect(stopRetainedContainer).not.toHaveBeenCalled();
    expect(startRuntime).not.toHaveBeenCalled();
    expect(
      (await fixture.store.getGatewayContext(fixture.installationId))
        ?.installation
    ).toEqual(settled);
  });

  it("fences a live supervisor handle locally when lease expires during store outages or hung renewals", async () => {
    const fixture = await createCloudModuleFixture({
      installationName: "lease-outage-fence",
      moduleName: "lease-outage-mod",
    });
    const driver = createCloudFakeDriver();
    const { startService, stopService } = createServiceSpies();
    const containers = wrapContainerServices(
      createContainers({
        driver,
        holder: "replica-a",
        instanceLabel: "outage-fence",
        mountTargetRoot: "/foundry",
        store: new MemoryContainerStore(),
      }),
      startService,
      stopService
    );

    let mode: "error" | "hang" = "error";
    vi.spyOn(fixture.store, "renewInstallationLease").mockImplementation(() =>
      mode === "error"
        ? Promise.reject(new Error("transient database outage"))
        : new Promise(() => undefined)
    );

    const platform = createModulePlatform({
      artifacts: fixture.artifacts,
      containers,
      fetch: vi.fn<typeof fetch>(() => Promise.resolve(new Response("ok"))),
      files: createStubFiles(),
      ownership: {
        holder: "replica-a",
        kind: "lease",
        renewIntervalMs: 10,
        ttlMs: 40,
      },
      providers: [],
      store: fixture.store,
      transport: {
        connect: () => Promise.resolve(createIdleTransport().transport),
      },
    });

    await platform.programs.start({
      expectedGeneration: fixture.installation.generation,
      installationId: fixture.installationId,
      launch: {
        files: "installation",
        lifetime: { whenReleased: "keep" },
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
    });
    expect(
      await platform.programs.active(fixture.installationId)
    ).not.toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(await platform.programs.active(fixture.installationId)).toBeNull();

    mode = "hang";
    const current = await fixture.store.getGatewayContext(
      fixture.installationId
    );
    if (current === null) {
      throw new Error("Expected installation");
    }
    const released = await fixture.store.stopInstallation({
      by: "release",
      expectedGeneration: current.installation.generation,
      holder: "replica-a",
      installationId: fixture.installationId,
      leaseExpiresAt: null,
      now: Date.now(),
    });
    const reseeded = await fixture.store.settleInstallation({
      expectedGeneration: released.generation,
      holder: "replica-a",
      installationId: fixture.installationId,
      now: Date.now(),
      to: "stopped",
    });
    expect(reseeded).toMatchObject({ enabled: true, status: "idle" });
    await platform.programs.start({
      expectedGeneration: reseeded.generation,
      installationId: fixture.installationId,
      launch: {
        files: "installation",
        lifetime: { whenReleased: "keep" },
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
    });
    expect(
      await platform.programs.active(fixture.installationId)
    ).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(await platform.programs.active(fixture.installationId)).toBeNull();
    await platform.programs.shutdown("done");
  });

  it("closes transport before awaiting async-generator iterator return on gateway close", async () => {
    const fixture = await createCloudModuleFixture({
      installationName: "gw-close-order",
      moduleName: "gw-close-mod",
    });
    const starting = await fixture.store.startInstallation({
      by: "user",
      expectedGeneration: fixture.installation.generation,
      holder: "replica-a",
      installationId: fixture.installationId,
      leaseExpiresAt: null,
      now: Date.now(),
    });
    const runtimeInstanceId = runtimeInstanceIdSchema.parse("rt-gw-close");
    await fixture.store.settleInstallation({
      expectedGeneration: starting.generation,
      holder: "replica-a",
      installationId: fixture.installationId,
      leaseExpiresAt: null,
      now: Date.now(),
      runtimeInstanceId,
      to: "active",
    });

    const transportClosed = Promise.withResolvers<void>();
    let closeCalls = 0;

    async function* incomingFrames() {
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
      incoming: incomingFrames(),
      send: () => Promise.resolve(),
    };

    const gateway = createModuleGateway({
      handshakeTimeoutMs: 500,
      heartbeatIntervalMs: 500,
      store: fixture.store,
    });

    const session = await gateway.connect({
      capabilities: [],
      runtime: {
        contentId: fixture.version.contentId,
        generation: starting.generation,
        installationId: fixture.installationId,
        runtimeInstanceId,
      },
      transport,
    });

    await session.close("shutdown");
    expect(closeCalls).toBe(1);
  });

  it("rejects non-atomic multi-row preconditioned commits upfront in D1 non-interactive mode", async () => {
    const database = await memoryDb.open();
    const d1Database = new Proxy(database, {
      get(target, property, receiver) {
        if (property === "transaction") {
          return () =>
            Promise.reject(
              new Error("D1 does not support interactive transactions")
            );
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ModuleDatabase;

    const store = new SqliteModuleStore({
      database: d1Database,
      maintainPositions: false,
      maxParameters: 99,
      scope: "d1-atomic",
      transactions: false,
    });
    const modA = {
      artifactId: "art-a-1" as ArtifactId,
      id: moduleIdSchema.parse("mod-a"),
    };
    const modB = {
      artifactId: "art-b-1" as ArtifactId,
      id: moduleIdSchema.parse("mod-b"),
    };
    await store.commit({ putModules: [modA, modB] });

    await expect(
      store.commit({
        preconditions: {
          moduleArtifactIds: {
            [modA.id]: modA.artifactId,
            [modB.id]: "art-stale" as ArtifactId,
          },
        },
        putModules: [
          { ...modA, artifactId: "art-a-2" as ArtifactId },
          { ...modB, artifactId: "art-b-2" as ArtifactId },
        ],
      })
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);

    expect((await store.getModule(modA.id))?.artifactId).toBe("art-a-1");
    expect((await store.getModule(modB.id))?.artifactId).toBe("art-b-1");
  });
});
