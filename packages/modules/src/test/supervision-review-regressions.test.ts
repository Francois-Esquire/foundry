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
  ModuleProgramRuntimeHandle,
  ModuleProgramSupervisor,
} from "../platform/contracts";
import type { ModuleOwnershipPolicy } from "../platform/ownership";
import { createModuleProgramSupervisor } from "../platform/program-supervisor";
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
const launch = {
  files: "none",
  resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
} as const;
const never = () => new Promise<void>(() => undefined);

function within<T>(promise: Promise<T>, ms = 1000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`still waiting after ${ms}ms`)), ms)
    ),
  ]);
}

async function harness(
  options: {
    readonly attach?: () => Promise<ModuleProgramRuntimeHandle>;
    readonly closeSession?: () => Promise<void>;
    readonly handle?: Partial<ModuleProgramRuntimeHandle>;
    readonly ownership?: ModuleOwnershipPolicy;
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
  const closed = Promise.withResolvers<ModuleGatewayClose>();
  const session: ModuleGatewaySession = {
    close: vi.fn(options.closeSession ?? (() => Promise.resolve())),
    closed: closed.promise,
    mode: "runtime",
    publishCatalogChange: () => Promise.resolve(),
  };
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
  const supervisor = createModuleProgramSupervisor({
    files,
    gateway: {
      connect: () => Promise.resolve(session),
      connectDevelopment: () => Promise.reject(new Error("unused")),
    },
    ...(options.ownership === undefined
      ? {}
      : { ownership: options.ownership }),
    removeContainer: () => Promise.resolve(),
    runtime: {
      ...(options.attach === undefined ? {} : { attach: options.attach }),
      start: () => Promise.resolve(handle),
    },
    stopRetainedContainer,
    store: mod.store,
    teardownObservationMs: OBSERVATION_MS,
    versions: createModuleVersions({
      artifacts: mod.artifacts,
      store: mod.store,
    }),
  });
  const row = async () =>
    (await mod.store.getGatewayContext(installationId))?.installation;
  return {
    dropSession: (reason: string) =>
      closed.resolve({ code: "transport-closed", reason }),
    files,
    handle,
    installationId,
    release,
    row,
    session,
    stopRetainedContainer,
    store: mod.store,
    supervisor,
    version,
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

describe("Failed attach cleanup", () => {
  const failedAttach = async (closeTransport: () => Promise<void>) => {
    const transport = {
      ...createIdleTransport().transport,
      close: vi.fn(closeTransport),
    };
    const attachHandle = {
      detach: vi.fn(() =>
        Promise.reject(
          new Error("Container cannot be non-destructively detached")
        )
      ),
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-attached"),
      stop: vi.fn(() => Promise.resolve()),
      transport,
    } satisfies ModuleProgramRuntimeHandle;
    const fixture = await harness({
      attach: () => Promise.resolve(attachHandle),
    });
    const begun = await fixture.store.beginInstallationTransition({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      now: 1,
      status: "starting",
    });
    await fixture.store.settleInstallationStatus({
      expectedGeneration: begun.generation,
      installationId: fixture.installationId,
      now: 1,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-before-attach"),
      status: "active",
    });
    vi.spyOn(fixture.store, "setInstallationLease").mockRejectedValueOnce(
      new ModuleStoreConflictError("lease moved")
    );
    const attaching = fixture.supervisor.attach({
      installationId: fixture.installationId,
      signal: AbortSignal.timeout(5000),
    });
    return { attachHandle, attaching, transport };
  };

  it("closes the transport of a handle whose detach rejects and keeps the attach error", async () => {
    const { attachHandle, attaching, transport } = await failedAttach(() =>
      Promise.resolve()
    );
    await expect(attaching).rejects.toMatchObject({
      code: "attach-failed",
      message: expect.stringContaining("lease moved"),
    });
    expect(attachHandle.detach).toHaveBeenCalled();
    expect(transport.close).toHaveBeenCalled();
    expect(attachHandle.stop).not.toHaveBeenCalled();
  });

  it("carries a failed transport close alongside the attach error", async () => {
    const { attaching } = await failedAttach(() =>
      Promise.reject(new Error("transport stuck"))
    );
    const error = await attaching.catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      cause: {
        errors: [{ message: "lease moved" }, { message: "transport stuck" }],
      },
      code: "attach-failed",
      message: expect.stringContaining("lease moved"),
    });
  });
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
        status: "failed",
      });
    });
    expect(fixture.handle.stop).toHaveBeenCalled();
    await within(fixture.supervisor.shutdown("done"));
  });

  it("stops its own container on shutdown and leaves the row at a fenced generation for recovery", async () => {
    const fixture = await harness({ ownership: LEASE });
    const started = await fixture.supervisor.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch,
    });

    await within(fixture.supervisor.shutdown("host closing"));

    expect(fixture.handle.stop).toHaveBeenCalled();
    expect(await fixture.row()).toMatchObject({
      generation: started.generation + 1,
      holder: LEASE.holder,
      status: "starting",
    });
  });

  it("does not stop a container another replica now holds when shutting down", async () => {
    const { handle, owned, row, supervisor } = await takenOver();

    await within(supervisor.shutdown("host closing"));

    expect(handle.stop).not.toHaveBeenCalled();
    expect(await row()).toEqual(owned);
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
      ownership: { isOwnerDead, kind: "custom" },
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
});
