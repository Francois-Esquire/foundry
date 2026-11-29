import { createPortableProcess } from "@foundry/lib/process-identity";
import { describe, expect, it, vi } from "vitest";
import {
  type Installation,
  type InstallationId,
  installationIdSchema,
  MAX_START_ATTEMPTS,
  type RuntimeInstanceId,
  runtimeInstanceIdSchema,
} from "../domain";
import { ModuleStoreConflictError } from "../errors";
import type {
  ModuleGatewayClose,
  ModuleGatewaySession,
} from "../gateway/types";
import type { ModuleCommands } from "../modules";
import type {
  ModuleProgramRuntimeAdapter,
  ModuleProgramRuntimeHandle,
  ModuleProgramSupervisor,
} from "../platform/contracts";
import {
  encodeProcessHolder,
  type ModuleOwnershipPolicy,
  resolveModuleOwnership,
} from "../platform/ownership";
import {
  type CreateModuleProgramSupervisorOptions,
  createModuleProgramSupervisor,
} from "../platform/program-supervisor";
import { createModuleRuntimeRecovery } from "../platform/runtime-recovery";
import { createModuleVersions } from "../version";
import { createIdleTransport, createStubFiles } from "./helpers/cloud-runtime";
import { publishedModule } from "./helpers/published-module";

const OBSERVATION_MS = 20;
const LEASE = {
  holder: "replica-a",
  kind: "lease",
  renewIntervalMs: 30_000,
  ttlMs: 60_000,
} as const satisfies ModuleOwnershipPolicy;
const LEASE_B = { ...LEASE, holder: "replica-b" } as const;
const LIVE_HOST = createPortableProcess({
  id: () => "supervised-host",
  now: () => 1,
});
const PROCESS = {
  kind: "process",
  liveness: { identity: () => LIVE_HOST, isGone: () => false },
} as const satisfies ModuleOwnershipPolicy;
const launch = {
  files: "none",
  resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
} as const;
const never = () => new Promise<void>(() => undefined);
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

type Commands = Pick<
  ModuleCommands,
  | "settleInstallation"
  | "setInstallationContainerId"
  | "startInstallation"
  | "stopInstallation"
>;

function startUnder(
  store: Commands,
  input: {
    readonly expectedGeneration?: number;
    readonly holder: string;
    readonly installationId: InstallationId;
    readonly leaseExpiresAt?: number | null;
    readonly now?: number;
  }
): Promise<Installation> {
  return store.startInstallation({
    by: "user",
    expectedGeneration: input.expectedGeneration ?? 0,
    holder: input.holder,
    installationId: input.installationId,
    leaseExpiresAt: input.leaseExpiresAt ?? null,
    now: input.now ?? Date.now(),
  });
}

async function activeUnder(
  store: Commands,
  input: {
    readonly holder: string;
    readonly installationId: InstallationId;
    readonly leaseExpiresAt: number | null;
    readonly now: number;
    readonly runtimeInstanceId: RuntimeInstanceId;
  }
): Promise<Installation> {
  const starting = await startUnder(store, input);
  return store.settleInstallation({
    expectedGeneration: starting.generation,
    holder: input.holder,
    installationId: input.installationId,
    leaseExpiresAt: input.leaseExpiresAt,
    now: input.now,
    runtimeInstanceId: input.runtimeInstanceId,
    to: "active",
  });
}

async function idleEnabled(
  store: Commands,
  installationId: InstallationId
): Promise<Installation> {
  const now = Date.now();
  const holder = "seed-host";
  const starting = await startUnder(store, { holder, installationId, now });
  const stopping = await store.stopInstallation({
    by: "release",
    expectedGeneration: starting.generation,
    holder,
    installationId,
    leaseExpiresAt: null,
    now,
  });
  return store.settleInstallation({
    expectedGeneration: stopping.generation,
    holder,
    installationId,
    now,
    to: "stopped",
  });
}

function gatewaySession(
  closeSession: () => Promise<void> = () => Promise.resolve()
) {
  const closed = Promise.withResolvers<ModuleGatewayClose>();
  const session: ModuleGatewaySession = {
    close: vi.fn(closeSession),
    closed: closed.promise,
    mode: "runtime",
    publishCatalogChange: () => Promise.resolve(),
  };
  return {
    drop: (reason: string) =>
      closed.resolve({ code: "transport-closed", reason }),
    session,
  };
}

async function harness(
  options: {
    readonly attach?: () => Promise<ModuleProgramRuntimeHandle>;
    readonly closeSession?: () => Promise<void>;
    readonly handle?: Partial<ModuleProgramRuntimeHandle>;
    readonly ownership?: ModuleOwnershipPolicy;
    readonly start?: ModuleProgramRuntimeAdapter["start"];
    readonly stopRetainedContainer?: (containerId: string) => Promise<void>;
  } = {}
) {
  const mod = await publishedModule();
  const version = await mod.publish("1.0.0");
  const installationId = installationIdSchema.parse("supervised");
  await mod.store.createInstallation({
    id: installationId,
    now: Date.now(),
    version,
  });
  const files = createStubFiles();
  const release = vi.spyOn(files, "release");
  const { drop, session } = gatewaySession(options.closeSession);
  const handle = {
    detach: vi.fn(() => Promise.resolve()),
    programOrigin: "http://127.0.0.1:3000",
    runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-supervised"),
    stop: vi.fn(() => Promise.resolve()),
    transport: createIdleTransport().transport,
    ...options.handle,
  } satisfies ModuleProgramRuntimeHandle;
  const stopRetainedContainer = vi.fn(
    options.stopRetainedContainer ?? (() => Promise.resolve())
  );
  const versions = createModuleVersions({
    artifacts: mod.artifacts,
    store: mod.store,
  });
  const supervisorFor = (
    ownership: ModuleOwnershipPolicy | undefined = options.ownership,
    overrides: Partial<CreateModuleProgramSupervisorOptions> = {}
  ) =>
    createModuleProgramSupervisor({
      files,
      gateway: {
        connect: () => Promise.resolve(session),
        connectDevelopment: () => Promise.reject(new Error("unused")),
      },
      ...(ownership === undefined ? {} : { ownership }),
      removeContainer: () => Promise.resolve(),
      runtime: {
        ...(options.attach === undefined ? {} : { attach: options.attach }),
        start: options.start ?? (() => Promise.resolve(handle)),
      },
      stopRetainedContainer,
      store: mod.store,
      teardownObservationMs: OBSERVATION_MS,
      versions,
      ...overrides,
    });
  const supervisor = supervisorFor();
  const rowOf = async (id: InstallationId) =>
    (await mod.store.getGatewayContext(id))?.installation;
  const row = () => rowOf(installationId);
  return {
    dropSession: drop,
    files,
    handle,
    installationId,
    release,
    row,
    rowOf,
    session,
    stopRetainedContainer,
    store: mod.store,
    supervisor,
    supervisorFor,
    version,
    versions,
  };
}

describe("Bounded supervisor waits", () => {
  it("finishes shutdown inside the observation window when a teardown never settles and still reports it", async () => {
    const { installationId, supervisor } = await harness({
      handle: { stop: vi.fn(never) },
    });
    await supervisor.start({ expectedGeneration: 0, installationId, launch });
    await expect(
      supervisor.stop({ installationId, reason: "operator" })
    ).rejects.toMatchObject({ code: "cleanup-pending" });

    await expect(
      within(supervisor.shutdown("host closing"))
    ).rejects.toMatchObject({ code: "cleanup-pending" });
  });

  it("stops the container and settles idle and not enabled when the Gateway session close never settles", async () => {
    const { handle, installationId, row, supervisor } = await harness({
      closeSession: never,
    });
    await supervisor.start({ expectedGeneration: 0, installationId, launch });

    await within(supervisor.stop({ installationId, reason: "operator" })).catch(
      (error: unknown) => {
        expect(error).toMatchObject({ code: "cleanup-pending" });
      }
    );

    await vi.waitFor(async () => {
      expect(await row()).toMatchObject({
        enabled: false,
        holder: null,
        status: "idle",
      });
    });
    expect(handle.stop).toHaveBeenCalled();
    await within(supervisor.shutdown("done"));
  });

  it("writes detached before a detach whose session close never settles, and refuses the row until the close finishes", async () => {
    const closing = Promise.withResolvers<void>();
    const fixture = await harness({
      attach: () => Promise.resolve(fixture.handle),
      closeSession: () => closing.promise,
      ownership: LEASE,
    });
    const { installationId, row, supervisor } = fixture;
    const started = await supervisor.start({
      expectedGeneration: 0,
      installationId,
      launch,
    });

    await expect(
      within(supervisor.detach({ installationId, reason: "turn-end" }))
    ).rejects.toMatchObject({ code: "cleanup-pending" });
    expect(await row()).toMatchObject({
      enabled: true,
      generation: started.generation,
      holder: null,
      leaseExpiresAt: null,
      runtimeInstanceId: started.runtimeInstanceId,
      status: "detached",
    });
    expect(fixture.handle.detach).not.toHaveBeenCalled();
    await expect(supervisor.attach({ installationId })).rejects.toMatchObject({
      code: "cleanup-pending",
    });
    await expect(
      supervisor.start({
        expectedGeneration: started.generation,
        installationId,
        launch,
      })
    ).rejects.toMatchObject({ code: "cleanup-pending" });

    closing.resolve();
    await vi.waitFor(async () => {
      await expect(supervisor.attach({ installationId })).resolves.toEqual(
        started
      );
    });
    expect(fixture.handle.detach).toHaveBeenCalled();
    await within(supervisor.shutdown("done"));
  });
});

const unusedStart = () => Promise.reject(new Error("unused"));

async function detachedRow() {
  const fixture = await harness({
    attach: () => Promise.resolve(fixture.handle),
    ownership: LEASE,
  });
  const started = await fixture.supervisor.start({
    expectedGeneration: 0,
    installationId: fixture.installationId,
    launch,
  });
  await fixture.supervisor.detach({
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
  expect(await fixture.row()).toMatchObject(detached);
  return { ...fixture, detached, started };
}

function attachHandle(
  fixture: Awaited<ReturnType<typeof detachedRow>>,
  handle: Partial<ModuleProgramRuntimeHandle> = {}
) {
  const { transport } = createIdleTransport();
  return {
    detach: vi.fn(() => Promise.resolve()),
    runtimeInstanceId: fixture.started.runtimeInstanceId,
    stop: vi.fn(() => Promise.resolve()),
    transport,
    ...handle,
  } satisfies ModuleProgramRuntimeHandle;
}

function refusingReplica(
  fixture: Awaited<ReturnType<typeof detachedRow>>,
  handle: ModuleProgramRuntimeHandle
) {
  const seen: unknown[] = [];
  const supervisor = fixture.supervisorFor(LEASE_B, {
    gateway: {
      connect: async () => {
        seen.push(await fixture.row());
        throw new Error("hello refused");
      },
      connectDevelopment: () => Promise.reject(new Error("unused")),
    },
    runtime: {
      attach: () => Promise.resolve(handle),
      start: () => Promise.resolve(fixture.handle),
    },
  });
  return { seen, supervisor };
}

describe("Attach claims the row before it connects", () => {
  it("owns the row as active before it opens the Program socket", async () => {
    const fixture = await detachedRow();
    const seen: unknown[] = [];
    const replica = fixture.supervisorFor(LEASE_B, {
      runtime: {
        attach: async () => {
          seen.push(await fixture.row());
          return fixture.handle;
        },
        start: unusedStart,
      },
    });

    await expect(
      replica.attach({ installationId: fixture.installationId })
    ).resolves.toEqual(fixture.started);

    expect(seen).toEqual([
      expect.objectContaining({
        generation: fixture.started.generation,
        holder: LEASE_B.holder,
        leaseExpiresAt: expect.any(Number),
        runtimeInstanceId: fixture.started.runtimeInstanceId,
        status: "active",
      }),
    ]);
    await within(replica.shutdown("done-b"));
    await within(fixture.supervisor.shutdown("done-a"));
  });

  it("lets only one of two racing replicas open a socket and leaves the winner's session open", async () => {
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
    const replica = (ownership: ModuleOwnershipPolicy) => {
      const { session } = gatewaySession();
      const attach = vi.fn(() => Promise.resolve(fixture.handle));
      const connect = vi.fn(() => Promise.resolve(session));
      const supervisor = fixture.supervisorFor(ownership, {
        gateway: {
          connect,
          connectDevelopment: () => Promise.reject(new Error("unused")),
        },
        runtime: { attach, start: unusedStart },
        versions,
      });
      return { attach, connect, ownership, session, supervisor };
    };
    const replicas = [
      replica(LEASE_B),
      replica({ ...LEASE, holder: "replica-c" }),
    ];

    const results = await Promise.allSettled(
      replicas.map(({ supervisor }) =>
        supervisor.attach({ installationId: fixture.installationId })
      )
    );

    const winners = replicas.filter(
      (_, index) => results[index]?.status === "fulfilled"
    );
    expect(winners).toHaveLength(1);
    expect(results).toContainEqual({
      reason: expect.objectContaining({ code: "attach-failed" }),
      status: "rejected",
    });
    expect(
      replicas.reduce(
        (calls, { attach }) => calls + attach.mock.calls.length,
        0
      )
    ).toBe(1);
    expect(
      replicas.reduce(
        (calls, { connect }) => calls + connect.mock.calls.length,
        0
      )
    ).toBe(1);
    for (const { session } of replicas) {
      expect(session.close).not.toHaveBeenCalled();
    }
    expect(await fixture.row()).toMatchObject({
      generation: fixture.started.generation,
      holder: winners[0]?.supervisor.ownership.holder,
      status: "active",
    });
    for (const { supervisor } of replicas) {
      await within(supervisor.shutdown("done"));
    }
    await within(fixture.supervisor.shutdown("done-a"));
  });

  it("settles a claimed detached row back to detached and unowned when the Program socket cannot be opened", async () => {
    const fixture = await detachedRow();
    const seen: unknown[] = [];
    const replica = fixture.supervisorFor(LEASE_B, {
      runtime: {
        attach: async () => {
          seen.push(await fixture.row());
          throw new Error("socket refused");
        },
        start: unusedStart,
      },
    });

    await expect(
      replica.attach({ installationId: fixture.installationId })
    ).rejects.toMatchObject({
      code: "attach-failed",
      message: expect.stringContaining("socket refused"),
    });

    expect(seen).toEqual([
      expect.objectContaining({ holder: LEASE_B.holder, status: "active" }),
    ]);
    expect(await fixture.row()).toMatchObject(fixture.detached);
    await expect(
      fixture.supervisor.attach({ installationId: fixture.installationId })
    ).resolves.toEqual(fixture.started);
    await within(replica.shutdown("done-b"));
    await within(fixture.supervisor.shutdown("done-a"));
  });

  it("leaves an expired holder's active row detached for the next attach when the Program socket cannot be opened", async () => {
    const fixture = await harness({ ownership: LEASE });
    const nowMs = Date.now();
    const liveId = runtimeInstanceIdSchema.parse("rt-live");
    const observed = await activeUnder(fixture.store, {
      holder: "replica-gone",
      installationId: fixture.installationId,
      leaseExpiresAt: nowMs - 1,
      now: nowMs - 60_000,
      runtimeInstanceId: liveId,
    });
    const seen: unknown[] = [];
    const replica = fixture.supervisorFor(LEASE_B, {
      runtime: {
        attach: async () => {
          seen.push(await fixture.row());
          throw new Error("socket refused");
        },
        start: unusedStart,
      },
    });

    await expect(
      replica.attach({ installationId: fixture.installationId })
    ).rejects.toMatchObject({ code: "attach-failed" });

    expect(seen).toEqual([
      expect.objectContaining({
        holder: LEASE_B.holder,
        runtimeInstanceId: liveId,
        status: "active",
      }),
    ]);
    expect(await fixture.row()).toMatchObject({
      enabled: true,
      generation: observed.generation,
      holder: null,
      leaseExpiresAt: null,
      runtimeInstanceId: liveId,
      status: "detached",
    });
    await within(replica.shutdown("done-b"));
    await within(fixture.supervisor.shutdown("done-a"));
  });
});

describe("Failed attach cleanup", () => {
  it("refuses a handle for another runtime instance than the one it claimed and puts the row back", async () => {
    const fixture = await detachedRow();
    const handle = attachHandle(fixture, {
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-other"),
    });
    const replica = fixture.supervisorFor(LEASE_B, {
      runtime: { attach: () => Promise.resolve(handle), start: unusedStart },
    });

    await expect(
      replica.attach({ installationId: fixture.installationId })
    ).rejects.toMatchObject({
      code: "attach-failed",
      message: expect.stringContaining("rt-other"),
    });

    expect(handle.detach).toHaveBeenCalled();
    expect(await fixture.row()).toMatchObject(fixture.detached);
    await within(replica.shutdown("done-b"));
    await within(fixture.supervisor.shutdown("done-a"));
  });

  it("detaches a detachable handle so the Program keeps running and the row is detached and unowned again", async () => {
    const fixture = await detachedRow();
    const handle = attachHandle(fixture);
    const { seen, supervisor } = refusingReplica(fixture, handle);

    const error = await supervisor
      .attach({ installationId: fixture.installationId })
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: "attach-failed",
      message: expect.stringContaining("hello refused"),
    });
    expect(error).not.toHaveProperty("cause.errors");
    expect(seen).toEqual([
      expect.objectContaining({ holder: LEASE_B.holder, status: "active" }),
    ]);
    expect(handle.detach).toHaveBeenCalled();
    expect(handle.stop).not.toHaveBeenCalled();
    expect(handle.transport.close).not.toHaveBeenCalled();
    expect(await fixture.row()).toMatchObject(fixture.detached);
    await within(supervisor.shutdown("done-b"));
    await within(fixture.supervisor.shutdown("done-a"));
  });

  it("stops a handle that cannot detach and settles the row idle and still enabled so recovery restarts it", async () => {
    const fixture = await detachedRow();
    const handle = attachHandle(fixture, {
      assertDetachable: () => {
        throw new Error("Container cannot be non-destructively detached");
      },
    });
    const { supervisor } = refusingReplica(fixture, handle);

    await expect(
      supervisor.attach({ installationId: fixture.installationId })
    ).rejects.toMatchObject({
      code: "attach-failed",
      message: expect.stringContaining("hello refused"),
    });

    expect(handle.stop).toHaveBeenCalled();
    expect(handle.detach).not.toHaveBeenCalled();
    expect(handle.transport.close).not.toHaveBeenCalled();
    expect(await fixture.row()).toMatchObject(
      idleAt(fixture.started.generation + 1)
    );
    const restarting = fixture.supervisorFor(LEASE_B);
    const recovery = createModuleRuntimeRecovery({
      store: fixture.store,
      supervisor: restarting,
    });
    expect(
      await recovery.recover({ launch: () => Promise.resolve(launch) })
    ).toEqual([{ installationId: fixture.installationId, kind: "started" }]);
    await within(restarting.shutdown("done-b"));
    await within(supervisor.shutdown("done-b"));
    await within(fixture.supervisor.shutdown("done-a"));
  });

  it.each([
    {
      cleanup: "detach",
      handle: {
        detach: vi.fn(() => Promise.reject(new Error("detach stuck"))),
      },
      message: "detach stuck",
    },
    {
      cleanup: "stop",
      handle: {
        assertDetachable: () => {
          throw new Error("Container cannot be non-destructively detached");
        },
        stop: vi.fn(() => Promise.reject(new Error("stop stuck"))),
      },
      message: "stop stuck",
    },
  ])(
    "keeps the attach error, carries a failed $cleanup beside it, and keeps the claim",
    async ({ handle: overrides, message }) => {
      const fixture = await detachedRow();
      const handle = attachHandle(fixture, overrides);
      const { supervisor } = refusingReplica(fixture, handle);

      const error = await supervisor
        .attach({ installationId: fixture.installationId })
        .catch((caught: unknown) => caught);

      expect(error).toMatchObject({
        cause: {
          errors: [{ message: "hello refused" }, { message }],
        },
        code: "attach-failed",
        message: expect.stringContaining("hello refused"),
      });
      expect(handle.transport.close).not.toHaveBeenCalled();
      expect(await fixture.row()).toMatchObject({
        generation: fixture.started.generation,
        holder: LEASE_B.holder,
        status: "active",
      });
      await within(supervisor.shutdown("done-b"));
      await within(fixture.supervisor.shutdown("done-a"));
    }
  );
});

describe("Ownership-fenced teardown", () => {
  async function takenOver() {
    const fixture = await harness({ ownership: LEASE });
    const started = await fixture.supervisor.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch,
    });
    const current = await fixture.row();
    await fixture.store.attachInstallation({
      expectedGeneration: started.generation,
      expectedHolder: LEASE.holder,
      expectedLeaseExpiresAt: current?.leaseExpiresAt ?? null,
      holder: "replica-b",
      installationId: fixture.installationId,
      leaseExpiresAt: Date.now() + 60_000,
      now: Date.now(),
      runtimeInstanceId: started.runtimeInstanceId,
    });
    return { ...fixture, owned: await fixture.row() };
  }

  it("only closes its own connection when the session drops after another replica took the lease", async () => {
    const { dropSession, handle, owned, row, supervisor, installationId } =
      await takenOver();

    dropSession("Socket dropped");

    await vi.waitFor(() => {
      expect(handle.detach).toHaveBeenCalled();
    });
    expect(handle.stop).not.toHaveBeenCalled();
    expect(await row()).toEqual(owned);
    expect(await supervisor.active(installationId)).toBeNull();
    await within(supervisor.shutdown("done"));
  });

  it("settles a dropped session it still owns idle and enabled at the fenced generation with one spent attempt", async () => {
    const fixture = await harness({ ownership: LEASE });
    const started = await fixture.supervisor.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch,
    });

    fixture.dropSession("Socket dropped");

    await vi.waitFor(async () => {
      expect(await fixture.row()).toMatchObject(
        idleAt(started.generation + 1, 1)
      );
    });
    expect(fixture.handle.stop).toHaveBeenCalled();
    await within(fixture.supervisor.shutdown("done"));
  });

  it("keeps holding a dropped session's row as stopping until its teardown settles, then settles it idle with one spent attempt", async () => {
    const stopping = Promise.withResolvers<void>();
    const fixture = await harness({
      handle: { stop: vi.fn(() => stopping.promise) },
      ownership: LEASE,
    });
    const started = await fixture.supervisor.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch,
    });

    fixture.dropSession("Socket dropped");
    await vi.waitFor(() => {
      expect(fixture.handle.stop).toHaveBeenCalled();
    });
    await elapse(OBSERVATION_MS * 3);

    expect(await fixture.row()).toMatchObject({
      enabled: true,
      generation: started.generation + 1,
      holder: LEASE.holder,
      startAttempts: 1,
      status: "stopping",
    });
    stopping.resolve();
    await vi.waitFor(async () => {
      expect(await fixture.row()).toMatchObject(
        idleAt(started.generation + 1, 1)
      );
    });
    await within(fixture.supervisor.shutdown("done"));
  });

  it("retries claiming a dropped session's row after a store error and settles it idle with one spent attempt once the store answers", async () => {
    const fixture = await harness({ ownership: LEASE });
    const started = await fixture.supervisor.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch,
    });
    vi.spyOn(fixture.store, "stopInstallation").mockRejectedValueOnce(
      new Error("store unavailable")
    );

    fixture.dropSession("Socket dropped");

    await vi.waitFor(async () => {
      expect(await fixture.row()).toMatchObject(
        idleAt(started.generation + 1, 1)
      );
    });
    expect(fixture.handle.stop).toHaveBeenCalled();
    expect(await fixture.supervisor.active(fixture.installationId)).toBeNull();
    await within(fixture.supervisor.shutdown("done"));
  });

  it("only closes its own connection when another replica takes the row while it retries the claim", async () => {
    const fixture = await harness({ ownership: LEASE });
    const started = await fixture.supervisor.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch,
    });
    const current = await fixture.row();
    const taken = Promise.withResolvers<unknown>();
    vi.spyOn(fixture.store, "stopInstallation").mockImplementationOnce(
      async () => {
        taken.resolve(
          await fixture.store.attachInstallation({
            expectedGeneration: started.generation,
            expectedHolder: LEASE.holder,
            expectedLeaseExpiresAt: current?.leaseExpiresAt ?? null,
            holder: "replica-b",
            installationId: fixture.installationId,
            leaseExpiresAt: Date.now() + 60_000,
            now: Date.now(),
            runtimeInstanceId: started.runtimeInstanceId,
          })
        );
        throw new Error("store unavailable");
      }
    );

    fixture.dropSession("Socket dropped");
    const owned = await taken.promise;

    await vi.waitFor(async () => {
      expect(
        await fixture.supervisor.active(fixture.installationId)
      ).toBeNull();
    });
    expect(fixture.handle.detach).toHaveBeenCalled();
    expect(fixture.handle.stop).not.toHaveBeenCalled();
    expect(await fixture.row()).toEqual(owned);
    await within(fixture.supervisor.shutdown("done"));
  });

  it("does not stop a container another replica now holds when shutting down", async () => {
    const { handle, owned, row, supervisor } = await takenOver();

    await within(supervisor.shutdown("host closing"));

    expect(handle.stop).not.toHaveBeenCalled();
    expect(await row()).toEqual(owned);
  });

  it("fences a live holder that a user stop pre-empted: its renewal conflicts and it closes only its own connection", async () => {
    const renewing = { ...LEASE, renewIntervalMs: 10 } as const;
    const fixture = await harness({ ownership: renewing });
    const started = await fixture.supervisor.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch,
    });
    const renew = vi.spyOn(fixture.store, "renewInstallationLease");
    const stopper = fixture.supervisorFor(LEASE_B);

    await within(
      stopper.stop({
        installationId: fixture.installationId,
        reason: "user stop elsewhere",
      })
    );

    expect(await fixture.row()).toMatchObject({
      enabled: false,
      generation: started.generation + 1,
      holder: null,
      runtimeInstanceId: null,
      status: "idle",
    });
    await vi.waitFor(async () => {
      expect(
        await fixture.supervisor.active(fixture.installationId)
      ).toBeNull();
    });
    await expect(renew.mock.results.at(-1)?.value).rejects.toBeInstanceOf(
      ModuleStoreConflictError
    );
    await vi.waitFor(() => {
      expect(fixture.handle.detach).toHaveBeenCalled();
    });
    expect(fixture.session.close).toHaveBeenCalled();
    expect(fixture.handle.stop).not.toHaveBeenCalled();
    await within(fixture.supervisor.shutdown("done-a"));
    await within(stopper.shutdown("done-b"));
    expect(await fixture.row()).toMatchObject({
      enabled: false,
      generation: started.generation + 1,
      status: "idle",
    });
  });
});

describe("Release end state", () => {
  it.each([
    { mode: "single-host", ownership: { kind: "single-host" } },
    { mode: "process", ownership: PROCESS },
    { mode: "lease", ownership: LEASE },
  ] satisfies readonly {
    readonly mode: string;
    readonly ownership: ModuleOwnershipPolicy;
  }[])(
    "leaves a cleanly shut down $mode Installation idle and enabled so recovery starts it again at once",
    async ({ ownership }) => {
      const fixture = await harness({ ownership });
      const started = await fixture.supervisor.start({
        expectedGeneration: 0,
        installationId: fixture.installationId,
        launch,
      });

      await within(fixture.supervisor.shutdown("host closing"));

      expect(fixture.handle.stop).toHaveBeenCalled();
      expect(await fixture.row()).toMatchObject(idleAt(started.generation + 1));
      const next = fixture.supervisorFor(ownership);
      const recovery = createModuleRuntimeRecovery({
        store: fixture.store,
        supervisor: next,
      });
      expect(
        await recovery.recover({ launch: () => Promise.resolve(launch) })
      ).toEqual([{ installationId: fixture.installationId, kind: "started" }]);
      expect(await fixture.row()).toMatchObject({
        generation: started.generation + 2,
        holder: next.ownership.holder,
        status: "active",
      });
      await within(next.shutdown("done"));
    }
  );

  it("leaves every Installation a shutdown released idle, enabled, and without a holder", async () => {
    const fixture = await harness({
      start: ({ installationId }) =>
        Promise.resolve({
          detach: vi.fn(() => Promise.resolve()),
          runtimeInstanceId: runtimeInstanceIdSchema.parse(
            `rt-${installationId}`
          ),
          stop: vi.fn(() => Promise.resolve()),
          transport: createIdleTransport().transport,
        }),
    });
    const second = installationIdSchema.parse("supervised-2");
    await fixture.store.createInstallation({
      id: second,
      now: Date.now(),
      version: fixture.version,
    });
    const ids = [fixture.installationId, second];
    for (const installationId of ids) {
      await fixture.supervisor.start({
        expectedGeneration: 0,
        installationId,
        launch,
      });
    }

    await within(fixture.supervisor.shutdown("host closing"));

    for (const installationId of ids) {
      expect(await fixture.rowOf(installationId)).toMatchObject(idleAt(2));
    }
  });

  it("settles an explicitly released Installation idle and enabled so the same supervisor can recover it", async () => {
    const fixture = await harness({ ownership: LEASE });
    const started = await fixture.supervisor.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch,
    });

    await fixture.supervisor.release({
      expectedGeneration: started.generation,
      installationId: fixture.installationId,
      reason: "handing off",
    });

    expect(await fixture.supervisor.active(fixture.installationId)).toBeNull();
    expect(await fixture.row()).toMatchObject(idleAt(started.generation + 1));
    const recovery = createModuleRuntimeRecovery({
      store: fixture.store,
      supervisor: fixture.supervisor,
    });
    expect(
      await recovery.recover({ launch: () => Promise.resolve(launch) })
    ).toEqual([{ installationId: fixture.installationId, kind: "started" }]);
    await within(fixture.supervisor.shutdown("done"));
  });

  it("keeps the row stopping under its holder while a release teardown is pending and settles it idle once the teardown ends", async () => {
    const stopping = Promise.withResolvers<void>();
    const fixture = await harness({
      handle: { stop: vi.fn(() => stopping.promise) },
      ownership: LEASE,
    });
    const started = await fixture.supervisor.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch,
    });

    await expect(
      within(fixture.supervisor.shutdown("host closing"))
    ).rejects.toMatchObject({ code: "cleanup-pending" });

    expect(await fixture.row()).toMatchObject({
      enabled: true,
      generation: started.generation + 1,
      holder: LEASE.holder,
      status: "stopping",
    });
    stopping.resolve();
    await vi.waitFor(async () => {
      expect(await fixture.row()).toMatchObject(idleAt(started.generation + 1));
    });
  });

  it("keeps the row stopping under its holder when a release teardown fails", async () => {
    const fixture = await harness({
      handle: {
        stop: vi.fn(() => Promise.reject(new Error("container stuck"))),
      },
      ownership: LEASE,
    });
    const started = await fixture.supervisor.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch,
    });

    await expect(
      within(fixture.supervisor.shutdown("host closing"))
    ).rejects.toMatchObject({ code: "teardown-failed" });

    expect(await fixture.row()).toMatchObject({
      enabled: true,
      generation: started.generation + 1,
      holder: LEASE.holder,
      startAttempts: 0,
      status: "stopping",
    });
  });

  it("finishes a release teardown a crashed host left stopping through a take-over and settles it idle and enabled", async () => {
    const fixture = await harness({ ownership: LEASE });
    const nowMs = Date.now();
    const gone = {
      holder: "replica-gone",
      installationId: fixture.installationId,
      leaseExpiresAt: nowMs - 1,
      now: nowMs - 60_000,
    };
    let starting = await fixture.store.startInstallation({
      ...gone,
      by: "user",
      expectedGeneration: 0,
    });
    for (let spent = 1; spent < MAX_START_ATTEMPTS; spent += 1) {
      const failing = await fixture.store.stopInstallation({
        ...gone,
        by: "failure",
        expectedGeneration: starting.generation,
      });
      const retry = await fixture.store.settleInstallation({
        ...gone,
        expectedGeneration: failing.generation,
        to: "stopped",
      });
      starting = await fixture.store.startInstallation({
        ...gone,
        by: "automatic",
        expectedGeneration: retry.generation,
      });
    }
    const active = await fixture.store.settleInstallation({
      ...gone,
      expectedGeneration: starting.generation,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-crashed"),
      to: "active",
    });
    expect(active.startAttempts).toBe(MAX_START_ATTEMPTS - 1);
    const releasing = await fixture.store.stopInstallation({
      by: "release",
      expectedGeneration: active.generation,
      holder: "replica-gone",
      installationId: fixture.installationId,
      leaseExpiresAt: nowMs - 1,
      now: nowMs - 30_000,
    });
    await fixture.store.setInstallationContainerId({
      containerId: "container-crashed",
      expectedGeneration: releasing.generation,
      installationId: fixture.installationId,
      now: nowMs - 30_000,
    });
    const recovery = createModuleRuntimeRecovery({
      store: fixture.store,
      supervisor: fixture.supervisor,
    });

    expect(await recovery.recover()).toEqual([]);

    expect(fixture.stopRetainedContainer).toHaveBeenCalledWith(
      "container-crashed"
    );
    expect(await fixture.row()).toMatchObject(
      idleAt(releasing.generation + 1, MAX_START_ATTEMPTS - 1)
    );
    await within(fixture.supervisor.shutdown("done"));
  });

  it("settles a start that shutdown interrupted idle and enabled without spending an attempt once its cleanup settles", async () => {
    const entered = Promise.withResolvers<void>();
    const fixture = await harness({
      ownership: LEASE,
      start: ({ signal }) => {
        entered.resolve();
        return new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      },
    });
    const starting = fixture.supervisor
      .start({
        expectedGeneration: 0,
        installationId: fixture.installationId,
        launch,
      })
      .catch((error: unknown) => error);
    await entered.promise;

    await within(fixture.supervisor.shutdown("host closing"));

    expect(await starting).toMatchObject({ code: "startup-failed" });
    expect(await fixture.row()).toMatchObject(idleAt(2, 0));
  });

  it("settles a failed automatic start that shutdown interrupted idle with one spent attempt once its teardown settles", async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const fixture = await harness({
      ownership: LEASE,
      stopRetainedContainer: () => {
        entered.resolve();
        return gate.promise;
      },
    });
    const idle = await retainedIdle(fixture);
    const failing = fixture.supervisor.failStart({
      expectedGeneration: idle.generation,
      installationId: fixture.installationId,
    });
    await entered.promise;

    const closing = fixture.supervisor.shutdown("host closing");
    gate.resolve();
    await within(failing);
    await within(closing);

    expect(await fixture.row()).toMatchObject(idleAt(idle.generation + 2, 1));
  });
});

async function abandonedStart(
  fixture: Awaited<ReturnType<typeof harness>>,
  nowMs: number
) {
  const starting = await startUnder(fixture.store, {
    holder: "replica-gone",
    installationId: fixture.installationId,
    leaseExpiresAt: nowMs - 1,
    now: nowMs - 60_000,
  });
  return fixture.store.setInstallationContainerId({
    containerId: "container-gone",
    expectedGeneration: starting.generation,
    installationId: fixture.installationId,
    now: nowMs - 60_000,
  });
}

async function retainedIdle(fixture: Awaited<ReturnType<typeof harness>>) {
  const idle = await idleEnabled(fixture.store, fixture.installationId);
  return fixture.store.setInstallationContainerId({
    containerId: "container-gone",
    expectedGeneration: idle.generation,
    installationId: fixture.installationId,
    now: Date.now(),
  });
}

describe("Abandoned start end state", () => {
  it("takes over a dead holder's start, stops its container, and settles it idle with one spent attempt", async () => {
    const fixture = await harness({ ownership: LEASE });
    const starting = await abandonedStart(fixture, Date.now());

    await fixture.supervisor.takeOver({
      installation: starting,
      reason: "Recovering an abandoned Program",
    });

    expect(fixture.stopRetainedContainer).toHaveBeenCalledWith(
      "container-gone"
    );
    expect(await fixture.row()).toMatchObject(
      idleAt(starting.generation + 1, 1)
    );
    await within(fixture.supervisor.shutdown("done"));
  });

  it("keeps holding a taken-over start as stopping while its teardown is pending, then settles it idle with one spent attempt", async () => {
    const gate = Promise.withResolvers<void>();
    const fixture = await harness({
      ownership: LEASE,
      stopRetainedContainer: () => gate.promise,
    });
    const starting = await abandonedStart(fixture, Date.now());

    await expect(
      fixture.supervisor.takeOver({
        installation: starting,
        reason: "Recovering an abandoned Program",
      })
    ).rejects.toMatchObject({ code: "cleanup-pending" });

    expect(await fixture.row()).toMatchObject({
      generation: starting.generation + 1,
      holder: LEASE.holder,
      startAttempts: 1,
      status: "stopping",
    });
    gate.resolve();
    await vi.waitFor(async () => {
      expect(await fixture.row()).toMatchObject(
        idleAt(starting.generation + 1, 1)
      );
    });
    await within(fixture.supervisor.shutdown("done"));
  });

  it("touches no store state when another replica took over the abandoned start first", async () => {
    const fixture = await harness({ ownership: LEASE });
    const nowMs = Date.now();
    const starting = await abandonedStart(fixture, nowMs);
    const taken = await fixture.store.stopInstallation({
      by: "takeover",
      expectedGeneration: starting.generation,
      expectedHolder: "replica-gone",
      expectedLeaseExpiresAt: nowMs - 1,
      holder: "replica-c",
      installationId: fixture.installationId,
      leaseExpiresAt: nowMs + 60_000,
      now: nowMs,
    });

    await expect(
      fixture.supervisor.takeOver({
        installation: starting,
        reason: "Recovering an abandoned Program",
      })
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);

    expect(fixture.stopRetainedContainer).not.toHaveBeenCalled();
    expect(await fixture.row()).toEqual(taken);
    await within(fixture.supervisor.shutdown("done"));
  });
});

describe("Start cleanup", () => {
  it("settles idle with one spent attempt and releases files when stopping the retained container rejects, keeping the container ID", async () => {
    const { installationId, release, row, store, supervisor } = await harness({
      stopRetainedContainer: () => Promise.reject(new Error("driver down")),
    });
    await store.setInstallationContainerId({
      containerId: "retained-1",
      expectedGeneration: 0,
      installationId,
      now: 1,
    });

    await expect(
      supervisor.start({ expectedGeneration: 0, installationId, launch })
    ).rejects.toMatchObject({ code: "startup-failed" });

    expect(await row()).toMatchObject({
      ...idleAt(2, 1),
      containerId: "retained-1",
    });
    expect(release).toHaveBeenCalledWith(installationId);
    await within(supervisor.shutdown("done"));
  });

  it("keeps a failed start stopping under its holder while cleanup is pending, then settles it idle with startAttempts 1 in the background", async () => {
    const stopping = Promise.withResolvers<void>();
    const fixture = await harness({
      handle: { stop: vi.fn(() => stopping.promise) },
      ownership: LEASE,
    });
    const supervisor = fixture.supervisorFor(LEASE, {
      gateway: {
        connect: () => Promise.reject(new Error("hello refused")),
        connectDevelopment: () => Promise.reject(new Error("unused")),
      },
    });

    await expect(
      supervisor.start({
        expectedGeneration: 0,
        installationId: fixture.installationId,
        launch,
      })
    ).rejects.toMatchObject({ code: "cleanup-pending" });

    expect(await fixture.row()).toMatchObject({
      enabled: true,
      generation: 2,
      holder: LEASE.holder,
      startAttempts: 1,
      status: "stopping",
    });
    stopping.resolve();
    await vi.waitFor(async () => {
      expect(await fixture.row()).toMatchObject(idleAt(2, 1));
    });
    await within(supervisor.shutdown("done"));
  });

  it("leaves a start alone when its starter renews the lease before recovery's take-over lands", async () => {
    const fixture = await harness({ ownership: LEASE_B });
    const { installationId, row, store, stopRetainedContainer, supervisor } =
      fixture;
    const nowMs = Date.now();
    const starting = await startUnder(store, {
      holder: "replica-a",
      installationId,
      leaseExpiresAt: nowMs - 1,
      now: nowMs - 60_000,
    });
    await store.setInstallationContainerId({
      containerId: "container-a",
      expectedGeneration: starting.generation,
      installationId,
      now: nowMs - 60_000,
    });
    const recovery = createModuleRuntimeRecovery({
      store,
      supervisor: {
        active: (id) => supervisor.active(id),
        failStart: (input) => supervisor.failStart(input),
        ownership: supervisor.ownership,
        start: (input) => supervisor.start(input),
        takeOver: async (input) => {
          await store.renewInstallationLease({
            expectedGeneration: starting.generation,
            holder: "replica-a",
            installationId,
            leaseExpiresAt: nowMs + 60_000,
            now: nowMs,
          });
          return supervisor.takeOver(input);
        },
      },
    });

    expect(
      await recovery.recover({ launch: () => Promise.resolve(launch) })
    ).toEqual([]);

    expect(stopRetainedContainer).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({
      generation: starting.generation,
      holder: "replica-a",
      leaseExpiresAt: nowMs + 60_000,
      startAttempts: 0,
      status: "starting",
    });
    await within(supervisor.shutdown("done"));
  });
});

describe("Dead-holder recovery", () => {
  async function seededRows(
    rows: readonly {
      readonly holder: string | null;
      readonly name: string;
    }[],
    isOwnerDead: (installation: Installation) => boolean
  ) {
    const mod = await publishedModule();
    const version = await mod.publish("1.0.0");
    const ids: InstallationId[] = [];
    for (const { holder, name } of rows) {
      const id = installationIdSchema.parse(name);
      await mod.store.createInstallation({ id, now: 0, version });
      if (holder === null) {
        await idleEnabled(mod.store, id);
      } else {
        await startUnder(mod.store, { holder, installationId: id, now: 1 });
      }
      ids.push(id);
    }
    const supervisor = {
      active: vi.fn<ModuleProgramSupervisor["active"]>(() =>
        Promise.resolve(null)
      ),
      failStart: vi.fn<ModuleProgramSupervisor["failStart"]>(() =>
        Promise.resolve()
      ),
      ownership: resolveModuleOwnership({
        holder: "replica-a",
        isOwnerDead,
        kind: "custom",
      }),
      start: vi.fn<ModuleProgramSupervisor["start"]>((input) =>
        Promise.resolve({
          contentId: version.contentId,
          generation: input.expectedGeneration + 1,
          installationId: input.installationId,
          runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-recovered"),
        })
      ),
      takeOver: vi.fn<ModuleProgramSupervisor["takeOver"]>(() =>
        Promise.resolve()
      ),
    };
    return { contentId: version.contentId, ids, store: mod.store, supervisor };
  }

  it("keeps taking over later dead holders after a stale one and reports the real failures", async () => {
    const { ids, store, supervisor } = await seededRows(
      [
        { holder: "gone-a", name: "a-stale" },
        { holder: "gone-b", name: "b-broken" },
        { holder: "gone-c", name: "c-fine" },
      ],
      () => true
    );
    supervisor.takeOver
      .mockRejectedValueOnce(new ModuleStoreConflictError("moved on"))
      .mockRejectedValueOnce(new Error("container still running"));
    const recovery = createModuleRuntimeRecovery({ store, supervisor });

    await expect(recovery.recover()).rejects.toThrow("container still running");

    expect(
      supervisor.takeOver.mock.calls.map(([input]) => input.installation.id)
    ).toEqual(ids);
  });

  it("never takes over a start whose holder a custom policy calls alive and starts only enabled idle rows", async () => {
    const isOwnerDead = vi.fn((_installation: Installation) => false);
    const { ids, store, supervisor } = await seededRows(
      [
        { holder: null, name: "a-idle" },
        { holder: "elsewhere", name: "b-held" },
      ],
      isOwnerDead
    );
    const recovery = createModuleRuntimeRecovery({ store, supervisor });

    expect(
      await recovery.recover({ launch: () => Promise.resolve(launch) })
    ).toEqual([{ installationId: ids[0], kind: "started" }]);

    expect(supervisor.takeOver).not.toHaveBeenCalled();
    expect(isOwnerDead).toHaveBeenCalledWith(
      expect.objectContaining({ id: ids[1] })
    );
  });

  it("never asks a custom policy about an idle row or one this process runs, but asks about a row that only carries its holder name", async () => {
    const isOwnerDead = vi.fn((_installation: Installation) => false);
    const { contentId, ids, store, supervisor } = await seededRows(
      [
        { holder: null, name: "a-idle" },
        { holder: "replica-a", name: "b-running" },
        { holder: "elsewhere", name: "c-held" },
        { holder: "replica-a", name: "d-same-name" },
      ],
      isOwnerDead
    );
    supervisor.active.mockImplementation((installationId) =>
      Promise.resolve(
        installationId === ids[1]
          ? {
              contentId,
              generation: 1,
              installationId,
              runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-local"),
            }
          : null
      )
    );
    const recovery = createModuleRuntimeRecovery({ store, supervisor });

    expect(
      await recovery.recover({ launch: () => Promise.resolve(launch) })
    ).toEqual([{ installationId: ids[0], kind: "started" }]);

    expect(
      isOwnerDead.mock.calls.map(([installation]) => installation.id)
    ).toEqual([ids[2], ids[3]]);
    expect(
      (await store.getGatewayContext(ids[2] as InstallationId))?.installation
    ).toMatchObject({ holder: "elsewhere", status: "starting" });
  });
});

describe("Ownership policy holders", () => {
  it("requires a custom policy to name a non-empty holder", () => {
    const isOwnerDead = () => false;
    // @ts-expect-error a custom policy must name its holder
    const holderless: ModuleOwnershipPolicy = { isOwnerDead, kind: "custom" };

    expect(() => resolveModuleOwnership(holderless)).toThrow(TypeError);
    expect(() =>
      resolveModuleOwnership({ holder: " ", isOwnerDead, kind: "custom" })
    ).toThrow(TypeError);
    expect(
      resolveModuleOwnership({
        holder: "replica-a",
        isOwnerDead,
        kind: "custom",
      }).holder
    ).toBe("replica-a");
  });

  it("always holds a process-owned Installation under the encoded process identity", async () => {
    const overridden: ModuleOwnershipPolicy = {
      // @ts-expect-error a process policy has no holder override
      holder: "opaque",
      kind: "process",
      liveness: PROCESS.liveness,
    };

    expect(resolveModuleOwnership(overridden).holder).toBe(
      encodeProcessHolder(LIVE_HOST)
    );
    const fixture = await harness({ ownership: overridden });
    await fixture.supervisor.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch,
    });
    expect(await fixture.row()).toMatchObject({
      holder: encodeProcessHolder(LIVE_HOST),
      status: "active",
    });
    await within(fixture.supervisor.shutdown("done"));
  });
});
