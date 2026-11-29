import { createPortableProcess } from "@foundry/lib/process-identity";
import { describe, expect, it, vi } from "vitest";
import {
  type InstallationId,
  installationIdSchema,
  runtimeInstanceIdSchema,
} from "../domain";
import { ModuleStoreConflictError } from "../errors";
import type {
  ModuleGatewayClose,
  ModuleGatewaySession,
} from "../gateway/types";
import type {
  ModuleProgramRuntimeAdapter,
  ModuleProgramRuntimeHandle,
  ModuleProgramSupervisor,
} from "../platform/contracts";
import {
  type ModuleOwnershipPolicy,
  resolveModuleOwnership,
} from "../platform/ownership";
import {
  type CreateModuleProgramSupervisorOptions,
  createModuleProgramSupervisor,
} from "../platform/program-supervisor";
import { encodeProcessHolder } from "../platform/program-teardown";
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

function releasedAt(generation: number) {
  return {
    generation,
    holder: null,
    leaseExpiresAt: null,
    runtimeInstanceId: null,
    status: "starting",
  };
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
  const row = async () =>
    (await mod.store.getGatewayContext(installationId))?.installation;
  return {
    dropSession: drop,
    files,
    handle,
    installationId,
    release,
    row,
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

  it("stops the container and settles disabled when the Gateway session close never settles", async () => {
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
      expect(await row()).toMatchObject({ status: "disabled" });
    });
    expect(handle.stop).toHaveBeenCalled();
    await within(supervisor.shutdown("done"));
  });

  it("reports a detach whose session close never settles as cleanup-pending and writes detached only once it finishes", async () => {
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
      holder: LEASE.holder,
      status: "active",
    });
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
      expect(await row()).toMatchObject({ holder: null, status: "detached" });
    });
    await expect(supervisor.attach({ installationId })).resolves.toEqual(
      started
    );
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
      holder:
        winners[0]?.ownership.kind === "lease"
          ? winners[0].ownership.holder
          : "",
      status: "active",
    });
    for (const { supervisor } of replicas) {
      await within(supervisor.shutdown("done"));
    }
    await within(fixture.supervisor.shutdown("done-a"));
  });

  it("puts a detached row back to detached and unowned when the Program socket cannot be opened", async () => {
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
  it("restores an expired holder's active row when the Program socket cannot be opened", async () => {
    const fixture = await harness({ ownership: LEASE });
    const nowMs = Date.now();
    const liveId = runtimeInstanceIdSchema.parse("rt-live");
    const starting = await fixture.store.beginInstallationTransition({
      expectedGeneration: 0,
      holder: "replica-gone",
      installationId: fixture.installationId,
      leaseExpiresAt: nowMs - 1,
      now: nowMs - 60_000,
      status: "starting",
    });
    const observed = await fixture.store.settleInstallationStatus({
      expectedGeneration: starting.generation,
      holder: "replica-gone",
      installationId: fixture.installationId,
      leaseExpiresAt: nowMs - 1,
      now: nowMs - 60_000,
      runtimeInstanceId: liveId,
      status: "active",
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
      generation: observed.generation,
      holder: "replica-gone",
      leaseExpiresAt: nowMs - 1,
      runtimeInstanceId: liveId,
      status: "active",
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

  it("stops a handle that cannot detach and leaves the row unowned and starting so recovery restarts it", async () => {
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
      releasedAt(fixture.started.generation + 1)
    );
    const restarting = fixture.supervisorFor(LEASE_B);
    const recovery = createModuleRuntimeRecovery({
      ownership: LEASE_B,
      store: fixture.store,
      supervisor: restarting,
    });
    expect(
      await recovery.recoverEnabled({ launch: () => Promise.resolve(launch) })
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
    await fixture.store.setInstallationLease({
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

  it("settles failed at a fenced generation when it still owns the dropped session", async () => {
    const fixture = await harness({ ownership: LEASE });
    const started = await fixture.supervisor.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch,
    });

    fixture.dropSession("Socket dropped");

    await vi.waitFor(async () => {
      expect(await fixture.row()).toMatchObject({
        generation: started.generation + 1,
        holder: null,
        leaseExpiresAt: null,
        runtimeInstanceId: null,
        status: "failed",
      });
    });
    expect(fixture.handle.stop).toHaveBeenCalled();
    await within(fixture.supervisor.shutdown("done"));
  });

  it("keeps holding a dropped session's row as stopping until its teardown settles, then settles failed unowned", async () => {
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
      generation: started.generation + 1,
      holder: LEASE.holder,
      status: "stopping",
    });
    stopping.resolve();
    await vi.waitFor(async () => {
      expect(await fixture.row()).toMatchObject({
        generation: started.generation + 1,
        holder: null,
        leaseExpiresAt: null,
        runtimeInstanceId: null,
        status: "failed",
      });
    });
    await within(fixture.supervisor.shutdown("done"));
  });

  it("retries claiming a dropped session's row after a store error and settles it failed unowned once the store answers", async () => {
    const fixture = await harness({ ownership: LEASE });
    const started = await fixture.supervisor.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch,
    });
    vi.spyOn(
      fixture.store,
      "beginInstallationTransition"
    ).mockRejectedValueOnce(new Error("store unavailable"));

    fixture.dropSession("Socket dropped");

    await vi.waitFor(async () => {
      expect(await fixture.row()).toMatchObject({
        generation: started.generation + 1,
        holder: null,
        leaseExpiresAt: null,
        runtimeInstanceId: null,
        status: "failed",
      });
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
    vi.spyOn(
      fixture.store,
      "beginInstallationTransition"
    ).mockImplementationOnce(async () => {
      taken.resolve(
        await fixture.store.setInstallationLease({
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
    });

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
    "hands a cleanly shut down $mode Installation back unowned so recovery starts it again at once",
    async ({ ownership }) => {
      const fixture = await harness({ ownership });
      const started = await fixture.supervisor.start({
        expectedGeneration: 0,
        installationId: fixture.installationId,
        launch,
      });

      await within(fixture.supervisor.shutdown("host closing"));

      expect(fixture.handle.stop).toHaveBeenCalled();
      expect(await fixture.row()).toMatchObject(
        releasedAt(started.generation + 1)
      );
      const next = fixture.supervisorFor(ownership);
      const recovery = createModuleRuntimeRecovery({
        ownership,
        store: fixture.store,
        supervisor: next,
      });
      expect(
        await recovery.recoverEnabled({ launch: () => Promise.resolve(launch) })
      ).toEqual([{ installationId: fixture.installationId, kind: "started" }]);
      expect(await fixture.row()).toMatchObject({
        generation: started.generation + 2,
        holder: resolveModuleOwnership(ownership).holder,
        status: "active",
      });
      await within(next.shutdown("done"));
    }
  );

  it("releases ownership after an explicit release so the same supervisor can recover it", async () => {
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
    expect(await fixture.row()).toMatchObject(
      releasedAt(started.generation + 1)
    );
    const recovery = createModuleRuntimeRecovery({
      ownership: LEASE,
      store: fixture.store,
      supervisor: fixture.supervisor,
    });
    expect(
      await recovery.recoverEnabled({ launch: () => Promise.resolve(launch) })
    ).toEqual([{ installationId: fixture.installationId, kind: "started" }]);
    await within(fixture.supervisor.shutdown("done"));
  });

  it("keeps the holder while a release teardown is pending and releases it once the teardown settles", async () => {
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
      generation: started.generation + 1,
      holder: LEASE.holder,
      status: "starting",
    });
    stopping.resolve();
    await vi.waitFor(async () => {
      expect(await fixture.row()).toMatchObject(
        releasedAt(started.generation + 1)
      );
    });
  });

  it("keeps the holder when a release teardown fails", async () => {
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
      generation: started.generation + 1,
      holder: LEASE.holder,
      status: "starting",
    });
  });

  it("releases a start that shutdown interrupted once its cleanup settles", async () => {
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
    expect(await fixture.row()).toMatchObject(releasedAt(1));
  });

  it("releases an abandoned start that shutdown interrupted once its teardown settles", async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const fixture = await harness({
      ownership: LEASE,
      stopRetainedContainer: () => {
        entered.resolve();
        return gate.promise;
      },
    });
    const nowMs = Date.now();
    const starting = await abandonedStart(fixture, nowMs);
    const failing = fixture.supervisor.failStart({
      expectedGeneration: starting.generation,
      expectedHolder: "replica-gone",
      expectedLeaseExpiresAt: nowMs - 1,
      installationId: fixture.installationId,
    });
    await entered.promise;

    const closing = fixture.supervisor.shutdown("host closing");
    gate.resolve();
    await within(failing);
    await within(closing);

    expect(await fixture.row()).toMatchObject(
      releasedAt(starting.generation + 1)
    );
  });
});

async function abandonedStart(
  fixture: Awaited<ReturnType<typeof harness>>,
  nowMs: number
) {
  const starting = await fixture.store.beginInstallationTransition({
    expectedGeneration: 0,
    holder: "replica-gone",
    installationId: fixture.installationId,
    leaseExpiresAt: nowMs - 1,
    now: nowMs - 60_000,
    status: "starting",
  });
  await fixture.store.setInstallationContainerId({
    containerId: "container-gone",
    expectedGeneration: starting.generation,
    installationId: fixture.installationId,
    now: nowMs - 60_000,
  });
  return starting;
}

describe("Abandoned start end state", () => {
  it("settles an abandoned start failed with ownership cleared", async () => {
    const fixture = await harness({ ownership: LEASE });
    const nowMs = Date.now();
    const starting = await abandonedStart(fixture, nowMs);

    await fixture.supervisor.failStart({
      expectedGeneration: starting.generation,
      expectedHolder: "replica-gone",
      expectedLeaseExpiresAt: nowMs - 1,
      installationId: fixture.installationId,
    });

    expect(fixture.stopRetainedContainer).toHaveBeenCalledWith(
      "container-gone"
    );
    expect(await fixture.row()).toMatchObject({
      generation: starting.generation + 1,
      holder: null,
      leaseExpiresAt: null,
      runtimeInstanceId: null,
      status: "failed",
    });
    await within(fixture.supervisor.shutdown("done"));
  });

  it("keeps holding an abandoned start while its teardown is pending, then settles it failed unowned", async () => {
    const gate = Promise.withResolvers<void>();
    const fixture = await harness({
      ownership: LEASE,
      stopRetainedContainer: () => gate.promise,
    });
    const nowMs = Date.now();
    const starting = await abandonedStart(fixture, nowMs);

    await expect(
      fixture.supervisor.failStart({
        expectedGeneration: starting.generation,
        expectedHolder: "replica-gone",
        expectedLeaseExpiresAt: nowMs - 1,
        installationId: fixture.installationId,
      })
    ).rejects.toMatchObject({ code: "cleanup-pending" });

    expect(await fixture.row()).toMatchObject({
      generation: starting.generation + 1,
      holder: LEASE.holder,
      status: "starting",
    });
    gate.resolve();
    await vi.waitFor(async () => {
      expect(await fixture.row()).toMatchObject({
        generation: starting.generation + 1,
        holder: null,
        leaseExpiresAt: null,
        runtimeInstanceId: null,
        status: "failed",
      });
    });
    await within(fixture.supervisor.shutdown("done"));
  });

  it("touches no store state when another replica took over the abandoned start", async () => {
    const fixture = await harness({ ownership: LEASE });
    const nowMs = Date.now();
    const starting = await abandonedStart(fixture, nowMs);
    const taken = await fixture.store.setInstallationLease({
      expectedGeneration: starting.generation,
      expectedHolder: "replica-gone",
      expectedLeaseExpiresAt: nowMs - 1,
      holder: "replica-c",
      installationId: fixture.installationId,
      leaseExpiresAt: nowMs + 60_000,
      now: nowMs,
    });

    await expect(
      fixture.supervisor.failStart({
        expectedGeneration: starting.generation,
        expectedHolder: "replica-gone",
        expectedLeaseExpiresAt: nowMs - 1,
        installationId: fixture.installationId,
      })
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);

    expect(fixture.stopRetainedContainer).not.toHaveBeenCalled();
    expect(await fixture.row()).toEqual(taken);
    await within(fixture.supervisor.shutdown("done"));
  });
});

describe("Start cleanup", () => {
  it("settles failed and releases files when stopping the retained container rejects, keeping the container ID", async () => {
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
      containerId: "retained-1",
      holder: null,
      status: "failed",
    });
    expect(release).toHaveBeenCalledWith(installationId);
    await within(supervisor.shutdown("done"));
  });

  it("keeps holding a failed start while its cleanup is pending, then settles it failed unowned", async () => {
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
      generation: 1,
      holder: LEASE.holder,
      status: "starting",
    });
    stopping.resolve();
    await vi.waitFor(async () => {
      expect(await fixture.row()).toMatchObject({
        generation: 1,
        holder: null,
        leaseExpiresAt: null,
        runtimeInstanceId: null,
        status: "failed",
      });
    });
    await within(supervisor.shutdown("done"));
  });

  it("does not tear down a start whose original starter is still alive when recovery abandons it", async () => {
    const fixture = await harness({
      ownership: { ...LEASE, holder: "replica-b" },
    });
    const { installationId, row, store, stopRetainedContainer, supervisor } =
      fixture;
    const nowMs = Date.now();
    const starting = await store.beginInstallationTransition({
      expectedGeneration: 0,
      holder: "replica-a",
      installationId,
      leaseExpiresAt: nowMs - 1,
      now: nowMs - 60_000,
      status: "starting",
    });
    await store.setInstallationContainerId({
      containerId: "container-a",
      expectedGeneration: starting.generation,
      installationId,
      now: nowMs - 60_000,
    });
    const recovery = createModuleRuntimeRecovery({
      ownership: { ...LEASE, holder: "replica-b" },
      store,
      supervisor,
    });

    const results = await recovery.recoverEnabled({
      launch: async () => {
        await store.setInstallationLease({
          expectedGeneration: starting.generation,
          expectedHolder: "replica-a",
          expectedLeaseExpiresAt: nowMs - 1,
          holder: "replica-a",
          installationId,
          leaseExpiresAt: nowMs + 60_000,
          now: nowMs,
        });
        throw new Error("no launch");
      },
    });

    expect(results).toEqual([
      { error: new Error("no launch"), installationId, kind: "failed" },
    ]);
    expect(stopRetainedContainer).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({
      generation: starting.generation,
      holder: "replica-a",
      leaseExpiresAt: nowMs + 60_000,
      status: "starting",
    });
    await within(supervisor.shutdown("done"));
  });
});

describe("Interrupted start recovery", () => {
  async function startingRows(
    rows: readonly {
      readonly holder: string | null;
      readonly name: string;
    }[]
  ) {
    const mod = await publishedModule();
    const version = await mod.publish("1.0.0");
    const ids: InstallationId[] = [];
    for (const { holder, name } of rows) {
      const id = installationIdSchema.parse(name);
      await mod.store.createInstallation({ id, now: 0, version });
      await mod.store.beginInstallationTransition({
        expectedGeneration: 0,
        ...(holder === null ? {} : { holder }),
        installationId: id,
        now: 1,
        status: "starting",
      });
      ids.push(id);
    }
    const supervisor = {
      failStart: vi.fn<ModuleProgramSupervisor["failStart"]>(() =>
        Promise.resolve()
      ),
      shutdown: vi.fn<ModuleProgramSupervisor["shutdown"]>(() =>
        Promise.resolve()
      ),
      start: vi.fn<ModuleProgramSupervisor["start"]>((input) =>
        Promise.resolve({
          contentId: version.contentId,
          generation: input.expectedGeneration + 1,
          installationId: input.installationId,
          runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-recovered"),
        })
      ),
      stop: vi.fn<ModuleProgramSupervisor["stop"]>(() => Promise.resolve()),
    };
    return { ids, store: mod.store, supervisor };
  }

  it("keeps stopping later interrupted starts after a stale one and reports the real failures", async () => {
    const { ids, store, supervisor } = await startingRows([
      { holder: null, name: "a-stale" },
      { holder: null, name: "b-broken" },
      { holder: null, name: "c-fine" },
    ]);
    supervisor.stop
      .mockRejectedValueOnce(new ModuleStoreConflictError("moved on"))
      .mockRejectedValueOnce(new Error("container still running"));
    const recovery = createModuleRuntimeRecovery({ store, supervisor });

    await expect(recovery.stopInterrupted("Host restarted")).rejects.toThrow(
      "container still running"
    );

    expect(
      supervisor.stop.mock.calls.map(([input]) => input.installationId)
    ).toEqual(ids);
  });

  it("recovers a start that recovery fenced even when a custom policy calls its owner alive", async () => {
    const { ids, store, supervisor } = await startingRows([
      { holder: null, name: "a-fenced" },
      { holder: "elsewhere", name: "b-held" },
    ]);
    const isOwnerDead = vi.fn(() => false);
    const recovery = createModuleRuntimeRecovery({
      ownership: { holder: "replica-a", isOwnerDead, kind: "custom" },
      store,
      supervisor,
    });

    expect(
      await recovery.recoverEnabled({ launch: () => Promise.resolve(launch) })
    ).toEqual([{ installationId: ids[0], kind: "started" }]);
    await recovery.stopInterrupted("Host restarted");

    expect(
      supervisor.stop.mock.calls.map(([input]) => input.installationId)
    ).toEqual([ids[0]]);
    expect(isOwnerDead).toHaveBeenCalledWith(
      expect.objectContaining({ id: ids[1] })
    );
  });

  it("never asks a custom policy about an unowned start, which no live custom start can write", async () => {
    const { ids, store, supervisor } = await startingRows([
      { holder: null, name: "a-released" },
      { holder: "elsewhere", name: "b-held" },
    ]);
    const isOwnerDead = vi.fn(() => false);
    const recovery = createModuleRuntimeRecovery({
      ownership: { holder: "replica-a", isOwnerDead, kind: "custom" },
      store,
      supervisor,
    });

    await recovery.normalizeInterrupted();
    expect(
      await recovery.recoverEnabled({ launch: () => Promise.resolve(launch) })
    ).toEqual([{ installationId: ids[0], kind: "started" }]);

    expect(isOwnerDead).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: ids[0] })
    );
    expect(
      (await store.getGatewayContext(ids[1] as InstallationId))?.installation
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
