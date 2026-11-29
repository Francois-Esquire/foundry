import type { Artifacts } from "@foundry/artifacts";
import {
  createPortableProcess,
  type OwnerLiveness,
  PORTABLE_OWNER_LIVENESS,
} from "@foundry/lib/process-identity";
import { createContainers } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createCloudFakeDriver } from "@foundry/sandbox/testing";
import { describe, expect, it, vi } from "vitest";
import {
  type InstallationId,
  installationIdSchema,
  runtimeInstanceIdSchema,
} from "../domain";
import type { ModuleGateway } from "../gateway/types";
import type { ModuleCommands, Modules } from "../modules";
import type {
  ModuleProgramRuntimeAdapter,
  ModuleProgramRuntimeHandle,
} from "../platform/contracts";
import {
  decodeProcessHolder,
  encodeProcessHolder,
  type ModuleOwnershipPolicy,
} from "../platform/ownership";
import { createModulePlatform } from "../platform/platform";
import { createModuleProgramSupervisor } from "../platform/program-supervisor";
import { createModuleRuntimeRecovery } from "../platform/runtime-recovery";
import { createModuleVersions } from "../version";
import {
  createCloudModuleFixture,
  createIdleTransport,
  createServiceSpies,
  createStubFiles,
  wrapContainerServices,
} from "./helpers/cloud-runtime";

const liveA = createPortableProcess({ id: () => "live-a", now: () => 1 });
const liveB = createPortableProcess({ id: () => "live-b", now: () => 2 });

const handoffLaunch = {
  files: "installation",
  resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
} as const;

const noFilesLaunch = {
  files: "none",
  resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
} as const;

const idleGateway: ModuleGateway = {
  connect: () =>
    Promise.resolve({
      close: () => Promise.resolve(),
      closed: new Promise<never>(() => undefined),
      mode: "runtime" as const,
      publishCatalogChange: () => Promise.resolve(),
    }),
  connectDevelopment: () => Promise.reject(new Error("unused")),
};

let runtimeCount = 0;

function detachableRuntime(
  gates: {
    readonly started?: Promise<void>;
    readonly stopped?: Promise<void>;
  } = {}
): ModuleProgramRuntimeAdapter {
  const handle = (
    runtimeInstanceId: ModuleProgramRuntimeHandle["runtimeInstanceId"]
  ): ModuleProgramRuntimeHandle => ({
    detach: () => Promise.resolve(),
    programOrigin: "http://program.test",
    runtimeInstanceId,
    stop: () => gates.stopped ?? Promise.resolve(),
    transport: createIdleTransport().transport,
  });
  return {
    attach: ({ runtimeInstanceId }) =>
      Promise.resolve(handle(runtimeInstanceId)),
    start: async () => {
      await gates.started;
      runtimeCount += 1;
      return handle(
        runtimeInstanceIdSchema.parse(`rt-ownership-${String(runtimeCount)}`)
      );
    },
  };
}

function supervisorFor(
  host: {
    readonly artifacts: Artifacts;
    readonly store: ModuleCommands & Pick<Modules, "getModule" | "transaction">;
  },
  input: {
    readonly now?: () => number;
    readonly ownership?: ModuleOwnershipPolicy;
    readonly runtime?: ModuleProgramRuntimeAdapter;
  } = {}
) {
  return createModuleProgramSupervisor({
    files: createStubFiles(),
    gateway: idleGateway,
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.ownership === undefined ? {} : { ownership: input.ownership }),
    removeContainer: () => Promise.resolve(),
    runtime: input.runtime ?? detachableRuntime(),
    stopRetainedContainer: () => Promise.resolve(),
    store: host.store,
    versions: createModuleVersions({
      artifacts: host.artifacts,
      store: host.store,
    }),
  });
}

async function rowOf(
  store: Pick<Modules, "getGatewayContext">,
  installationId: InstallationId
) {
  return (await store.getGatewayContext(installationId))?.installation;
}

async function createHandoff(
  name: string,
  ownershipA: ModuleOwnershipPolicy,
  ownershipB: ModuleOwnershipPolicy
) {
  const fixture = await createCloudModuleFixture({
    installationName: `${name}-inst`,
    moduleName: `${name}-mod`,
  });
  const driver = createCloudFakeDriver();
  const containerStore = new MemoryContainerStore();
  const { startService, stopService } = createServiceSpies();
  let nowMs = Date.parse("2026-11-28T12:00:00.000Z");
  const platformFor = (holder: string, ownership: ModuleOwnershipPolicy) =>
    createModulePlatform({
      artifacts: fixture.artifacts,
      containers: wrapContainerServices(
        createContainers({
          driver,
          holder,
          instanceLabel: `${name}-test`,
          mountTargetRoot: "/foundry",
          store: containerStore,
        }),
        startService,
        stopService
      ),
      fetch: vi.fn<typeof fetch>(() => Promise.resolve(new Response("ok"))),
      files: createStubFiles(),
      lifetime: { ttlMs: 300_000, whenReleased: "keep" },
      now: () => nowMs,
      ownership,
      providers: [],
      store: fixture.store,
      transport: {
        connect: () => Promise.resolve(createIdleTransport().transport),
      },
    });
  return {
    advance: (ms: number) => {
      nowMs += ms;
    },
    containerStopped: () => driver.handles[0]?.stopped,
    fixture,
    platformA: platformFor(`${name}-a`, ownershipA),
    platformB: platformFor(`${name}-b`, ownershipB),
  };
}

describe("Ownership policy union, active lease renewal, holder CAS, and safe recovery", () => {
  it("renews a live lease past its initial ttlMs so recovery by another replica leaves the live row alone", async () => {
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
        renewIntervalMs: 50,
        ttlMs: 600,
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
      launch: handoffLaunch,
    });

    const initialLease = (await rowOf(fixture.store, fixture.installationId))
      ?.leaseExpiresAt;
    expect(typeof initialLease).toBe("number");

    await vi.waitFor(
      async () => {
        const renewedLease = (
          await rowOf(fixture.store, fixture.installationId)
        )?.leaseExpiresAt;
        expect(Date.now()).toBeGreaterThan(initialLease ?? 0);
        expect(renewedLease).toBeGreaterThan(initialLease ?? 0);
      },
      { interval: 20, timeout: 5000 }
    );

    const replicaB = supervisorFor(fixture, {
      ownership: { holder: "replica-b", kind: "lease", ttlMs: 600 },
    });
    expect(replicaB.ownership.holder).toBe("replica-b");
    await createModuleRuntimeRecovery({
      store: fixture.store,
      supervisor: replicaB,
    }).recover();

    expect(await rowOf(fixture.store, fixture.installationId)).toMatchObject({
      generation: 1,
      holder: "replica-a",
      status: "active",
    });

    await platform.programs.stop({
      installationId: fixture.installationId,
      reason: "done",
    });
    await replicaB.shutdown("done");
  });

  it("rejects Replica B attach while Replica A holds a live lease, lets B claim the row after A detaches, and lets A claim it back once B's lease expires", async () => {
    const handoff = await createHandoff(
      "handoff",
      {
        holder: "iso-a",
        kind: "lease",
        renewIntervalMs: 30_000,
        ttlMs: 60_000,
      },
      { holder: "iso-b", kind: "lease", renewIntervalMs: 30_000, ttlMs: 60_000 }
    );
    const { fixture, platformA, platformB } = handoff;
    const row = () => rowOf(fixture.store, fixture.installationId);

    const started = await platformA.programs.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch: handoffLaunch,
    });

    await expect(
      platformB.programs.attach({ installationId: fixture.installationId })
    ).rejects.toMatchObject({ code: "attach-failed" });
    expect(await row()).toMatchObject({ holder: "iso-a", status: "active" });

    await platformA.programs.detach({
      installationId: fixture.installationId,
      reason: "turn-end",
    });

    await platformB.recovery.recover();
    expect(await row()).toMatchObject({
      generation: 1,
      holder: null,
      leaseExpiresAt: null,
      status: "detached",
    });

    const attached = await platformB.programs.attach({
      installationId: fixture.installationId,
    });
    expect(attached).toEqual(started);
    expect(await row()).toMatchObject({
      generation: 1,
      holder: "iso-b",
      status: "active",
    });

    await expect(
      platformA.programs.attach({ installationId: fixture.installationId })
    ).rejects.toMatchObject({ code: "attach-failed" });

    handoff.advance(65_000);
    const reattached = await platformA.programs.attach({
      installationId: fixture.installationId,
    });
    expect(reattached).toEqual(started);
    expect(await row()).toMatchObject({
      generation: 1,
      holder: "iso-a",
      status: "active",
    });

    await platformB.programs.shutdown("done-b");
    expect(await row()).toMatchObject({ holder: "iso-a", status: "active" });
    await platformA.programs.stop({
      installationId: fixture.installationId,
      reason: "done-a",
    });
  });

  it.each([
    {
      a: { holder: "iso-a", kind: "lease", ttlMs: 60_000 },
      b: { holder: "iso-b", kind: "lease", ttlMs: 60_000 },
      mode: "lease",
    },
    {
      a: {
        kind: "process",
        liveness: { identity: () => liveA, isGone: () => false },
      },
      b: {
        kind: "process",
        liveness: { identity: () => liveB, isGone: () => false },
      },
      mode: "process",
    },
    {
      a: { kind: "single-host" },
      b: { kind: "single-host" },
      mode: "single-host",
    },
  ] satisfies readonly {
    readonly a: ModuleOwnershipPolicy;
    readonly b: ModuleOwnershipPolicy;
    readonly mode: string;
  }[])(
    "leaves a detached $mode Installation, with no holder or lease, to an attach by another replica, even after any lease would lapse",
    async ({ a, b, mode }) => {
      const handoff = await createHandoff(mode, a, b);
      const { fixture, platformA, platformB } = handoff;
      const row = () => rowOf(fixture.store, fixture.installationId);
      const holderB = platformB.programs.ownership.holder;
      expect(holderB).not.toBe(platformA.programs.ownership.holder);

      const started = await platformA.programs.start({
        expectedGeneration: 0,
        installationId: fixture.installationId,
        launch: handoffLaunch,
      });
      await platformA.programs.detach({
        installationId: fixture.installationId,
        reason: "turn-end",
      });
      const detached = {
        enabled: true,
        generation: started.generation,
        holder: null,
        leaseExpiresAt: null,
        runtimeInstanceId: started.runtimeInstanceId,
        status: "detached",
      };
      expect(await row()).toMatchObject(detached);

      expect(
        await platformB.recovery.recover({
          launch: () => Promise.resolve(handoffLaunch),
        })
      ).toEqual([]);
      expect(await row()).toMatchObject(detached);

      handoff.advance(65_000);
      expect(
        await platformB.recovery.recover({
          launch: () => Promise.resolve(handoffLaunch),
        })
      ).toEqual([]);
      expect(await platformB.recovery.recover()).toEqual([]);
      expect(await row()).toMatchObject(detached);
      expect(handoff.containerStopped()).toBe(false);

      const attached = await platformB.programs.attach({
        installationId: fixture.installationId,
      });
      expect(attached).toEqual(started);
      expect(await row()).toMatchObject({
        generation: started.generation,
        holder: holderB,
        runtimeInstanceId: started.runtimeInstanceId,
        status: "active",
      });

      await platformB.programs.stop({
        installationId: fixture.installationId,
        reason: "done",
      });
      expect(await row()).toMatchObject({
        enabled: false,
        holder: null,
        status: "idle",
      });
      await platformA.programs.shutdown("done-a");
      await platformB.programs.shutdown("done-b");
    }
  );

  it("stops the live container of a detached Installation from another replica without attaching it first, ending idle and not enabled", async () => {
    const handoff = await createHandoff(
      "detached-stop",
      { holder: "iso-a", kind: "lease", ttlMs: 60_000 },
      { holder: "iso-b", kind: "lease", ttlMs: 60_000 }
    );
    const { fixture, platformA, platformB } = handoff;
    await platformA.programs.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch: handoffLaunch,
    });
    await platformA.programs.detach({
      installationId: fixture.installationId,
      reason: "turn-end",
    });
    expect(handoff.containerStopped()).toBe(false);

    await platformB.programs.stop({
      installationId: fixture.installationId,
      reason: "operator disabled",
    });

    expect(await rowOf(fixture.store, fixture.installationId)).toMatchObject({
      enabled: false,
      holder: null,
      runtimeInstanceId: null,
      status: "idle",
    });
    expect(handoff.containerStopped()).toBe(true);
    await platformA.programs.shutdown("done-a");
    await platformB.programs.shutdown("done-b");
  });

  it("loses a recovery take-over cleanly when the holder renews its lease between the snapshot read and the take-over commit", async () => {
    const mod = await createCloudModuleFixture({
      installationName: "seed-1",
      moduleName: "ownership-1",
    });
    const v1 = mod.version;
    const installationId = installationIdSchema.parse("cas-race-inst");
    const nowMs = Date.parse("2026-11-28T12:00:00.000Z");

    await mod.store.createInstallation({
      id: installationId,
      now: nowMs - 65_000,
      version: v1,
    });
    await mod.store.startInstallation({
      by: "user",
      expectedGeneration: 0,
      holder: "replica-a",
      installationId,
      leaseExpiresAt: nowMs - 1000,
      now: nowMs - 65_000,
    });
    await mod.store.settleInstallation({
      expectedGeneration: 1,
      holder: "replica-a",
      installationId,
      leaseExpiresAt: nowMs - 1000,
      now: nowMs - 65_000,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-race"),
      to: "active",
    });

    let renewedBetweenReadAndCommit = false;
    const originalStop = mod.store.stopInstallation.bind(mod.store);
    const stopSpy = vi
      .spyOn(mod.store, "stopInstallation")
      .mockImplementation(async (input) => {
        if (!renewedBetweenReadAndCommit) {
          renewedBetweenReadAndCommit = true;
          await mod.store.renewInstallationLease({
            expectedGeneration: 1,
            holder: "replica-a",
            installationId,
            leaseExpiresAt: nowMs + 60_000,
            now: nowMs,
          });
        }
        return originalStop(input);
      });

    const replicaB = supervisorFor(mod, {
      now: () => nowMs,
      ownership: { holder: "replica-b", kind: "lease", ttlMs: 60_000 },
    });
    await expect(
      createModuleRuntimeRecovery({
        now: () => nowMs,
        store: mod.store,
        supervisor: replicaB,
      }).recover()
    ).resolves.toEqual([]);

    expect(stopSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: "takeover",
        expectedHolder: "replica-a",
        expectedLeaseExpiresAt: nowMs - 1000,
        holder: "replica-b",
      })
    );
    expect(await rowOf(mod.store, installationId)).toMatchObject({
      generation: 1,
      holder: "replica-a",
      leaseExpiresAt: nowMs + 60_000,
      runtimeInstanceId: "rt-race",
      status: "active",
    });
    await replicaB.shutdown("done");
  });

  it("treats unknown process liveness, an undecodable holder, and a holder without a lease as alive, and takes over only a holder whose process is gone", async () => {
    const mod = await createCloudModuleFixture({
      installationName: "seed-2",
      moduleName: "ownership-2",
    });
    const v1 = mod.version;
    const nowMs = Date.parse("2026-11-28T12:00:00.000Z");
    const startedBy = async (name: string, holder: string) => {
      const installationId = installationIdSchema.parse(name);
      await mod.store.createInstallation({
        id: installationId,
        now: nowMs,
        version: v1,
      });
      await mod.store.startInstallation({
        by: "user",
        expectedGeneration: 0,
        holder,
        installationId,
        leaseExpiresAt: null,
        now: nowMs,
      });
      return installationId;
    };
    const recoverWith = async (ownership: ModuleOwnershipPolicy) => {
      const supervisor = supervisorFor(mod, { now: () => nowMs, ownership });
      await createModuleRuntimeRecovery({
        now: () => nowMs,
        store: mod.store,
        supervisor,
      }).recover();
      return supervisor;
    };

    const portableOwner = createPortableProcess({
      id: () => "portable-alive",
      now: () => 1,
    });
    const encodedPortable = encodeProcessHolder(portableOwner);
    expect(decodeProcessHolder(encodedPortable)).toEqual(portableOwner);

    const portableInst = await startedBy("portable-inst", encodedPortable);
    const remoteHolderInst = await startedBy(
      "remote-holder-inst",
      "replica-without-lease"
    );
    const stillStarting = async (
      installationId: InstallationId,
      holder: string
    ) =>
      expect(await rowOf(mod.store, installationId)).toMatchObject({
        generation: 1,
        holder,
        status: "starting",
      });

    const portable = await recoverWith({
      kind: "process",
      liveness: PORTABLE_OWNER_LIVENESS,
    });
    expect(portable.ownership.holder).not.toBe(encodedPortable);
    await stillStarting(portableInst, encodedPortable);
    await stillStarting(remoteHolderInst, "replica-without-lease");

    const leased = await recoverWith({
      holder: "replica-b",
      kind: "lease",
      ttlMs: 60_000,
    });
    expect(leased.ownership.holder).toBe("replica-b");
    await stillStarting(portableInst, encodedPortable);
    await stillStarting(remoteHolderInst, "replica-without-lease");

    const deadOwner = createPortableProcess({ id: () => "dead", now: () => 2 });
    const encodedDead = encodeProcessHolder(deadOwner);
    const deadInst = await startedBy("dead-pid-inst", encodedDead);
    const liveness: OwnerLiveness = {
      identity: () => liveA,
      isGone: (owner) => owner.started === deadOwner.started,
    };
    await recoverWith({ kind: "process", liveness });

    expect(await rowOf(mod.store, deadInst)).toMatchObject({
      enabled: true,
      generation: 2,
      holder: null,
      startAttempts: 1,
      status: "idle",
    });
    await stillStarting(portableInst, encodedPortable);
    await stillStarting(remoteHolderInst, "replica-without-lease");
  });

  it("does not deadlock when detach races an unexpected-close failure, tracks it with waitUntil, and settles the failed Program idle with one attempt spent", async () => {
    const tracked: Promise<unknown>[] = [];
    const mod = await createCloudModuleFixture({
      installationName: "seed-3",
      moduleName: "ownership-3",
    });
    const v1 = mod.version;
    const instA = installationIdSchema.parse("race-a");
    const instB = installationIdSchema.parse("race-b");
    await mod.store.createInstallation({
      id: instA,
      now: Date.now(),
      version: v1,
    });
    await mod.store.createInstallation({
      id: instB,
      now: Date.now(),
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

    await supervisor.start({
      expectedGeneration: 0,
      installationId: instA,
      launch: noFilesLaunch,
    });
    await supervisor.start({
      expectedGeneration: 0,
      installationId: instB,
      launch: noFilesLaunch,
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
    expect(await rowOf(mod.store, instB)).toMatchObject({
      holder: null,
      status: "detached",
    });

    stopGateA.resolve();
    await Promise.all(tracked);
    await supervisor.shutdown("done");
    expect(await rowOf(mod.store, instA)).toMatchObject({
      enabled: true,
      holder: null,
      startAttempts: 1,
      status: "idle",
    });
  });

  it("gives two single-host supervisors over one store different holders, so recovery from B takes over the row A left while B's own live row stays untouched", async () => {
    const mod = await createCloudModuleFixture({
      installationName: "seed-4",
      moduleName: "ownership-4",
    });
    const v1 = mod.version;
    const nowMs = Date.parse("2026-11-28T12:00:00.000Z");
    const supervisorA = supervisorFor(mod);
    const supervisorB = supervisorFor(mod);
    const holderA = supervisorA.ownership.holder;
    const holderB = supervisorB.ownership.holder;
    expect(holderA).not.toBe(holderB);

    const instA = installationIdSchema.parse("single-host-a");
    const instB = installationIdSchema.parse("single-host-b");
    for (const id of [instA, instB]) {
      await mod.store.createInstallation({ id, now: nowMs, version: v1 });
    }
    await supervisorA.start({
      expectedGeneration: 0,
      installationId: instA,
      launch: noFilesLaunch,
    });
    await supervisorB.start({
      expectedGeneration: 0,
      installationId: instB,
      launch: noFilesLaunch,
    });
    expect(await rowOf(mod.store, instA)).toMatchObject({
      holder: holderA,
      status: "active",
    });
    const rowB = await rowOf(mod.store, instB);
    expect(rowB).toMatchObject({ holder: holderB, status: "active" });

    const recovery = createModuleRuntimeRecovery({
      store: mod.store,
      supervisor: supervisorB,
    });
    await recovery.recover();

    expect(await rowOf(mod.store, instA)).toMatchObject({
      enabled: true,
      generation: 2,
      holder: null,
      runtimeInstanceId: null,
      startAttempts: 0,
      status: "idle",
    });
    expect(await rowOf(mod.store, instB)).toEqual(rowB);

    expect(
      await recovery.recover({ launch: () => Promise.resolve(noFilesLaunch) })
    ).toEqual([{ installationId: instA, kind: "started" }]);
    expect(await rowOf(mod.store, instA)).toMatchObject({
      generation: 3,
      holder: holderB,
      status: "active",
    });
    expect(await rowOf(mod.store, instB)).toEqual(rowB);

    await supervisorA.shutdown("stale boot");
    expect(await rowOf(mod.store, instA)).toMatchObject({
      generation: 3,
      holder: holderB,
      status: "active",
    });
    await supervisorB.shutdown("done");
  });

  it.each([
    { ownership: { kind: "single-host" } },
    {
      ownership: {
        holder: "lease-host",
        kind: "lease",
        renewIntervalMs: 30_000,
        ttlMs: 60_000,
      },
    },
    {
      ownership: {
        kind: "process",
        liveness: { identity: () => liveA, isGone: () => false },
      },
    },
    {
      ownership: {
        holder: "custom-host",
        isOwnerDead: () => false,
        kind: "custom",
      },
    },
  ] satisfies readonly { readonly ownership: ModuleOwnershipPolicy }[])(
    "writes the supervisor's non-null holder on every starting, active, and stopping row under the $ownership.kind policy, and none on idle or detached rows",
    async ({ ownership }) => {
      const mod = await createCloudModuleFixture({
        installationName: "seed-5",
        moduleName: "ownership-5",
      });
      const v1 = mod.version;
      const installationId = installationIdSchema.parse(
        `holder-${ownership.kind}`
      );
      await mod.store.createInstallation({
        id: installationId,
        now: Date.now(),
        version: v1,
      });
      const startGate = Promise.withResolvers<void>();
      const stopGate = Promise.withResolvers<void>();
      const supervisor = supervisorFor(mod, {
        ownership,
        runtime: detachableRuntime({
          started: startGate.promise,
          stopped: stopGate.promise,
        }),
      });
      const { holder } = supervisor.ownership;
      expect(typeof holder).toBe("string");
      expect(holder.length).toBeGreaterThan(0);
      const row = () => rowOf(mod.store, installationId);

      const starting = supervisor.start({
        expectedGeneration: 0,
        installationId,
        launch: noFilesLaunch,
      });
      await vi.waitFor(async () => {
        expect(await row()).toMatchObject({ holder, status: "starting" });
      });
      startGate.resolve();
      await starting;
      expect(await row()).toMatchObject({ holder, status: "active" });

      await supervisor.detach({ installationId, reason: "turn-end" });
      expect(await row()).toMatchObject({
        holder: null,
        leaseExpiresAt: null,
        status: "detached",
      });

      await supervisor.attach({ installationId });
      expect(await row()).toMatchObject({ holder, status: "active" });

      const stopping = supervisor.stop({ installationId, reason: "done" });
      await vi.waitFor(async () => {
        expect(await row()).toMatchObject({ holder, status: "stopping" });
      });
      stopGate.resolve();
      await stopping;
      expect(await row()).toMatchObject({
        holder: null,
        leaseExpiresAt: null,
        status: "idle",
      });
      await supervisor.shutdown("done");
    }
  );

  it("makes a restarted lease replica with the same holder name wait for its old lease to expire before recovery takes the row over", async () => {
    const mod = await createCloudModuleFixture({
      installationName: "seed-6",
      moduleName: "ownership-6",
    });
    const v1 = mod.version;
    const installationId = installationIdSchema.parse("same-holder-inst");
    let nowMs = Date.parse("2026-11-28T12:00:00.000Z");
    const oldLease = nowMs + 60_000;

    await mod.store.createInstallation({
      id: installationId,
      now: nowMs,
      version: v1,
    });
    await mod.store.startInstallation({
      by: "user",
      expectedGeneration: 0,
      holder: "replica-a",
      installationId,
      leaseExpiresAt: oldLease,
      now: nowMs,
    });
    await mod.store.settleInstallation({
      expectedGeneration: 1,
      holder: "replica-a",
      installationId,
      leaseExpiresAt: oldLease,
      now: nowMs,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-old-boot"),
      to: "active",
    });

    const restarted = supervisorFor(mod, {
      now: () => nowMs,
      ownership: {
        holder: "replica-a",
        kind: "lease",
        renewIntervalMs: 30_000,
        ttlMs: 60_000,
      },
    });
    expect(restarted.ownership.holder).toBe("replica-a");
    const recovery = createModuleRuntimeRecovery({
      now: () => nowMs,
      store: mod.store,
      supervisor: restarted,
    });

    nowMs += 30_000;
    await recovery.recover();
    expect(await rowOf(mod.store, installationId)).toMatchObject({
      generation: 1,
      holder: "replica-a",
      leaseExpiresAt: oldLease,
      runtimeInstanceId: "rt-old-boot",
      status: "active",
    });

    nowMs += 31_000;
    await recovery.recover();
    expect(await rowOf(mod.store, installationId)).toMatchObject({
      enabled: true,
      generation: 2,
      holder: null,
      leaseExpiresAt: null,
      runtimeInstanceId: null,
      status: "idle",
    });
    await restarted.shutdown("done");
  });

  it("keeps renewing a running Program's lease when a user stop cannot record its claim", async () => {
    const fixture = await createCloudModuleFixture({
      installationName: "stop-claim-outage",
      moduleName: "stop-claim-outage-mod",
    });
    const services = createServiceSpies();
    const platform = createModulePlatform({
      artifacts: fixture.artifacts,
      containers: wrapContainerServices(
        createContainers({
          driver: createCloudFakeDriver(),
          holder: "replica-a",
          instanceLabel: "stop-claim-outage",
          mountTargetRoot: "/foundry",
          store: new MemoryContainerStore(),
        }),
        services.startService,
        services.stopService
      ),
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
    vi.spyOn(fixture.store, "stopInstallation").mockRejectedValueOnce(
      new Error("store unavailable")
    );
    const renewals = vi.spyOn(fixture.store, "renewInstallationLease");

    await expect(
      platform.programs.stop({
        installationId: fixture.installationId,
        reason: "User stopped it",
      })
    ).rejects.toThrow("store unavailable");
    await new Promise((resolve) => setTimeout(resolve, 90));

    expect(renewals).toHaveBeenCalled();
    expect(
      await platform.programs.active(fixture.installationId)
    ).not.toBeNull();
    await platform.programs.shutdown("done");
  });
});
