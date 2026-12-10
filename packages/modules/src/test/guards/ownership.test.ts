import {
  createPortableProcess,
  type OwnerLiveness,
  PORTABLE_OWNER_LIVENESS,
} from "@foundry/lib/process-identity";
import {
  createModuleVersions,
  defineModule,
  type InstallationId,
  installationIdSchema,
  Modules,
  moduleIdSchema,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import type {
  ModuleGateway,
  ModuleGatewayClose,
} from "@foundry/modules/gateway";
import {
  createModulePlatform,
  createModuleProgramSupervisor,
  createModuleRuntimeRecovery,
  decodeProcessHolder,
  encodeProcessHolder,
  type ModuleOwnershipPolicy,
  type ModuleProgramRuntimeAdapter,
  type ModuleProgramRuntimeHandle,
  type WaitUntil,
} from "@foundry/modules/platform";
import { createContainers } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createCloudFakeDriver } from "@foundry/sandbox/testing";
import { describe, expect, it, vi } from "vitest";
import {
  createIdleTransport,
  createServiceSpies,
  createStubFiles,
  wrapContainerServices,
} from "../helpers/cloud-runtime";
import {
  moduleFixture,
  PROGRAM_FILES,
  VALID_MANIFEST,
} from "../helpers/module-fixture";

describe("ownership", () => {
  const T0 = Date.parse("2026-11-28T12:00:00.000Z");
  const resources = { cpus: 1, memoryBytes: 256 * 1024 * 1024 } as const;
  const programLaunch = { files: "installation", resources } as const;
  const filelessLaunch = { files: "none", resources } as const;
  const liveA = createPortableProcess({ id: () => "live-a", now: () => 1 });
  const liveB = createPortableProcess({ id: () => "live-b", now: () => 2 });
  let runtimes = 0;

  function interceptable(target: Modules) {
    const overrides = new Map<PropertyKey, unknown>();
    const value = new Proxy(target, {
      get(object, property) {
        const member: unknown = Reflect.get(object, property, object);
        if (typeof member !== "function") {
          return member;
        }
        return (...args: unknown[]) => {
          const override = overrides.get(property);
          overrides.delete(property);
          const call = (override ?? member) as (...input: unknown[]) => unknown;
          return call.apply(object, args);
        };
      },
    });
    return {
      once<K extends keyof Modules>(key: K, override: Modules[K]) {
        overrides.set(key, override);
      },
      value,
    };
  }

  async function registered(...names: readonly string[]) {
    const { artifact, content, system } = await moduleFixture({
      files: {
        ...PROGRAM_FILES,
        "source/foundry.module.json": { bytes: JSON.stringify(VALID_MANIFEST) },
      },
    });
    const registry = new Modules({
      artifactOfContent: async (id) =>
        (await system.getContent(id))?.artifactId ?? null,
    });
    const module = defineModule({
      artifact,
      id: moduleIdSchema.parse("ownership"),
    });
    await registry.registerModule({ module });
    const versions = createModuleVersions({
      artifacts: system,
      store: registry,
    });
    const version = await versions.get({
      contentId: content.id,
      moduleId: module.id,
    });
    if (version === null) {
      throw new Error("Expected the published Version");
    }
    const ids: InstallationId[] = [];
    for (const name of names) {
      const id = installationIdSchema.parse(name);
      await registry.createInstallation({ id, now: T0, version });
      ids.push(id);
    }
    const faults = interceptable(registry);
    return {
      artifacts: system,
      faults,
      ids,
      registry,
      store: faults.value,
      version,
      versions,
    };
  }

  type Registered = Awaited<ReturnType<typeof registered>>;

  const rowOf = async (registry: Modules, id: InstallationId) =>
    (await registry.getGatewayContext(id))?.installation;

  const idleGateway: ModuleGateway = {
    connect: () =>
      Promise.resolve({
        close: () => Promise.resolve(),
        closed: new Promise<ModuleGatewayClose>(() => undefined),
        mode: "runtime" as const,
        publishCatalogChange: () => Promise.resolve(),
      }),
    connectDevelopment: () => Promise.reject(new Error("unused")),
  };

  function detachableRuntime(): ModuleProgramRuntimeAdapter {
    const handle = (
      runtimeInstanceId: ModuleProgramRuntimeHandle["runtimeInstanceId"]
    ): ModuleProgramRuntimeHandle => ({
      detach: () => Promise.resolve(),
      programOrigin: "http://program.test",
      runtimeInstanceId,
      stop: () => Promise.resolve(),
      transport: createIdleTransport().transport,
    });
    return {
      attach: ({ runtimeInstanceId }) =>
        Promise.resolve(handle(runtimeInstanceId)),
      start: () => {
        runtimes += 1;
        return Promise.resolve(
          handle(runtimeInstanceIdSchema.parse(`rt-ownership-${runtimes}`))
        );
      },
    };
  }

  function supervisorOver(
    host: Registered,
    input: {
      readonly gateway?: ModuleGateway;
      readonly now?: () => number;
      readonly ownership?: ModuleOwnershipPolicy;
      readonly runtime?: ModuleProgramRuntimeAdapter;
      readonly waitUntil?: WaitUntil;
    } = {}
  ) {
    return createModuleProgramSupervisor({
      files: createStubFiles(),
      gateway: input.gateway ?? idleGateway,
      removeContainer: () => Promise.resolve(),
      runtime: input.runtime ?? detachableRuntime(),
      stopRetainedContainer: () => Promise.resolve(),
      store: host.store,
      versions: host.versions,
      ...(input.now === undefined ? {} : { now: input.now }),
      ...(input.ownership === undefined ? {} : { ownership: input.ownership }),
      ...(input.waitUntil === undefined ? {} : { waitUntil: input.waitUntil }),
    });
  }

  function recoveryFor(
    host: Registered,
    supervisor: ReturnType<typeof supervisorOver>,
    now?: () => number
  ) {
    return createModuleRuntimeRecovery({
      store: host.store,
      supervisor,
      ...(now === undefined ? {} : { now }),
    });
  }

  async function leftActive(
    host: Registered,
    id: InstallationId,
    holder: string,
    leaseExpiresAt: number,
    runtime: string
  ) {
    const held = { holder, installationId: id, leaseExpiresAt, now: T0 };
    const started = await host.registry.startInstallation({
      ...held,
      by: "user",
      expectedGeneration: 0,
    });
    return await host.registry.settleInstallation({
      ...held,
      expectedGeneration: started.generation,
      runtimeInstanceId: runtimeInstanceIdSchema.parse(runtime),
      to: "active",
    });
  }

  async function replicas(
    name: string,
    ownershipA: ModuleOwnershipPolicy,
    ownershipB: ModuleOwnershipPolicy,
    renewal: { readonly realClock?: boolean } = {}
  ) {
    const host = await registered(`${name}-installation`);
    const [id] = host.ids;
    if (id === undefined) {
      throw new Error("Expected an Installation");
    }
    const driver = createCloudFakeDriver();
    const containerStore = new MemoryContainerStore();
    const { startService, stopService } = createServiceSpies();
    let clock = T0;
    const platformFor = (holder: string, ownership: ModuleOwnershipPolicy) =>
      createModulePlatform({
        artifacts: host.artifacts,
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
        fetch: () => Promise.resolve(new Response("ok")),
        files: createStubFiles(),
        lifetime: { ttlMs: 300_000, whenReleased: "keep" },
        ownership,
        providers: [],
        store: host.store,
        transport: {
          connect: () => Promise.resolve(createIdleTransport().transport),
        },
        ...(renewal.realClock === true ? {} : { now: () => clock }),
      });
    return {
      advance: (ms: number) => {
        clock += ms;
      },
      containerStopped: () => driver.handles[0]?.stopped,
      host,
      id,
      platformA: platformFor(`${name}-a`, ownershipA),
      platformB: platformFor(`${name}-b`, ownershipB),
      row: () => rowOf(host.registry, id),
    };
  }

  it("keeps renewing a live lease past its first expiry, even through a stop that could not be recorded, so another replica's recovery leaves it alone", async () => {
    const { host, id, platformA, row } = await replicas(
      "renewing",
      { holder: "replica-a", kind: "lease", renewIntervalMs: 10, ttlMs: 100 },
      { holder: "unused", kind: "lease", ttlMs: 100 },
      { realClock: true }
    );
    const started = await platformA.programs.start({
      expectedGeneration: 0,
      installationId: id,
      launch: programLaunch,
    });
    const firstLease = (await row())?.leaseExpiresAt ?? 0;
    expect(firstLease, "leased on start").toBeGreaterThan(0);

    host.faults.once("stopInstallation", () =>
      Promise.reject(new Error("store unavailable"))
    );
    await expect(
      platformA.programs.stop({ installationId: id, reason: "User stopped" }),
      "a stop whose claim cannot be recorded"
    ).rejects.toThrow("store unavailable");

    await vi.waitFor(
      async () => {
        expect(Date.now(), "past the first lease").toBeGreaterThan(firstLease);
        expect((await row())?.leaseExpiresAt, "renewed").toBeGreaterThan(
          firstLease
        );
      },
      { interval: 10, timeout: 5000 }
    );
    expect(
      await platformA.programs.active(id),
      "still running after the failed stop"
    ).not.toBeNull();

    const replicaB = supervisorOver(host, {
      ownership: { holder: "replica-b", kind: "lease", ttlMs: 100 },
    });
    expect(
      await recoveryFor(host, replicaB).recover(),
      "another replica's recovery"
    ).toEqual([]);
    expect(await row(), "left to its holder").toMatchObject({
      generation: started.generation,
      holder: "replica-a",
      status: "active",
    });

    await platformA.programs.stop({ installationId: id, reason: "done" });
    expect(await row(), "stopped once the store is back").toMatchObject({
      enabled: false,
      holder: null,
      status: "idle",
    });
    await replicaB.shutdown("done");
  });

  it("hands a lease-held Program between replicas only once its holder lets go or its lease runs out", async () => {
    const lease = {
      kind: "lease",
      renewIntervalMs: 30_000,
      ttlMs: 60_000,
    } as const;
    const handoff = await replicas(
      "handoff",
      { ...lease, holder: "iso-a" },
      { ...lease, holder: "iso-b" }
    );
    const { id, platformA, platformB, row } = handoff;

    const started = await platformA.programs.start({
      expectedGeneration: 0,
      installationId: id,
      launch: programLaunch,
    });
    await expect(
      platformB.programs.attach({ installationId: id }),
      "B attaching over A's live lease"
    ).rejects.toMatchObject({ code: "attach-failed" });
    expect(await row(), "still A's").toMatchObject({
      holder: "iso-a",
      status: "active",
    });

    await platformA.programs.detach({ installationId: id, reason: "turn-end" });
    await platformB.recovery.recover();
    expect(await row(), "detached, untouched by B's recovery").toMatchObject({
      generation: started.generation,
      holder: null,
      leaseExpiresAt: null,
      status: "detached",
    });

    expect(
      await platformB.programs.attach({ installationId: id }),
      "B attaches the same Program"
    ).toEqual(started);
    expect(await row(), "B's").toMatchObject({
      generation: started.generation,
      holder: "iso-b",
      status: "active",
    });
    await expect(
      platformA.programs.attach({ installationId: id }),
      "A attaching over B's live lease"
    ).rejects.toMatchObject({ code: "attach-failed" });

    handoff.advance(65_000);
    expect(
      await platformA.programs.attach({ installationId: id }),
      "A attaches once B's lease runs out"
    ).toEqual(started);
    expect(await row(), "A's again").toMatchObject({
      generation: started.generation,
      holder: "iso-a",
      status: "active",
    });

    await platformB.programs.shutdown("done-b");
    expect(await row(), "B's shutdown leaves A's Program").toMatchObject({
      holder: "iso-a",
      status: "active",
    });
    await platformA.programs.stop({ installationId: id, reason: "done-a" });
  });

  it.each([
    {
      a: { holder: "iso-a", kind: "lease", ttlMs: 60_000 },
      b: { holder: "iso-b", kind: "lease", ttlMs: 60_000 },
      kind: "lease",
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
      kind: "process",
    },
    { a: { kind: "single-host" }, b: { kind: "single-host" }, kind: "single" },
    {
      a: { holder: "custom-a", isOwnerDead: () => false, kind: "custom" },
      b: { holder: "custom-b", isOwnerDead: () => false, kind: "custom" },
      kind: "custom",
    },
  ] satisfies readonly {
    readonly a: ModuleOwnershipPolicy;
    readonly b: ModuleOwnershipPolicy;
    readonly kind: string;
  }[])(
    "leaves a detached Program running for another replica to attach or stop under $kind ownership",
    async ({ a, b, kind }) => {
      const handoff = await replicas(`detached-${kind}`, a, b);
      const { id, platformA, platformB, row } = handoff;
      const holderB = platformB.programs.ownership.holder;
      expect(holderB, "distinct holders").not.toBe(
        platformA.programs.ownership.holder
      );
      const recoverWithLaunch = () =>
        platformB.recovery.recover({
          launch: () => Promise.resolve(programLaunch),
        });

      const started = await platformA.programs.start({
        expectedGeneration: 0,
        installationId: id,
        launch: programLaunch,
      });
      await platformA.programs.detach({
        installationId: id,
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
      expect(await row(), "detached").toMatchObject(detached);

      expect(await recoverWithLaunch(), "recovery right away").toEqual([]);
      handoff.advance(65_000);
      expect(await recoverWithLaunch(), "recovery after a lease").toEqual([]);
      expect(
        await platformB.recovery.recover(),
        "recovery with no launch"
      ).toEqual([]);
      expect(await row(), "still detached").toMatchObject(detached);
      expect(handoff.containerStopped(), "still running").toBe(false);

      expect(
        await platformB.programs.attach({ installationId: id }),
        "attached by B"
      ).toEqual(started);
      expect(await row(), "B's").toMatchObject({
        generation: started.generation,
        holder: holderB,
        runtimeInstanceId: started.runtimeInstanceId,
        status: "active",
      });

      await platformB.programs.detach({
        installationId: id,
        reason: "turn-end",
      });
      await platformA.programs.stop({
        installationId: id,
        reason: "operator disabled",
      });
      expect(await row(), "stopped by A without attaching").toMatchObject({
        enabled: false,
        holder: null,
        runtimeInstanceId: null,
        status: "idle",
      });
      expect(handoff.containerStopped(), "container stopped").toBe(true);
      await platformA.programs.shutdown("done-a");
      await platformB.programs.shutdown("done-b");
    }
  );

  it("loses a recovery take-over to a holder that renews its lease between the read and the take-over", async () => {
    const host = await registered("renewed-installation");
    const [id] = host.ids;
    if (id === undefined) {
      throw new Error("Expected an Installation");
    }
    await leftActive(host, id, "replica-a", T0 - 1000, "rt-race");
    let renewed = false;
    host.faults.once("stopInstallation", async (input) => {
      await host.registry.renewInstallationLease({
        expectedGeneration: 1,
        holder: "replica-a",
        installationId: id,
        leaseExpiresAt: T0 + 60_000,
        now: T0,
      });
      renewed = input.by === "takeover";
      return host.registry.stopInstallation(input);
    });
    const replicaB = supervisorOver(host, {
      now: () => T0,
      ownership: { holder: "replica-b", kind: "lease", ttlMs: 60_000 },
    });

    expect(
      await recoveryFor(host, replicaB, () => T0).recover(),
      "recovery over the lapsed lease"
    ).toEqual([]);

    expect(renewed, "renewed during the take-over").toBe(true);
    expect(await rowOf(host.registry, id), "kept by its holder").toMatchObject({
      generation: 1,
      holder: "replica-a",
      leaseExpiresAt: T0 + 60_000,
      runtimeInstanceId: "rt-race",
      status: "active",
    });
    await replicaB.shutdown("done");
  });

  it("takes over only a holder whose process is known to be gone, treating unknown liveness and a holder without a lease as alive", async () => {
    const host = await registered("portable", "lease-less", "dead");
    const [portableId, leaseLessId, deadId] = host.ids;
    if (
      portableId === undefined ||
      leaseLessId === undefined ||
      deadId === undefined
    ) {
      throw new Error("Expected three Installations");
    }
    const startedBy = (id: InstallationId, holder: string) =>
      host.registry.startInstallation({
        by: "user",
        expectedGeneration: 0,
        holder,
        installationId: id,
        leaseExpiresAt: null,
        now: T0,
      });
    const recoverWith = async (ownership: ModuleOwnershipPolicy) => {
      const supervisor = supervisorOver(host, { now: () => T0, ownership });
      await recoveryFor(host, supervisor, () => T0).recover();
      await supervisor.shutdown("done");
      return supervisor.ownership.holder;
    };
    const portableOwner = createPortableProcess({
      id: () => "portable-alive",
      now: () => 1,
    });
    const portableHolder = encodeProcessHolder(portableOwner);
    expect(decodeProcessHolder(portableHolder), "holder round trip").toEqual(
      portableOwner
    );
    await startedBy(portableId, portableHolder);
    await startedBy(leaseLessId, "replica-without-lease");
    const stillStarting = async (stage: string) => {
      expect(await rowOf(host.registry, portableId), stage).toMatchObject({
        generation: 1,
        holder: portableHolder,
        status: "starting",
      });
      expect(await rowOf(host.registry, leaseLessId), stage).toMatchObject({
        generation: 1,
        holder: "replica-without-lease",
        status: "starting",
      });
    };

    expect(
      await recoverWith({ kind: "process", liveness: PORTABLE_OWNER_LIVENESS }),
      "a portable recoverer's own holder"
    ).not.toBe(portableHolder);
    await stillStarting("after a recovery that cannot tell liveness");

    expect(
      await recoverWith({ holder: "replica-b", kind: "lease", ttlMs: 60_000 }),
      "a lease recoverer's holder"
    ).toBe("replica-b");
    await stillStarting("after a lease recovery");

    const deadOwner = createPortableProcess({ id: () => "dead", now: () => 2 });
    await startedBy(deadId, encodeProcessHolder(deadOwner));
    const liveness: OwnerLiveness = {
      identity: () => liveA,
      isGone: (owner) => owner.started === deadOwner.started,
    };
    await recoverWith({ kind: "process", liveness });

    expect(
      await rowOf(host.registry, deadId),
      "a gone process taken over"
    ).toMatchObject({
      enabled: true,
      generation: 2,
      holder: null,
      startAttempts: 1,
      status: "idle",
    });
    await stillStarting("after a recovery that knows one process is gone");
  });

  it("lets a detach finish while another Program's unexpected close is still tearing down, and settles that one idle with one attempt spent", async () => {
    const host = await registered("dropped", "detaching");
    const [droppedId, detachingId] = host.ids;
    if (droppedId === undefined || detachingId === undefined) {
      throw new Error("Expected two Installations");
    }
    const droppedClosed = Promise.withResolvers<ModuleGatewayClose>();
    const detachingClosed = Promise.withResolvers<ModuleGatewayClose>();
    const droppedStop = Promise.withResolvers<void>();
    const tracked: Promise<unknown>[] = [];
    const supervisor = supervisorOver(host, {
      gateway: {
        connect: ({ runtime }) =>
          Promise.resolve({
            close: () => {
              if (runtime.installationId === detachingId) {
                detachingClosed.resolve({
                  code: "transport-closed",
                  reason: "detached",
                });
              }
              return Promise.resolve();
            },
            closed:
              runtime.installationId === droppedId
                ? droppedClosed.promise
                : detachingClosed.promise,
            mode: "runtime" as const,
            publishCatalogChange: () => Promise.resolve(),
          }),
        connectDevelopment: () => Promise.reject(new Error("unused")),
      },
      ownership: { holder: "iso-race", kind: "lease", ttlMs: 60_000 },
      runtime: {
        start: ({ installationId: id }) => {
          runtimes += 1;
          return Promise.resolve({
            detach: () => Promise.resolve(),
            programOrigin: "http://127.0.0.1:3000",
            runtimeInstanceId: runtimeInstanceIdSchema.parse(
              `rt-race-${runtimes}`
            ),
            stop: () =>
              id === droppedId ? droppedStop.promise : Promise.resolve(),
            transport: createIdleTransport().transport,
          });
        },
      },
      waitUntil: (promise) => {
        tracked.push(promise);
      },
    });
    for (const id of [droppedId, detachingId]) {
      await supervisor.start({
        expectedGeneration: 0,
        installationId: id,
        launch: filelessLaunch,
      });
    }

    droppedClosed.resolve({
      code: "transport-closed",
      reason: "Socket dropped",
    });
    await vi.waitFor(() => {
      expect(tracked.length, "teardown tracked").toBeGreaterThan(0);
    });
    await expect(
      Promise.race([
        supervisor.detach({ installationId: detachingId, reason: "turn-end" }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("detach deadlocked")), 500)
        ),
      ]),
      "a detach during the teardown"
    ).resolves.toBeUndefined();
    expect(await rowOf(host.registry, detachingId), "detached").toMatchObject({
      holder: null,
      status: "detached",
    });

    droppedStop.resolve();
    await Promise.all(tracked);
    await supervisor.shutdown("done");
    expect(
      await rowOf(host.registry, droppedId),
      "the dropped Program settled"
    ).toMatchObject({
      enabled: true,
      holder: null,
      startAttempts: 1,
      status: "idle",
    });
  });

  it("gives each single-host boot its own holder, so recovery takes over only the other boot's rows and the stale boot's shutdown leaves them alone", async () => {
    const host = await registered("first-boot", "second-boot");
    const [firstId, secondId] = host.ids;
    if (firstId === undefined || secondId === undefined) {
      throw new Error("Expected two Installations");
    }
    const first = supervisorOver(host);
    const second = supervisorOver(host);
    const secondHolder = second.ownership.holder;
    expect(first.ownership.holder, "distinct holders").not.toBe(secondHolder);
    await first.start({
      expectedGeneration: 0,
      installationId: firstId,
      launch: filelessLaunch,
    });
    await second.start({
      expectedGeneration: 0,
      installationId: secondId,
      launch: filelessLaunch,
    });
    const secondRow = await rowOf(host.registry, secondId);
    expect(secondRow, "second boot's own").toMatchObject({
      holder: secondHolder,
      status: "active",
    });
    const recovery = recoveryFor(host, second);

    await recovery.recover();
    expect(
      await rowOf(host.registry, firstId),
      "first boot's taken over"
    ).toMatchObject({
      enabled: true,
      generation: 2,
      holder: null,
      runtimeInstanceId: null,
      startAttempts: 0,
      status: "idle",
    });
    expect(
      await rowOf(host.registry, secondId),
      "own row untouched by recovery"
    ).toEqual(secondRow);

    expect(
      await recovery.recover({ launch: () => Promise.resolve(filelessLaunch) }),
      "a recovery that relaunches"
    ).toEqual([{ installationId: firstId, kind: "started" }]);
    const relaunched = {
      generation: 3,
      holder: secondHolder,
      status: "active",
    };
    expect(
      await rowOf(host.registry, firstId),
      "relaunched by the second boot"
    ).toMatchObject(relaunched);
    expect(
      await rowOf(host.registry, secondId),
      "own row untouched by a relaunch"
    ).toEqual(secondRow);

    await first.shutdown("stale boot");
    expect(
      await rowOf(host.registry, firstId),
      "after the stale boot's shutdown"
    ).toMatchObject(relaunched);
    await second.shutdown("done");
  });

  it("makes a restarted lease replica with the same holder name wait out its old lease before taking the row over", async () => {
    const host = await registered("same-holder");
    const [id] = host.ids;
    if (id === undefined) {
      throw new Error("Expected an Installation");
    }
    let clock = T0;
    const oldLease = T0 + 60_000;
    await leftActive(host, id, "replica-a", oldLease, "rt-old-boot");
    const restarted = supervisorOver(host, {
      now: () => clock,
      ownership: {
        holder: "replica-a",
        kind: "lease",
        renewIntervalMs: 30_000,
        ttlMs: 60_000,
      },
    });
    expect(restarted.ownership.holder, "same holder name").toBe("replica-a");
    const recovery = recoveryFor(host, restarted, () => clock);

    clock += 30_000;
    await recovery.recover();
    expect(
      await rowOf(host.registry, id),
      "inside the old lease"
    ).toMatchObject({
      generation: 1,
      holder: "replica-a",
      leaseExpiresAt: oldLease,
      runtimeInstanceId: "rt-old-boot",
      status: "active",
    });

    clock += 31_000;
    await recovery.recover();
    expect(await rowOf(host.registry, id), "after the old lease").toMatchObject(
      {
        enabled: true,
        generation: 2,
        holder: null,
        leaseExpiresAt: null,
        runtimeInstanceId: null,
        status: "idle",
      }
    );
    await restarted.shutdown("done");
  });
});
