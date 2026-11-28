import {
  createPortableProcess,
  type OwnerLiveness,
  PORTABLE_OWNER_LIVENESS,
} from "@foundry/lib/process-identity";
import { createContainers } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createCloudFakeDriver } from "@foundry/sandbox/testing";
import { describe, expect, it, vi } from "vitest";
import { installationIdSchema, runtimeInstanceIdSchema } from "../domain";
import { createModulePlatform } from "../platform/platform";
import { createModuleProgramSupervisor } from "../platform/program-supervisor";
import {
  decodeProcessHolder,
  encodeProcessHolder,
} from "../platform/program-teardown";
import { createModuleRuntimeRecovery } from "../platform/runtime-recovery";
import { createModuleVersions } from "../version";
import {
  createCloudModuleFixture,
  createIdleTransport,
  createServiceSpies,
  createStubFiles,
  wrapContainerServices,
} from "./helpers/cloud-runtime";
import { publishedModule } from "./helpers/published-module";

describe("Ownership policy union, active lease renewal, holder CAS, and safe recovery", () => {
  it("actively renews live leases past initial ttlMs so recovery does not clobber live replicas", async () => {
    const fixture = await createCloudModuleFixture({
      installationName: "renew-inst",
      moduleName: "renew-mod",
    });
    const driver = createCloudFakeDriver();
    const { startService, stopService } = createServiceSpies();
    const containers = wrapContainerServices(
      createContainers({
        driver,
        holder: "replica-a",
        instanceLabel: "renew-test",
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
      ownership: {
        holder: "replica-a",
        kind: "lease",
        renewIntervalMs: 20,
        ttlMs: 80,
      },
      providers: [],
      store: fixture.store,
      transport: {
        connect: () => Promise.resolve(createIdleTransport().transport),
      },
    });

    await platform.programs.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch: {
        files: "installation",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
    });

    const initialLease = (
      await fixture.store.loadGatewayContext(fixture.installationId)
    )?.installation.leaseExpiresAt;
    expect(initialLease).toBeInstanceOf(Date);

    await new Promise((resolve) => setTimeout(resolve, 130));

    const renewedLease = (
      await fixture.store.loadGatewayContext(fixture.installationId)
    )?.installation.leaseExpiresAt;
    expect(renewedLease?.getTime()).toBeGreaterThan(
      initialLease?.getTime() ?? 0
    );

    const recovery = createModuleRuntimeRecovery({
      ownership: { holder: "replica-b", kind: "lease", ttlMs: 80 },
      store: fixture.store,
      supervisor: platform.programs,
    });
    await recovery.normalizeInterrupted();

    expect(
      (await fixture.store.loadGatewayContext(fixture.installationId))
        ?.installation
    ).toMatchObject({
      generation: 1,
      holder: "replica-a",
      status: "active",
    });

    await platform.programs.stop({
      installationId: fixture.installationId,
      reason: "done",
    });
  });

  it("rejects Replica B attach while Replica A holds a live lease, allows after clean detach or expiry, and keeps cleanly detached live programs safe from recovery", async () => {
    const fixture = await createCloudModuleFixture({
      installationName: "handoff-inst",
      moduleName: "handoff-mod",
    });
    const driver = createCloudFakeDriver();
    const containerStore = new MemoryContainerStore();
    const { startService, stopService } = createServiceSpies();
    const containersA = wrapContainerServices(
      createContainers({
        driver,
        holder: "iso-a",
        instanceLabel: "handoff-test",
        mountTargetRoot: "/foundry",
        store: containerStore,
      }),
      startService,
      stopService
    );
    const containersB = wrapContainerServices(
      createContainers({
        driver,
        holder: "iso-b",
        instanceLabel: "handoff-test",
        mountTargetRoot: "/foundry",
        store: containerStore,
      }),
      startService,
      stopService
    );
    let nowMs = Date.parse("2026-11-28T12:00:00.000Z");
    const clock = () => new Date(nowMs);

    const platformA = createModulePlatform({
      artifacts: fixture.artifacts,
      containers: containersA,
      fetch: vi.fn<typeof fetch>(() => Promise.resolve(new Response("ok"))),
      files: createStubFiles(),
      lifetime: { ttlMs: 300_000, whenReleased: "keep" },
      now: clock,
      ownership: {
        holder: "iso-a",
        kind: "lease",
        renewIntervalMs: 30_000,
        ttlMs: 60_000,
      },
      providers: [],
      store: fixture.store,
      transport: {
        connect: () => Promise.resolve(createIdleTransport().transport),
      },
    });
    const platformB = createModulePlatform({
      artifacts: fixture.artifacts,
      containers: containersB,
      fetch: vi.fn<typeof fetch>(() => Promise.resolve(new Response("ok"))),
      files: createStubFiles(),
      lifetime: { ttlMs: 300_000, whenReleased: "keep" },
      now: clock,
      ownership: {
        holder: "iso-b",
        kind: "lease",
        renewIntervalMs: 30_000,
        ttlMs: 60_000,
      },
      providers: [],
      store: fixture.store,
      transport: {
        connect: () => Promise.resolve(createIdleTransport().transport),
      },
    });

    const started = await platformA.programs.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch: {
        files: "installation",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
    });

    await expect(
      platformB.programs.attach({ installationId: fixture.installationId })
    ).rejects.toMatchObject({ code: "attach-failed" });

    await platformA.programs.detach({
      installationId: fixture.installationId,
      reason: "turn-end",
    });

    await platformB.recovery.normalizeInterrupted();
    expect(
      (await fixture.store.loadGatewayContext(fixture.installationId))
        ?.installation
    ).toMatchObject({
      generation: 1,
      holder: null,
      status: "active",
    });

    const attached = await platformB.programs.attach({
      installationId: fixture.installationId,
    });
    expect(attached).toEqual(started);
    expect(
      (await fixture.store.loadGatewayContext(fixture.installationId))
        ?.installation
    ).toMatchObject({
      generation: 1,
      holder: "iso-b",
      status: "active",
    });

    await expect(
      platformA.programs.attach({ installationId: fixture.installationId })
    ).rejects.toMatchObject({ code: "attach-failed" });

    nowMs += 65_000;
    const reattached = await platformA.programs.attach({
      installationId: fixture.installationId,
    });
    expect(reattached).toEqual(started);
    expect(
      (await fixture.store.loadGatewayContext(fixture.installationId))
        ?.installation
    ).toMatchObject({
      generation: 1,
      holder: "iso-a",
      status: "active",
    });

    await platformB.programs.shutdown("done-b");
    await platformA.programs.stop({
      installationId: fixture.installationId,
      reason: "done-a",
    });
  });

  it("fences recovery CAS cleanly when a holder renews its lease between snapshot read and recovery commit", async () => {
    const mod = await publishedModule();
    const v1 = await mod.publish("1.0.0");
    const installationId = installationIdSchema.parse("cas-race-inst");
    const nowMs = Date.parse("2026-11-28T12:00:00.000Z");

    await mod.store.createInstallation({
      id: installationId,
      now: new Date(nowMs - 65_000),
      version: v1,
    });
    await mod.store.beginInstallationTransition({
      expectedGeneration: 0,
      holder: "replica-a",
      installationId,
      leaseExpiresAt: new Date(nowMs - 1000),
      now: new Date(nowMs - 65_000),
      status: "starting",
    });
    await mod.store.settleInstallationStatus({
      expectedGeneration: 1,
      holder: "replica-a",
      installationId,
      leaseExpiresAt: new Date(nowMs - 1000),
      now: new Date(nowMs - 65_000),
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-race"),
      status: "active",
    });

    let renewedBetweenReadAndCommit = false;
    const originalBegin = mod.store.beginInstallationTransition.bind(mod.store);
    vi.spyOn(mod.store, "beginInstallationTransition").mockImplementation(
      async (input) => {
        if (!renewedBetweenReadAndCommit) {
          renewedBetweenReadAndCommit = true;
          await mod.store.setInstallationLease({
            expectedGeneration: 1,
            expectedHolder: "replica-a",
            expectedLeaseExpiresAt: new Date(nowMs - 1000),
            holder: "replica-a",
            installationId,
            leaseExpiresAt: new Date(nowMs + 60_000),
            now: new Date(nowMs),
            runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-race"),
          });
        }
        return originalBegin(input);
      }
    );

    const recovery = createModuleRuntimeRecovery({
      now: () => new Date(nowMs),
      ownership: { holder: "replica-b", kind: "lease", ttlMs: 60_000 },
      store: mod.store,
      supervisor: mod.programs,
    });

    await recovery.normalizeInterrupted();

    expect(
      (await mod.store.loadGatewayContext(installationId))?.installation
    ).toMatchObject({
      generation: 1,
      holder: "replica-a",
      leaseExpiresAt: new Date(nowMs + 60_000),
      runtimeInstanceId: "rt-race",
      status: "active",
    });
  });

  it("treats unknown liveness or unverified holders as alive instead of failing open to dead", async () => {
    const mod = await publishedModule();
    const v1 = await mod.publish("1.0.0");
    const nowMs = Date.parse("2026-11-28T12:00:00.000Z");

    const portableOwner = createPortableProcess({
      id: () => "portable-alive",
      now: () => 1,
    });
    const encodedPortable = encodeProcessHolder(portableOwner);
    expect(decodeProcessHolder(encodedPortable)).toEqual(portableOwner);

    const portableInst = installationIdSchema.parse("portable-inst");
    await mod.store.createInstallation({
      id: portableInst,
      now: new Date(nowMs),
      version: v1,
    });
    await mod.store.beginInstallationTransition({
      expectedGeneration: 0,
      holder: encodedPortable,
      installationId: portableInst,
      now: new Date(nowMs),
      status: "starting",
    });

    const remoteHolderInst = installationIdSchema.parse("remote-holder-inst");
    await mod.store.createInstallation({
      id: remoteHolderInst,
      now: new Date(nowMs),
      version: v1,
    });
    await mod.store.beginInstallationTransition({
      expectedGeneration: 0,
      holder: "replica-without-lease",
      installationId: remoteHolderInst,
      now: new Date(nowMs),
      status: "starting",
    });

    const defaultRecovery = createModuleRuntimeRecovery({
      now: () => new Date(nowMs),
      store: mod.store,
      supervisor: mod.programs,
    });
    await defaultRecovery.normalizeInterrupted();

    expect(
      (await mod.store.loadGatewayContext(portableInst))?.installation
    ).toMatchObject({
      generation: 1,
      holder: encodedPortable,
      status: "starting",
    });
    expect(
      (await mod.store.loadGatewayContext(remoteHolderInst))?.installation
    ).toMatchObject({
      generation: 1,
      holder: "replica-without-lease",
      status: "starting",
    });

    const portableRecovery = createModuleRuntimeRecovery({
      now: () => new Date(nowMs),
      ownership: { kind: "process", liveness: PORTABLE_OWNER_LIVENESS },
      store: mod.store,
      supervisor: mod.programs,
    });
    await portableRecovery.normalizeInterrupted();
    expect(
      (await mod.store.loadGatewayContext(portableInst))?.installation
    ).toMatchObject({
      generation: 1,
      holder: encodedPortable,
      status: "starting",
    });

    const deadOwner = createPortableProcess({ id: () => "dead", now: () => 2 });
    const encodedDead = encodeProcessHolder(deadOwner);
    const deadInst = installationIdSchema.parse("dead-pid-inst");
    await mod.store.createInstallation({
      id: deadInst,
      now: new Date(nowMs),
      version: v1,
    });
    await mod.store.beginInstallationTransition({
      expectedGeneration: 0,
      holder: encodedDead,
      installationId: deadInst,
      now: new Date(nowMs),
      status: "starting",
    });
    const liveness: OwnerLiveness = {
      identity: () => portableOwner,
      isGone: (owner) => owner.started === deadOwner.started,
    };
    const processRecovery = createModuleRuntimeRecovery({
      now: () => new Date(nowMs),
      ownership: { kind: "process", liveness },
      store: mod.store,
      supervisor: mod.programs,
    });
    await processRecovery.normalizeInterrupted();
    expect(
      (await mod.store.loadGatewayContext(deadInst))?.installation
    ).toMatchObject({
      generation: 2,
      holder: null,
      status: "starting",
    });
  });

  it("does not deadlock when detach races with an unexpected-close background task and tracks waitUntil", async () => {
    const tracked: Promise<unknown>[] = [];
    const mod = await publishedModule();
    const v1 = await mod.publish("1.0.0");
    const instA = installationIdSchema.parse("race-a");
    const instB = installationIdSchema.parse("race-b");
    await mod.store.createInstallation({
      id: instA,
      now: new Date(),
      version: v1,
    });
    await mod.store.createInstallation({
      id: instB,
      now: new Date(),
      version: v1,
    });

    const sessionClosedA = Promise.withResolvers<{
      readonly code: "transport-closed";
      readonly reason: string;
    }>();
    const sessionClosedB = Promise.withResolvers<{
      readonly code: "transport-closed";
      readonly reason: string;
    }>();
    const stopGateA = Promise.withResolvers<void>();
    let started = 0;

    const supervisor = createModuleProgramSupervisor({
      files: createStubFiles(),
      gateway: {
        connect: ({ runtime }) =>
          Promise.resolve({
            close: () => {
              if (runtime.installationId === instB) {
                sessionClosedB.resolve({
                  code: "transport-closed",
                  reason: "detached",
                });
              }
              return Promise.resolve();
            },
            closed:
              runtime.installationId === instA
                ? sessionClosedA.promise
                : sessionClosedB.promise,
            mode: "runtime" as const,
            publishCatalogChange: () => Promise.resolve(),
          }),
        connectDevelopment: () => Promise.reject(new Error("unused")),
      },
      ownership: { holder: "iso-race", kind: "lease", ttlMs: 60_000 },
      removeContainer: () => Promise.resolve(),
      runtime: {
        start: ({ installationId }) => {
          started += 1;
          return Promise.resolve({
            detach: () => Promise.resolve(),
            programOrigin: "http://127.0.0.1:3000",
            runtimeInstanceId: runtimeInstanceIdSchema.parse(
              `rt-race-${String(started)}`
            ),
            stop: () =>
              installationId === instA ? stopGateA.promise : Promise.resolve(),
            transport: createIdleTransport().transport,
          });
        },
      },
      stopRetainedContainer: () => Promise.resolve(),
      store: mod.store,
      versions: createModuleVersions({
        artifacts: mod.artifacts,
        store: mod.store,
      }),
      waitUntil: (promise) => {
        tracked.push(promise);
      },
    });

    const launch = {
      files: "none" as const,
      resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
    };
    await supervisor.start({
      expectedGeneration: 0,
      installationId: instA,
      launch,
    });
    await supervisor.start({
      expectedGeneration: 0,
      installationId: instB,
      launch,
    });

    sessionClosedA.resolve({
      code: "transport-closed",
      reason: "Socket dropped",
    });
    await vi.waitFor(() => {
      expect(tracked.length).toBeGreaterThan(0);
    });

    await expect(
      Promise.race([
        supervisor.detach({ installationId: instB, reason: "turn-end" }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("detach deadlocked")), 500)
        ),
      ])
    ).resolves.toBeUndefined();

    stopGateA.resolve();
    await Promise.all(tracked);
    await supervisor.shutdown("done");
    expect(
      (await mod.store.loadGatewayContext(instA))?.installation.status
    ).toBe("failed");
  });
});
