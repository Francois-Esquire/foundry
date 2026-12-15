import { createPortableProcess } from "@foundry/lib/process-identity";
import {
  createModuleVersions,
  ensureInstallation,
  type Installation,
  type InstallationId,
  installationIdSchema,
  type RuntimeInstanceId,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import type {
  ModuleGatewayClose,
  ModuleGatewaySession,
  ModuleTransport,
} from "@foundry/modules/gateway";
import {
  type CreateModuleProgramSupervisorOptions,
  createModuleProgramSupervisor,
  createModuleRuntimeRecovery,
  encodeProcessHolder,
  type ModuleOwnershipPolicy,
  type ModuleProgramRuntimeAdapter,
  type ModuleProgramRuntimeHandle,
  type ModuleProgramSupervisor,
  resolveModuleOwnership,
} from "@foundry/modules/platform";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  forecastInstallationId,
  launch,
  type PlatformHost,
  platformHost,
} from "../helpers/platform-host";

describe("supervision", () => {
  const hosts: PlatformHost[] = [];
  const supervisors: ModuleProgramSupervisor[] = [];

  afterEach(async () => {
    await Promise.allSettled(
      supervisors.splice(0).map((supervisor) => supervisor.shutdown("done"))
    );
    await Promise.all(hosts.splice(0).map((created) => created.dispose()));
  });

  const OBSERVATION_MS = 20;
  const LEASE_A = {
    holder: "replica-a",
    kind: "lease",
    renewIntervalMs: 30_000,
    ttlMs: 60_000,
  } as const satisfies ModuleOwnershipPolicy;
  const LEASE_B = { ...LEASE_A, holder: "replica-b" } as const;
  const LIVE_HOST = createPortableProcess({
    id: () => "supervised-host",
    now: () => 1,
  });
  const PROCESS = {
    kind: "process",
    liveness: { identity: () => LIVE_HOST, isGone: () => false },
  } as const satisfies ModuleOwnershipPolicy;
  const relaunch = () => Promise.resolve(launch);
  const never = () => new Promise<void>(() => undefined);
  const unusedStart = () => Promise.reject(new Error("unused"));
  const elapse = (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });

  function within<T>(promise: Promise<T>, ms = 1000): Promise<T> {
    return Promise.race([
      promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`still waiting after ${ms}ms`)), ms)
      ),
    ]);
  }

  function idleAt(generation: number, startAttempts = 0) {
    return {
      enabled: true,
      generation,
      holder: null,
      leaseExpiresAt: null,
      runtimeInstanceId: null,
      startAttempts,
      status: "idle",
    };
  }

  function idleTransport() {
    const closed = Promise.withResolvers<void>();
    let greeted = false;
    const transport = {
      close: vi.fn(() => {
        closed.resolve();
        return Promise.resolve();
      }),
      closed: closed.promise,
      incoming: {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            if (!greeted) {
              greeted = true;
              return Promise.resolve({
                done: false,
                value: { kind: "ready", mode: "runtime", protocol: 1 },
              });
            }
            return closed.promise.then(() => ({
              done: true as const,
              value: undefined,
            }));
          },
          return: () =>
            Promise.resolve({ done: true as const, value: undefined }),
        }),
      },
      send: vi.fn(() => Promise.resolve()),
    } satisfies ModuleTransport;
    return transport;
  }

  function programHandle(
    runtimeInstanceId: RuntimeInstanceId,
    overrides: Partial<ModuleProgramRuntimeHandle> = {}
  ) {
    return {
      detach: vi.fn(() => Promise.resolve()),
      programOrigin: "http://127.0.0.1:3000",
      runtimeInstanceId,
      stop: vi.fn(() => Promise.resolve()),
      transport: idleTransport(),
      ...overrides,
    };
  }

  function gatewaySession(
    closeSession: () => Promise<void> = () => Promise.resolve()
  ) {
    const closed = Promise.withResolvers<ModuleGatewayClose>();
    const session = {
      close: vi.fn(closeSession),
      closed: closed.promise,
      mode: "runtime",
      publishCatalogChange: () => Promise.resolve(),
    } satisfies ModuleGatewaySession;
    return {
      drop: (reason: string) =>
        closed.resolve({ code: "transport-closed", reason }),
      session,
    };
  }

  type Registry = PlatformHost["registry"];

  function startUnder(
    registry: Registry,
    input: {
      readonly expectedGeneration?: number;
      readonly holder: string;
      readonly installationId: InstallationId;
      readonly leaseExpiresAt?: number | null;
      readonly now?: number;
    }
  ): Promise<Installation> {
    return registry.startInstallation({
      by: "user",
      expectedGeneration: input.expectedGeneration ?? 0,
      holder: input.holder,
      installationId: input.installationId,
      leaseExpiresAt: input.leaseExpiresAt ?? null,
      now: input.now ?? Date.now(),
    });
  }

  async function idleEnabled(registry: Registry, id: InstallationId) {
    const now = Date.now();
    const holder = "seed-host";
    const starting = await startUnder(registry, {
      holder,
      installationId: id,
      now,
    });
    const stopping = await registry.stopInstallation({
      by: "release",
      expectedGeneration: starting.generation,
      holder,
      installationId: id,
      leaseExpiresAt: null,
      now,
    });
    return registry.settleInstallation({
      expectedGeneration: stopping.generation,
      holder,
      installationId: id,
      now,
      to: "stopped",
    });
  }

  async function supervised(
    options: {
      readonly attachable?: boolean;
      readonly closeSession?: () => Promise<void>;
      readonly handle?: Partial<ModuleProgramRuntimeHandle>;
      readonly ownership?: ModuleOwnershipPolicy;
      readonly start?: ModuleProgramRuntimeAdapter["start"];
      readonly stopRetainedContainer?: (containerId: string) => Promise<void>;
      readonly teardownObservationMs?: number;
    } = {}
  ) {
    const h = await platformHost();
    hosts.push(h);
    const { drop, session } = gatewaySession(options.closeSession);
    const handle = programHandle(
      runtimeInstanceIdSchema.parse("rt-supervised"),
      options.handle
    );
    const stopRetainedContainer = vi.fn(
      options.stopRetainedContainer ?? (() => Promise.resolve())
    );
    const versions = createModuleVersions({
      artifacts: h.artifacts,
      store: h.registry,
    });
    const supervisorFor = (
      ownership: ModuleOwnershipPolicy | undefined = options.ownership,
      overrides: Partial<CreateModuleProgramSupervisorOptions> = {}
    ) => {
      const supervisor = createModuleProgramSupervisor({
        files: h.files.value,
        gateway: {
          connect: () => Promise.resolve(session),
          connectDevelopment: () => Promise.reject(new Error("unused")),
        },
        ...(ownership === undefined ? {} : { ownership }),
        removeContainer: () => Promise.resolve(),
        runtime: {
          ...(options.attachable === true
            ? { attach: () => Promise.resolve(handle) }
            : {}),
          start: options.start ?? (() => Promise.resolve(handle)),
        },
        stopRetainedContainer,
        store: h.store.value,
        teardownObservationMs: options.teardownObservationMs ?? OBSERVATION_MS,
        versions,
        ...overrides,
      });
      supervisors.push(supervisor);
      return supervisor;
    };
    const supervisor = supervisorFor();
    const begin = (
      id: InstallationId = forecastInstallationId,
      generation = 0
    ) =>
      supervisor.start({
        expectedGeneration: generation,
        installationId: id,
        launch,
      });
    const install = (name: string) =>
      ensureInstallation({
        installationId: installationIdSchema.parse(name),
        now: 0,
        store: h.registry,
        version: h.v1,
      });
    return {
      begin,
      dropSession: drop,
      h,
      handle,
      install,
      session,
      stopRetainedContainer,
      supervisor,
      supervisorFor,
      versions,
    };
  }

  type Supervised = Awaited<ReturnType<typeof supervised>>;

  async function detachedRow() {
    const fixture = await supervised({ attachable: true, ownership: LEASE_A });
    const started = await fixture.begin();
    await fixture.supervisor.detach({
      installationId: forecastInstallationId,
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
    expect(await fixture.h.row(), "detached").toMatchObject(detached);
    return { ...fixture, detached, started };
  }

  function replicaB(
    fixture: Supervised,
    attach: NonNullable<ModuleProgramRuntimeAdapter["attach"]>,
    connect?: () => Promise<ModuleGatewaySession>
  ) {
    return fixture.supervisorFor(LEASE_B, {
      ...(connect === undefined
        ? {}
        : {
            gateway: {
              connect,
              connectDevelopment: () => Promise.reject(new Error("unused")),
            },
          }),
      runtime: { attach, start: unusedStart },
    });
  }

  async function takenOverBy(fixture: Supervised, holder: string) {
    const current = await fixture.h.row();
    return fixture.h.registry.attachInstallation({
      expectedGeneration: current?.generation ?? -1,
      expectedHolder: current?.holder ?? null,
      expectedLeaseExpiresAt: current?.leaseExpiresAt ?? null,
      holder,
      installationId: forecastInstallationId,
      leaseExpiresAt: Date.now() + 60_000,
      now: Date.now(),
      runtimeInstanceId:
        current?.runtimeInstanceId ?? runtimeInstanceIdSchema.parse("rt-none"),
    });
  }

  async function abandonedStart(h: PlatformHost, nowMs: number) {
    const starting = await startUnder(h.registry, {
      holder: "replica-gone",
      installationId: forecastInstallationId,
      leaseExpiresAt: nowMs - 1,
      now: nowMs - 60_000,
    });
    return h.registry.setInstallationContainerId({
      containerId: "container-gone",
      expectedGeneration: starting.generation,
      installationId: forecastInstallationId,
      now: nowMs - 60_000,
    });
  }

  it("returns from a stop and a shutdown within the observation window when a teardown or session close never settles", async () => {
    const stuckStop = await supervised({ handle: { stop: vi.fn(never) } });
    await stuckStop.begin();

    await expect(
      within(
        stuckStop.supervisor.stop({
          installationId: forecastInstallationId,
          reason: "operator",
        })
      ),
      "stop with a stuck teardown"
    ).rejects.toMatchObject({ code: "cleanup-pending" });
    await expect(
      within(stuckStop.supervisor.shutdown("host closing")),
      "shutdown with a stuck teardown"
    ).rejects.toMatchObject({ code: "cleanup-pending" });

    const stuckClose = await supervised({ closeSession: never });
    await stuckClose.begin();

    await within(
      stuckClose.supervisor.stop({
        installationId: forecastInstallationId,
        reason: "operator",
      })
    ).catch((error: unknown) => {
      expect(error, "stop with a stuck session close").toMatchObject({
        code: "cleanup-pending",
      });
    });

    await vi.waitFor(async () => {
      expect(
        await stuckClose.h.row(),
        "after a stop with a stuck session close"
      ).toMatchObject({ enabled: false, holder: null, status: "idle" });
    });
    expect(stuckClose.handle.stop, "container stopped").toHaveBeenCalled();
  });

  it("records a detach before a slow session close and refuses the row until the close finishes", async () => {
    const closing = Promise.withResolvers<void>();
    const fixture = await supervised({
      attachable: true,
      closeSession: () => closing.promise,
      ownership: LEASE_A,
    });
    const started = await fixture.begin();

    await expect(
      within(
        fixture.supervisor.detach({
          installationId: forecastInstallationId,
          reason: "turn-end",
        })
      ),
      "detach"
    ).rejects.toMatchObject({ code: "cleanup-pending" });
    expect(await fixture.h.row(), "while closing").toMatchObject({
      enabled: true,
      generation: started.generation,
      holder: null,
      leaseExpiresAt: null,
      runtimeInstanceId: started.runtimeInstanceId,
      status: "detached",
    });
    expect(
      fixture.handle.detach,
      "handle while closing"
    ).not.toHaveBeenCalled();
    await expect(
      fixture.supervisor.attach({ installationId: forecastInstallationId }),
      "attach while closing"
    ).rejects.toMatchObject({ code: "cleanup-pending" });
    await expect(
      fixture.supervisor.start({
        expectedGeneration: started.generation,
        installationId: forecastInstallationId,
        launch,
      }),
      "start while closing"
    ).rejects.toMatchObject({ code: "cleanup-pending" });

    closing.resolve();

    await vi.waitFor(async () => {
      await expect(
        fixture.supervisor.attach({ installationId: forecastInstallationId }),
        "attach after the close"
      ).resolves.toEqual(started);
    });
    expect(fixture.handle.detach, "handle after the close").toHaveBeenCalled();
  });

  it("claims a detached row as active before opening the Program socket, so only one of two racing replicas connects", async () => {
    const fixture = await detachedRow();
    const bothRead = Promise.withResolvers<void>();
    let reads = 0;
    const versions = {
      get: async (input: Parameters<typeof fixture.versions.get>[0]) => {
        reads += 1;
        if (reads === 2) {
          bothRead.resolve();
        }
        await bothRead.promise;
        return fixture.versions.get(input);
      },
    };
    const seen: unknown[] = [];
    const replica = (holder: string) => {
      const { session } = gatewaySession();
      const attach = vi.fn(async () => {
        seen.push(await fixture.h.row());
        return fixture.handle;
      });
      const connect = vi.fn(() => Promise.resolve(session));
      const supervisor = fixture.supervisorFor(
        { ...LEASE_A, holder },
        {
          gateway: {
            connect,
            connectDevelopment: () => Promise.reject(new Error("unused")),
          },
          runtime: { attach, start: unusedStart },
          versions,
        }
      );
      return { attach, connect, holder, session, supervisor };
    };
    const replicas = [replica("replica-b"), replica("replica-c")];

    const results = await Promise.allSettled(
      replicas.map(({ supervisor }) =>
        supervisor.attach({ installationId: forecastInstallationId })
      )
    );

    const winners = replicas.filter(
      (_, index) => results[index]?.status === "fulfilled"
    );
    expect(winners, "winners").toHaveLength(1);
    expect(results, "the loser").toContainEqual({
      reason: expect.objectContaining({ code: "attach-failed" }),
      status: "rejected",
    });
    expect(seen, "row when the socket opened").toEqual([
      expect.objectContaining({
        generation: fixture.started.generation,
        holder: winners[0]?.holder,
        leaseExpiresAt: expect.any(Number),
        runtimeInstanceId: fixture.started.runtimeInstanceId,
        status: "active",
      }),
    ]);
    expect(
      replicas.reduce(
        (calls, { connect }) => calls + connect.mock.calls.length,
        0
      ),
      "gateway connections"
    ).toBe(1);
    for (const { holder, session } of replicas) {
      expect(session.close, `${holder} session`).not.toHaveBeenCalled();
    }
    expect(await fixture.h.row(), "after the race").toMatchObject({
      generation: fixture.started.generation,
      holder: winners[0]?.holder,
      status: "active",
    });
  });

  it("puts the row back for the next attach when an attach cannot complete", async () => {
    const fixture = await detachedRow();
    const { started } = fixture;

    const unreachable = replicaB(fixture, () =>
      Promise.reject(new Error("socket refused"))
    );
    await expect(
      unreachable.attach({ installationId: forecastInstallationId }),
      "socket refused"
    ).rejects.toMatchObject({
      code: "attach-failed",
      message: expect.stringContaining("socket refused"),
    });
    expect(await fixture.h.row(), "after socket refused").toMatchObject(
      fixture.detached
    );

    const stranger = programHandle(runtimeInstanceIdSchema.parse("rt-other"));
    await expect(
      replicaB(fixture, () => Promise.resolve(stranger)).attach({
        installationId: forecastInstallationId,
      }),
      "another runtime instance"
    ).rejects.toMatchObject({
      code: "attach-failed",
      message: expect.stringContaining("rt-other"),
    });
    expect(stranger.detach, "stranger detached").toHaveBeenCalled();
    expect(
      await fixture.h.row(),
      "after another runtime instance"
    ).toMatchObject(fixture.detached);

    const refuse = () => Promise.reject(new Error("hello refused"));
    const detachable = programHandle(started.runtimeInstanceId);
    const helloError = await replicaB(
      fixture,
      () => Promise.resolve(detachable),
      refuse
    )
      .attach({ installationId: forecastInstallationId })
      .catch((caught: unknown) => caught);
    expect(helloError, "hello refused").toMatchObject({
      code: "attach-failed",
      message: expect.stringContaining("hello refused"),
    });
    expect(helloError, "hello refused alone").not.toHaveProperty(
      "cause.errors"
    );
    expect(detachable.detach, "detachable detached").toHaveBeenCalled();
    expect(detachable.stop, "detachable kept running").not.toHaveBeenCalled();
    expect(
      detachable.transport.close,
      "detachable transport"
    ).not.toHaveBeenCalled();
    expect(await fixture.h.row(), "after hello refused").toMatchObject(
      fixture.detached
    );

    const pinned = programHandle(started.runtimeInstanceId, {
      assertDetachable: () => {
        throw new Error("Container cannot be non-destructively detached");
      },
    });
    await expect(
      replicaB(fixture, () => Promise.resolve(pinned), refuse).attach({
        installationId: forecastInstallationId,
      }),
      "hello refused on a pinned Program"
    ).rejects.toMatchObject({
      code: "attach-failed",
      message: expect.stringContaining("hello refused"),
    });
    expect(pinned.stop, "pinned stopped").toHaveBeenCalled();
    expect(pinned.detach, "pinned not detached").not.toHaveBeenCalled();
    expect(pinned.transport.close, "pinned transport").not.toHaveBeenCalled();
    expect(await fixture.h.row(), "after a pinned Program").toMatchObject(
      idleAt(started.generation + 1)
    );
    const recovery = createModuleRuntimeRecovery({
      store: fixture.h.store.value,
      supervisor: fixture.supervisorFor(LEASE_B),
    });
    expect(
      await recovery.recover({ launch: relaunch }),
      "recovery after a pinned Program"
    ).toEqual([{ installationId: forecastInstallationId, kind: "started" }]);

    const expired = await fixture.install("expired-installation");
    const nowMs = Date.now();
    const liveId = runtimeInstanceIdSchema.parse("rt-live");
    const claimed = await startUnder(fixture.h.registry, {
      holder: "replica-gone",
      installationId: expired.id,
      leaseExpiresAt: nowMs - 1,
      now: nowMs - 60_000,
    });
    const observed = await fixture.h.registry.settleInstallation({
      expectedGeneration: claimed.generation,
      holder: "replica-gone",
      installationId: expired.id,
      leaseExpiresAt: nowMs - 1,
      now: nowMs - 60_000,
      runtimeInstanceId: liveId,
      to: "active",
    });
    const seen: unknown[] = [];
    await expect(
      replicaB(fixture, async () => {
        seen.push(await fixture.h.row(expired.id));
        throw new Error("socket refused");
      }).attach({ installationId: expired.id }),
      "attach to an expired holder's row"
    ).rejects.toMatchObject({ code: "attach-failed" });
    expect(seen, "expired row when the socket opened").toEqual([
      expect.objectContaining({
        holder: LEASE_B.holder,
        runtimeInstanceId: liveId,
        status: "active",
      }),
    ]);
    expect(
      await fixture.h.row(expired.id),
      "after attaching to an expired holder's row"
    ).toMatchObject({
      enabled: true,
      generation: observed.generation,
      holder: null,
      leaseExpiresAt: null,
      runtimeInstanceId: liveId,
      status: "detached",
    });
  });

  it.each([
    {
      cleanup: "detach",
      handle: () => ({
        detach: vi.fn(() => Promise.reject(new Error("detach stuck"))),
      }),
      message: "detach stuck",
    },
    {
      cleanup: "stop",
      handle: () => ({
        assertDetachable: () => {
          throw new Error("Container cannot be non-destructively detached");
        },
        stop: vi.fn(() => Promise.reject(new Error("stop stuck"))),
      }),
      message: "stop stuck",
    },
  ])(
    "keeps the attach error with the failed $cleanup beside it, and keeps the claim",
    async ({ handle: overrides, message }) => {
      const fixture = await detachedRow();
      const handle = programHandle(
        fixture.started.runtimeInstanceId,
        overrides()
      );

      const error = await replicaB(
        fixture,
        () => Promise.resolve(handle),
        () => Promise.reject(new Error("hello refused"))
      )
        .attach({ installationId: forecastInstallationId })
        .catch((caught: unknown) => caught);

      expect(error, "attach error").toMatchObject({
        cause: { errors: [{ message: "hello refused" }, { message }] },
        code: "attach-failed",
        message: expect.stringContaining("hello refused"),
      });
      expect(handle.transport.close, "transport").not.toHaveBeenCalled();
      expect(await fixture.h.row(), "after the attach").toMatchObject({
        generation: fixture.started.generation,
        holder: LEASE_B.holder,
        status: "active",
      });
    }
  );

  it("closes only its own connection once another replica holds the row", async () => {
    const dropped = await supervised({ ownership: LEASE_A });
    await dropped.begin();
    const droppedOwner = await takenOverBy(dropped, "replica-b");

    dropped.dropSession("Socket dropped");

    await vi.waitFor(() => {
      expect(dropped.handle.detach, "dropped: detached").toHaveBeenCalled();
    });
    expect(dropped.handle.stop, "dropped: stop").not.toHaveBeenCalled();
    expect(await dropped.h.row(), "dropped: row").toEqual(droppedOwner);
    expect(
      await dropped.supervisor.active(forecastInstallationId),
      "dropped: active"
    ).toBeNull();

    const racing = await supervised({ ownership: LEASE_A });
    await racing.begin();
    const taken = Promise.withResolvers<Installation>();
    racing.h.store.once("stopInstallation", async () => {
      taken.resolve(await takenOverBy(racing, "replica-b"));
      throw new Error("store unavailable");
    });

    racing.dropSession("Socket dropped");
    const racingOwner = await taken.promise;

    await vi.waitFor(async () => {
      expect(
        await racing.supervisor.active(forecastInstallationId),
        "racing: active"
      ).toBeNull();
    });
    expect(racing.handle.detach, "racing: detached").toHaveBeenCalled();
    expect(racing.handle.stop, "racing: stop").not.toHaveBeenCalled();
    expect(await racing.h.row(), "racing: row").toEqual(racingOwner);

    const closing = await supervised({ ownership: LEASE_A });
    await closing.begin();
    const closingOwner = await takenOverBy(closing, "replica-b");

    await within(closing.supervisor.shutdown("host closing"));

    expect(closing.handle.stop, "shutdown: stop").not.toHaveBeenCalled();
    expect(await closing.h.row(), "shutdown: row").toEqual(closingOwner);
  });

  it("fences a running holder that a user stop on another replica pre-empted", async () => {
    const fixture = await supervised({
      ownership: { ...LEASE_A, renewIntervalMs: 10 },
    });
    const started = await fixture.begin();
    const stopper = fixture.supervisorFor(LEASE_B);

    await within(
      stopper.stop({
        installationId: forecastInstallationId,
        reason: "user stop elsewhere",
      })
    );

    const stopped = {
      enabled: false,
      generation: started.generation + 1,
      holder: null,
      runtimeInstanceId: null,
      status: "idle",
    };
    expect(await fixture.h.row(), "after the stop").toMatchObject(stopped);
    await vi.waitFor(async () => {
      expect(
        await fixture.supervisor.active(forecastInstallationId),
        "running holder"
      ).toBeNull();
    });
    await vi.waitFor(() => {
      expect(fixture.handle.detach, "detached").toHaveBeenCalled();
    });
    expect(fixture.session.close, "own session").toHaveBeenCalled();
    expect(fixture.handle.stop, "container").not.toHaveBeenCalled();
    await within(fixture.supervisor.shutdown("done-a"));
    expect(await fixture.h.row(), "after shutdown").toMatchObject(stopped);
  });

  it("settles a dropped session it still owns idle and enabled with one spent attempt, past a store error and a slow teardown", async () => {
    const stopping = Promise.withResolvers<void>();
    const fixture = await supervised({
      handle: { stop: vi.fn(() => stopping.promise) },
      ownership: LEASE_A,
    });
    const started = await fixture.begin();
    fixture.h.store.once("stopInstallation", () =>
      Promise.reject(new Error("store unavailable"))
    );

    fixture.dropSession("Socket dropped");

    await vi.waitFor(() => {
      expect(fixture.handle.stop, "teardown begun").toHaveBeenCalled();
    });
    await elapse(OBSERVATION_MS * 3);
    expect(await fixture.h.row(), "while the teardown runs").toMatchObject({
      enabled: true,
      generation: started.generation + 1,
      holder: LEASE_A.holder,
      startAttempts: 1,
      status: "stopping",
    });

    stopping.resolve();

    await vi.waitFor(async () => {
      expect(await fixture.h.row(), "after the teardown").toMatchObject(
        idleAt(started.generation + 1, 1)
      );
    });
    expect(
      await fixture.supervisor.active(forecastInstallationId),
      "after the teardown"
    ).toBeNull();
  });

  it("holds the row stopping under its holder while a teardown is pending, spending an attempt only for a failure", async () => {
    const releasing = Promise.withResolvers<void>();
    const release = await supervised({
      handle: { stop: vi.fn(() => releasing.promise) },
      ownership: LEASE_A,
    });
    const released = await release.begin();
    await expect(
      within(release.supervisor.shutdown("host closing")),
      "release: shutdown"
    ).rejects.toMatchObject({ code: "cleanup-pending" });
    expect(await release.h.row(), "release: pending").toMatchObject({
      enabled: true,
      generation: released.generation + 1,
      holder: LEASE_A.holder,
      status: "stopping",
    });
    releasing.resolve();
    await vi.waitFor(async () => {
      expect(await release.h.row(), "release: settled").toMatchObject(
        idleAt(released.generation + 1)
      );
    });

    const broken = await supervised({
      handle: { stop: vi.fn(() => Promise.reject(new Error("stuck"))) },
      ownership: LEASE_A,
    });
    const brokenStart = await broken.begin();
    await expect(
      within(broken.supervisor.shutdown("host closing")),
      "failed release: shutdown"
    ).rejects.toMatchObject({ code: "teardown-failed" });
    expect(await broken.h.row(), "failed release").toMatchObject({
      enabled: true,
      generation: brokenStart.generation + 1,
      holder: LEASE_A.holder,
      startAttempts: 0,
      status: "stopping",
    });

    const cleaning = Promise.withResolvers<void>();
    const failing = await supervised({
      handle: { stop: vi.fn(() => cleaning.promise) },
      ownership: LEASE_A,
    });
    const refusing = failing.supervisorFor(LEASE_A, {
      gateway: {
        connect: () => Promise.reject(new Error("hello refused")),
        connectDevelopment: () => Promise.reject(new Error("unused")),
      },
    });
    await expect(
      refusing.start({
        expectedGeneration: 0,
        installationId: forecastInstallationId,
        launch,
      }),
      "failed start"
    ).rejects.toMatchObject({ code: "cleanup-pending" });
    expect(await failing.h.row(), "failed start: pending").toMatchObject({
      enabled: true,
      generation: 2,
      holder: LEASE_A.holder,
      startAttempts: 1,
      status: "stopping",
    });
    cleaning.resolve();
    await vi.waitFor(async () => {
      expect(await failing.h.row(), "failed start: settled").toMatchObject(
        idleAt(2, 1)
      );
    });

    const retained = Promise.withResolvers<void>();
    const takeover = await supervised({
      ownership: LEASE_A,
      stopRetainedContainer: () => retained.promise,
    });
    const abandoned = await abandonedStart(takeover.h, Date.now());
    await expect(
      takeover.supervisor.takeOver({
        installation: abandoned,
        reason: "Recovering an abandoned Program",
      }),
      "take-over"
    ).rejects.toMatchObject({ code: "cleanup-pending" });
    expect(await takeover.h.row(), "take-over: pending").toMatchObject({
      generation: abandoned.generation + 1,
      holder: LEASE_A.holder,
      startAttempts: 1,
      status: "stopping",
    });
    retained.resolve();
    await vi.waitFor(async () => {
      expect(await takeover.h.row(), "take-over: settled").toMatchObject(
        idleAt(abandoned.generation + 1, 1)
      );
    });
  });

  it.each([
    { mode: "process", ownership: PROCESS },
    { mode: "lease", ownership: LEASE_A },
  ] satisfies readonly {
    readonly mode: string;
    readonly ownership: ModuleOwnershipPolicy;
  }[])(
    "releases every $mode-owned Installation idle and enabled so recovery starts it again",
    async ({ ownership }) => {
      const handles: ReturnType<typeof programHandle>[] = [];
      const fixture = await supervised({
        ownership,
        start: ({ installationId: id }) => {
          const handle = programHandle(
            runtimeInstanceIdSchema.parse(`rt-${id}`)
          );
          handles.push(handle);
          return Promise.resolve(handle);
        },
        teardownObservationMs: 1000,
      });
      const second = await fixture.install("second-installation");
      const first = await fixture.begin();
      await fixture.begin(second.id, second.generation);

      await fixture.supervisor.release({
        expectedGeneration: first.generation,
        installationId: forecastInstallationId,
        reason: "handing off",
      });

      expect(
        await fixture.supervisor.active(forecastInstallationId),
        "after a release"
      ).toBeNull();
      expect(await fixture.h.row(), "after a release").toMatchObject(
        idleAt(first.generation + 1)
      );
      expect(
        await createModuleRuntimeRecovery({
          store: fixture.h.store.value,
          supervisor: fixture.supervisor,
        }).recover({ launch: relaunch }),
        "recovery by the same supervisor"
      ).toEqual([{ installationId: forecastInstallationId, kind: "started" }]);

      await within(fixture.supervisor.shutdown("host closing"));

      for (const handle of handles) {
        expect(
          handle.stop,
          `${handle.runtimeInstanceId} stopped`
        ).toHaveBeenCalled();
      }
      for (const id of [forecastInstallationId, second.id]) {
        expect(await fixture.h.row(id), `${id} after shutdown`).toMatchObject({
          enabled: true,
          holder: null,
          status: "idle",
        });
      }
      const next = fixture.supervisorFor(ownership);
      const recovered = await createModuleRuntimeRecovery({
        store: fixture.h.store.value,
        supervisor: next,
      }).recover({ launch: relaunch });
      expect(
        recovered.map((result) => result.kind),
        "recovery at the next boot"
      ).toEqual(["started", "started"]);
      for (const id of [forecastInstallationId, second.id]) {
        expect(
          await fixture.h.row(id),
          `${id} after the next boot`
        ).toMatchObject({
          holder: next.ownership.holder,
          status: "active",
        });
      }
    }
  );

  it("settles a start that cannot stop its retained container idle with one spent attempt, keeping the container ID", async () => {
    const fixture = await supervised({
      stopRetainedContainer: () => Promise.reject(new Error("driver down")),
    });
    await fixture.h.registry.setInstallationContainerId({
      containerId: "retained-1",
      expectedGeneration: 0,
      installationId: forecastInstallationId,
      now: 1,
    });

    await expect(fixture.begin(), "start").rejects.toMatchObject({
      code: "startup-failed",
    });

    expect(await fixture.h.row(), "after the start").toMatchObject({
      ...idleAt(2, 1),
      containerId: "retained-1",
    });
    expect(fixture.h.events, "files").toContain("release files");
  });

  it("spends one attempt on a failed automatic start that shutdown interrupts once its teardown settles", async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const fixture = await supervised({
      ownership: LEASE_A,
      stopRetainedContainer: () => {
        entered.resolve();
        return gate.promise;
      },
    });
    const idle = await idleEnabled(fixture.h.registry, forecastInstallationId);
    const retained = await fixture.h.registry.setInstallationContainerId({
      containerId: "container-gone",
      expectedGeneration: idle.generation,
      installationId: forecastInstallationId,
      now: Date.now(),
    });
    const failing = fixture.supervisor.failStart({
      expectedGeneration: retained.generation,
      installationId: forecastInstallationId,
    });
    await entered.promise;

    const closing = fixture.supervisor.shutdown("host closing");
    gate.resolve();
    await within(failing);
    await within(closing);

    expect(await fixture.h.row(), "after shutdown").toMatchObject(
      idleAt(retained.generation + 2, 1)
    );
  });

  it("leaves an abandoned start to whoever reaches it first: its starter renewing, or another replica's take-over", async () => {
    const fixture = await supervised({ ownership: LEASE_B });
    const { h } = fixture;
    const recovery = createModuleRuntimeRecovery({
      store: h.store.value,
      supervisor: fixture.supervisor,
    });
    const nowMs = Date.now();
    const starting = await abandonedStart(h, nowMs);
    h.store.once("stopInstallation", async (input) => {
      await h.registry.renewInstallationLease({
        expectedGeneration: starting.generation,
        holder: "replica-gone",
        installationId: forecastInstallationId,
        leaseExpiresAt: nowMs + 60_000,
        now: nowMs,
      });
      return h.registry.stopInstallation(input);
    });

    expect(
      await recovery.recover({ launch: relaunch }),
      "recovery against a renewal"
    ).toEqual([]);

    expect(
      fixture.stopRetainedContainer,
      "container after a renewal"
    ).not.toHaveBeenCalled();
    expect(await h.row(), "after a renewal").toMatchObject({
      generation: starting.generation,
      holder: "replica-gone",
      leaseExpiresAt: nowMs + 60_000,
      startAttempts: 0,
      status: "starting",
    });

    const later = await fixture.install("later-installation");
    const laterStart = await startUnder(h.registry, {
      holder: "replica-gone",
      installationId: later.id,
      leaseExpiresAt: nowMs - 1,
      now: nowMs - 60_000,
    });
    const taken = Promise.withResolvers<Installation>();
    h.store.once("stopInstallation", async (input) => {
      taken.resolve(
        await h.registry.stopInstallation({
          by: "takeover",
          expectedGeneration: laterStart.generation,
          expectedHolder: "replica-gone",
          expectedLeaseExpiresAt: nowMs - 1,
          holder: "replica-c",
          installationId: later.id,
          leaseExpiresAt: nowMs + 60_000,
          now: nowMs,
        })
      );
      return h.registry.stopInstallation(input);
    });

    expect(
      await recovery.recover({ launch: relaunch }),
      "recovery against another replica"
    ).toEqual([]);

    expect(
      fixture.stopRetainedContainer,
      "container after another replica"
    ).not.toHaveBeenCalled();
    expect(await h.row(later.id), "after another replica").toEqual(
      await taken.promise
    );
  });

  it("asks a custom ownership policy only about starts it does not run, and starts only enabled idle rows", async () => {
    const isOwnerDead = vi.fn((_installation: Installation) => false);
    const fixture = await supervised({
      ownership: { holder: "replica-a", isOwnerDead, kind: "custom" },
    });
    const { h } = fixture;
    const idle = await fixture.install("a-idle");
    await idleEnabled(h.registry, idle.id);
    const running = await fixture.install("b-running");
    await fixture.begin(running.id, running.generation);
    const held = await fixture.install("c-held");
    await startUnder(h.registry, {
      holder: "elsewhere",
      installationId: held.id,
      now: 1,
    });
    const sameName = await fixture.install("d-same-name");
    await startUnder(h.registry, {
      holder: "replica-a",
      installationId: sameName.id,
      now: 1,
    });

    expect(
      await createModuleRuntimeRecovery({
        store: h.store.value,
        supervisor: fixture.supervisor,
      }).recover({ launch: relaunch }),
      "recovery"
    ).toEqual([{ installationId: idle.id, kind: "started" }]);

    expect(
      isOwnerDead.mock.calls.map(([installation]) => installation.id),
      "policy asked about"
    ).toEqual([held.id, sameName.id]);
    expect(await h.row(held.id), "held elsewhere").toMatchObject({
      holder: "elsewhere",
      status: "starting",
    });
    expect(await h.row(sameName.id), "held under the same name").toMatchObject({
      holder: "replica-a",
      status: "starting",
    });
  });

  it("names each holder from its policy: a custom policy must name one, and a process policy ignores an override", async () => {
    const isOwnerDead = () => false;
    // @ts-expect-error a custom policy must name its holder
    const holderless: ModuleOwnershipPolicy = { isOwnerDead, kind: "custom" };

    expect(() => resolveModuleOwnership(holderless), "no holder").toThrow(
      TypeError
    );
    expect(
      () =>
        resolveModuleOwnership({ holder: " ", isOwnerDead, kind: "custom" }),
      "blank holder"
    ).toThrow(TypeError);
    expect(
      resolveModuleOwnership({
        holder: "replica-a",
        isOwnerDead,
        kind: "custom",
      }).holder,
      "named holder"
    ).toBe("replica-a");

    const overridden: ModuleOwnershipPolicy = {
      // @ts-expect-error a process policy has no holder override
      holder: "opaque",
      kind: "process",
      liveness: PROCESS.liveness,
    };
    expect(resolveModuleOwnership(overridden).holder, "process holder").toBe(
      encodeProcessHolder(LIVE_HOST)
    );
    const fixture = await supervised({ ownership: overridden });
    await fixture.begin();
    expect(await fixture.h.row(), "after a process-owned start").toMatchObject({
      holder: encodeProcessHolder(LIVE_HOST),
      status: "active",
    });
  });

  it("refuses to remove the container or persistent files when delete sees another host stopping the Installation", async () => {
    const removeContainer = vi.fn(() => Promise.resolve());
    const deleteFiles = vi.fn(() => Promise.resolve());
    const fixture = await supervised({ ownership: LEASE_A });
    const { h } = fixture;
    const nowMs = Date.now();
    const started = await startUnder(h.registry, {
      holder: "replica-b",
      installationId: forecastInstallationId,
      leaseExpiresAt: nowMs + 60_000,
      now: nowMs,
    });
    const retained = await h.registry.setInstallationContainerId({
      containerId: "container-other-host",
      expectedGeneration: started.generation,
      installationId: forecastInstallationId,
      now: nowMs,
    });
    const stopping = await h.registry.stopInstallation({
      by: "release",
      expectedGeneration: retained.generation,
      holder: "replica-b",
      installationId: forecastInstallationId,
      leaseExpiresAt: nowMs + 60_000,
      now: nowMs,
    });
    h.files.once("delete", deleteFiles);
    const supervisor = fixture.supervisorFor(LEASE_A, { removeContainer });

    await expect(
      supervisor.delete({
        expectedGeneration: stopping.generation,
        installationId: forecastInstallationId,
      }),
      "delete while another host is stopping"
    ).rejects.toMatchObject({ code: "cleanup-pending" });

    expect(removeContainer, "container untouched").not.toHaveBeenCalled();
    expect(deleteFiles, "files untouched").not.toHaveBeenCalled();
    expect(await h.row(), "row still stopping under replica-b").toMatchObject({
      containerId: "container-other-host",
      enabled: false,
      holder: "replica-b",
      status: "stopping",
    });
  });

  it("keeps the rollback backup until active commits, and fails closed if discarding it fails", async () => {
    const failed = await supervised({ ownership: LEASE_A });
    const fileCalls: string[] = [];
    const baseFiles = failed.h.files.value;
    const trackedSupervisor = failed.supervisorFor(LEASE_A, {
      files: {
        ...baseFiles,
        discardBackup: async (id) => {
          fileCalls.push("discardBackup");
          await baseFiles.discardBackup(id);
        },
        restoreBackup: async (id) => {
          fileCalls.push("restoreBackup");
          return baseFiles.restoreBackup(id);
        },
      },
    });
    failed.h.store.once("settleInstallation", () =>
      Promise.reject(new Error("store unavailable"))
    );

    await expect(
      trackedSupervisor.start({
        expectedGeneration: 0,
        installationId: forecastInstallationId,
        launch,
      }),
      "active commit failed"
    ).rejects.toMatchObject({ code: "startup-failed" });

    expect(fileCalls, "backup kept and restored on failed settle").toEqual([
      "restoreBackup",
      "restoreBackup",
    ]);

    const failingDiscard = await supervised({ ownership: LEASE_A });
    failingDiscard.h.files.once("discardBackup", () =>
      Promise.reject(new Error("disk busy"))
    );
    await expect(
      failingDiscard.begin(),
      "discardBackup failure tears down activation instead of running over stale backup"
    ).rejects.toMatchObject({ code: "startup-failed" });
    expect(
      await failingDiscard.supervisor.active(forecastInstallationId),
      "not activated when backup cannot be discarded"
    ).toBeNull();
  });

  it("renews the delete lease while removing a container and halts before deleting files if the lease is lost", async () => {
    const shortLease = {
      holder: "replica-a",
      kind: "lease",
      renewIntervalMs: 10,
      ttlMs: 40,
    } as const satisfies ModuleOwnershipPolicy;

    const renewed = await supervised({ ownership: shortLease });
    const retained = await renewed.h.registry.setInstallationContainerId({
      containerId: "slow-container",
      expectedGeneration: 0,
      installationId: forecastInstallationId,
      now: Date.now(),
    });
    const renewingSupervisor = renewed.supervisorFor(shortLease, {
      removeContainer: async () => {
        await elapse(70);
      },
    });
    await renewingSupervisor.delete({
      expectedGeneration: retained.generation,
      installationId: forecastInstallationId,
    });
    expect(
      await renewed.h.row(),
      "deleted after lease renewals"
    ).toBeUndefined();

    const lost = await supervised({ ownership: shortLease });
    const retainedLost = await lost.h.registry.setInstallationContainerId({
      containerId: "stalled-container",
      expectedGeneration: 0,
      installationId: forecastInstallationId,
      now: Date.now(),
    });
    const deleteFiles = vi.fn(() => Promise.resolve());
    lost.h.files.once("delete", deleteFiles);
    const baseStore = lost.h.store.value;
    const losingStore = new Proxy(baseStore, {
      get(target, property) {
        if (property === "renewInstallationLease") {
          return () => Promise.reject(new Error("store unavailable"));
        }
        const member: unknown = Reflect.get(target, property, target);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
    const losingSupervisor = lost.supervisorFor(shortLease, {
      removeContainer: async () => {
        await elapse(60);
      },
      store: losingStore,
    });

    await expect(
      losingSupervisor.delete({
        expectedGeneration: retainedLost.generation,
        installationId: forecastInstallationId,
      }),
      "delete halts once lease expires"
    ).rejects.toMatchObject({ code: "cleanup-pending" });

    expect(
      deleteFiles,
      "files untouched after lease lost"
    ).not.toHaveBeenCalled();
    expect(await lost.h.row(), "row remains until recovery").toBeDefined();
  });
});
