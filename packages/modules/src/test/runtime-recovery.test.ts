import { describe, expect, it, vi } from "vitest";
import {
  type InstallationId,
  installationIdSchema,
  MAX_START_ATTEMPTS,
  runtimeInstanceIdSchema,
} from "../domain";
import { ensureInstallation } from "../management";
import type { Modules } from "../modules";
import { validateModuleActivation } from "../platform/activation";
import { createModuleRuntimeRecovery } from "../platform/runtime-recovery";
import {
  installationFixture,
  installationId,
  launch,
  settings,
} from "./helpers/installation-fixture";
import {
  publishedModule,
  WEATHER,
  weatherProvider,
} from "./helpers/published-module";

const PREVIOUS = "host:previous-boot";

async function failedStartsBy(
  store: Modules,
  id: InstallationId,
  count: number
): Promise<void> {
  for (let spent = 0; spent < count; spent += 1) {
    const current = (await store.getGatewayContext(id))?.installation;
    const held = { holder: PREVIOUS, installationId: id, now: 2 };
    const starting = await store.startInstallation({
      ...held,
      by: current?.enabled ? "automatic" : "user",
      expectedGeneration: current?.generation ?? 0,
      leaseExpiresAt: null,
    });
    const stopping = await store.stopInstallation({
      ...held,
      by: "failure",
      expectedGeneration: starting.generation,
      leaseExpiresAt: null,
    });
    await store.settleInstallation({
      ...held,
      expectedGeneration: stopping.generation,
      to: "stopped",
    });
  }
}

describe("Interrupted occurrences' retained containers", () => {
  async function interruptedWithContainer(
    status: "starting" | "stopping",
    stopContainer: () => Promise<void> = () => Promise.resolve(),
    priorFailedStarts = 0
  ) {
    const order: string[] = [];
    const files = {
      backup: () => Promise.resolve(),
      delete: () => Promise.resolve(),
      discardBackup: () => Promise.resolve(),
      prepare: () => Promise.reject(new Error("not started here")),
      release: vi.fn((id: InstallationId) => {
        order.push(`release files ${id}`);
        return Promise.resolve();
      }),
      restoreBackup: () => Promise.resolve(false),
    };
    const module = await publishedModule({
      files,
      stopRetainedContainer: async (containerId) => {
        order.push(`stop ${containerId}`);
        await stopContainer();
      },
    });
    const v1 = await module.publish("1.0.0");
    await ensureInstallation({
      installationId,
      now: 0,
      store: module.store,
      version: v1,
    });
    const held = {
      holder: PREVIOUS,
      installationId,
      leaseExpiresAt: null,
      now: 1,
    };
    await failedStartsBy(module.store, installationId, priorFailedStarts);
    const idle = await module.store.getGatewayContext(installationId);
    let left = await module.store.startInstallation({
      ...held,
      by: priorFailedStarts > 0 ? "automatic" : "user",
      expectedGeneration: idle?.installation.generation ?? 0,
    });
    if (status === "stopping") {
      left = await module.store.stopInstallation({
        ...held,
        by: "user",
        expectedGeneration: left.generation,
      });
    }
    await module.store.setInstallationContainerId({
      containerId: "container-1",
      expectedGeneration: left.generation,
      installationId,
      now: 1,
    });
    const recovery = createModuleRuntimeRecovery({
      store: module.store,
      supervisor: module.programs,
    });
    const row = async () =>
      (await module.store.getGatewayContext(installationId))?.installation;
    return {
      files,
      left,
      order,
      programs: module.programs,
      recovery,
      row,
      store: module.store,
      v1,
    };
  }

  const releaseFiles = `release files ${installationId}`;

  it("takes over a dead host's start, stopping its container before releasing its files, and settles idle and still enabled", async () => {
    const { order, programs, recovery, row } =
      await interruptedWithContainer("starting");
    expect(await recovery.recover()).toEqual([]);
    expect(order).toEqual(["stop container-1", releaseFiles]);
    expect(await row()).toMatchObject({
      enabled: true,
      holder: null,
      startAttempts: 1,
      status: "idle",
    });
    expect(await programs.active(installationId)).toBeNull();
  });

  it("completes a dead host's user stop through its container and settles idle, not enabled", async () => {
    const { order, recovery, row } = await interruptedWithContainer("stopping");
    await recovery.recover();
    expect(order).toEqual(["stop container-1", releaseFiles]);
    expect(await row()).toMatchObject({
      enabled: false,
      holder: null,
      startAttempts: 0,
      status: "idle",
    });
  });

  it("takes over every dead holder's row even when one take-over's container stop fails", async () => {
    const { files, programs, recovery, row, store, v1 } =
      await interruptedWithContainer("stopping", () =>
        Promise.reject(new Error("container still running"))
      );
    const laterId = installationIdSchema.parse("later-installation");
    const later = await ensureInstallation({
      installationId: laterId,
      now: 0,
      store,
      version: v1,
    });
    const held = {
      holder: PREVIOUS,
      installationId: laterId,
      leaseExpiresAt: null,
      now: 1,
    };
    const starting = await store.startInstallation({
      ...held,
      by: "user",
      expectedGeneration: later.generation,
    });
    const left = await store.settleInstallation({
      ...held,
      expectedGeneration: starting.generation,
      leaseExpiresAt: null,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-left"),
      to: "active",
    });

    await expect(recovery.recover()).rejects.toThrow("Could not");
    expect(files.release).not.toHaveBeenCalledWith(installationId);
    expect(await row()).toMatchObject({
      holder: programs.ownership.holder,
      status: "stopping",
    });
    expect(
      (await store.getGatewayContext(laterId))?.installation
    ).toMatchObject({
      enabled: true,
      generation: left.generation + 1,
      holder: null,
      startAttempts: 0,
      status: "idle",
    });
  });

  it("keeps the files and leaves the row stopping under this host when a dead host's container cannot be stopped", async () => {
    const { files, left, programs, recovery, row } =
      await interruptedWithContainer("starting", () =>
        Promise.reject(new Error("container still running"))
      );
    await expect(recovery.recover()).rejects.toThrow("Could not");
    expect(files.release).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({
      enabled: true,
      generation: left.generation + 1,
      holder: programs.ownership.holder,
      startAttempts: 1,
      status: "stopping",
    });
  });

  const noLaunch = () => Promise.reject(new Error("no launch"));

  it("stops the dead host's container before spending the attempt of a launch that cannot be resolved", async () => {
    const { order, recovery, row } = await interruptedWithContainer("starting");
    expect(await recovery.recover({ launch: noLaunch })).toEqual([
      { error: new Error("no launch"), installationId, kind: "failed" },
    ]);
    expect(order).toEqual([
      "stop container-1",
      releaseFiles,
      "stop container-1",
      releaseFiles,
    ]);
    expect(await row()).toMatchObject({
      enabled: true,
      startAttempts: 2,
      status: "idle",
    });
  });

  it("keeps the files when a take-over's container stop fails, spends the attempt once, and shutdown finishes the teardown", async () => {
    let stops = 0;
    const { files, order, programs, recovery, row } =
      await interruptedWithContainer("starting", () => {
        stops += 1;
        return stops === 1
          ? Promise.reject(new Error("container still running"))
          : Promise.resolve();
      });
    const resolve = vi.fn(noLaunch);
    await expect(recovery.recover({ launch: resolve })).rejects.toMatchObject({
      code: "teardown-failed",
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(files.release).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({
      holder: programs.ownership.holder,
      startAttempts: 1,
      status: "stopping",
    });

    await programs.shutdown("Host closing");
    expect(order).toEqual([
      "stop container-1",
      "stop container-1",
      releaseFiles,
    ]);
    expect(await row()).toMatchObject({
      enabled: true,
      holder: null,
      startAttempts: 1,
      status: "idle",
    });
  });

  it("reports the launch error with the incomplete cleanup when the abandoned start's container stop fails, then shutdown finishes it", async () => {
    let stops = 0;
    const { files, order, programs, recovery, row } =
      await interruptedWithContainer("starting", () => {
        stops += 1;
        return stops === 2
          ? Promise.reject(new Error("container still running"))
          : Promise.resolve();
      });
    const [result, ...rest] = await recovery.recover({ launch: noLaunch });
    expect(rest).toEqual([]);
    expect(result).toMatchObject({ installationId, kind: "failed" });
    const error = result?.kind === "failed" ? result.error : undefined;
    expect(error).toBeInstanceOf(AggregateError);
    expect(error).toMatchObject({
      errors: [{ message: "no launch" }, { code: "teardown-failed" }],
      message: `no launch; Could not completely stop Installation ${installationId}`,
    });
    expect(files.release).toHaveBeenCalledOnce();
    expect(order).toEqual([
      "stop container-1",
      releaseFiles,
      "stop container-1",
    ]);
    expect(await row()).toMatchObject({
      holder: programs.ownership.holder,
      startAttempts: 2,
      status: "stopping",
    });

    await programs.shutdown("Host closing");
    expect(order).toEqual([
      "stop container-1",
      releaseFiles,
      "stop container-1",
      "stop container-1",
      releaseFiles,
    ]);
    expect(await row()).toMatchObject({
      enabled: true,
      holder: null,
      startAttempts: 2,
      status: "idle",
    });
  });

  it("stops an exhausted occurrence's container before settling it failed, and launches nothing", async () => {
    const { order, recovery, row } = await interruptedWithContainer(
      "starting",
      () => Promise.resolve(),
      MAX_START_ATTEMPTS - 1
    );
    const resolve = vi.fn(noLaunch);
    expect(await recovery.recover({ launch: resolve })).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
    expect(order).toEqual(["stop container-1", releaseFiles]);
    expect(await row()).toMatchObject({
      enabled: true,
      startAttempts: MAX_START_ATTEMPTS,
      status: "failed",
    });
  });

  it("cleans up the dead host's container first, then leaves the row to an aborted campaign or to whoever moved it", async () => {
    const { order, recovery, row, store } =
      await interruptedWithContainer("starting");
    const campaign = new AbortController();
    await expect(
      recovery.recover({
        launch: () => {
          campaign.abort(new Error("Host is shutting down"));
          return noLaunch();
        },
        signal: campaign.signal,
      })
    ).rejects.toThrow("Host is shutting down");
    expect(order).toEqual(["stop container-1", releaseFiles]);
    expect(await row()).toMatchObject({
      enabled: true,
      startAttempts: 1,
      status: "idle",
    });

    await recovery.recover({
      launch: async (installation) => {
        await store.startInstallation({
          by: "automatic",
          expectedGeneration: installation.generation,
          holder: "host:other",
          installationId,
          leaseExpiresAt: null,
          now: 2,
        });
        return noLaunch();
      },
    });
    expect(await row()).toMatchObject({
      holder: "host:other",
      startAttempts: 1,
      status: "starting",
    });
    expect(order).toEqual(["stop container-1", releaseFiles]);
  });
});

describe("Module boot recovery attempts", () => {
  async function interrupted() {
    const fixed = await installationFixture();
    const left = await fixed.store.startInstallation({
      by: "user",
      expectedGeneration: fixed.installation.generation,
      holder: PREVIOUS,
      installationId,
      leaseExpiresAt: null,
      now: 1,
    });
    const recovery = createModuleRuntimeRecovery({
      store: fixed.store,
      supervisor: fixed.programs,
    });
    const row = async () =>
      (await fixed.store.getGatewayContext(installationId))?.installation;
    return { ...fixed, left, recovery, row };
  }

  it("lets a host validate recovery through the same activation policy before any acquisition, spending the refused launch's attempt", async () => {
    const { recovery, row, store, start, v1 } = await interrupted();
    const results = await recovery.recover({
      async launch(installation) {
        await validateModuleActivation(
          { installation, launch, settings, version: v1 },
          { providers: [weatherProvider], store }
        );
        return launch;
      },
    });
    expect(results).toMatchObject([
      { error: { name: "ModuleActivationRefusedError" }, kind: "failed" },
    ]);
    expect(start).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({
      enabled: true,
      startAttempts: 2,
      status: "idle",
    });
  });

  it("restarts through the raw supervisor only after the host supplies an approved launch, keeping the interrupted attempt", async () => {
    const { access, left, programs, recovery, row, start, store, v1 } =
      await interrupted();
    await access.approve({
      capability: WEATHER,
      installation: left,
      version: v1,
    });
    const results = await recovery.recover({
      async launch(current) {
        await validateModuleActivation(
          { installation: current, launch, settings, version: v1 },
          { providers: [weatherProvider], store }
        );
        return launch;
      },
    });
    expect(results).toEqual([{ installationId, kind: "started" }]);
    expect(start).toHaveBeenCalledOnce();
    expect(await row()).toMatchObject({
      enabled: true,
      holder: programs.ownership.holder,
      startAttempts: 1,
      status: "active",
    });
  });

  it("spends one attempt per unresolvable launch and stops retrying once the budget is spent", async () => {
    const { recovery, row, start } = await interrupted();
    const resolve = vi.fn(() => Promise.reject(new Error("no launch")));

    expect(await recovery.recover({ launch: resolve })).toEqual([
      { error: new Error("no launch"), installationId, kind: "failed" },
    ]);
    expect(await row()).toMatchObject({ startAttempts: 2, status: "idle" });

    expect(await recovery.recover({ launch: resolve })).toEqual([
      { error: new Error("no launch"), installationId, kind: "failed" },
    ]);
    expect(await row()).toMatchObject({
      enabled: true,
      startAttempts: MAX_START_ATTEMPTS,
      status: "failed",
    });

    expect(await recovery.recover({ launch: resolve })).toEqual([]);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(start).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({
      startAttempts: MAX_START_ATTEMPTS,
      status: "failed",
    });
  });

  it("spends no launch attempt when the campaign is aborted during launch", async () => {
    const { recovery, row } = await interrupted();
    await recovery.recover();
    const before = await row();
    const campaign = new AbortController();
    await expect(
      recovery.recover({
        launch: () => {
          campaign.abort(new Error("Host is shutting down"));
          return Promise.reject(new Error("aborted"));
        },
        signal: campaign.signal,
      })
    ).rejects.toThrow("Host is shutting down");
    expect(await row()).toEqual(before);
    expect(before).toMatchObject({
      enabled: true,
      startAttempts: 1,
      status: "idle",
    });
  });

  it("leaves a row that moved on during launch to whoever moved it", async () => {
    const { recovery, row, store } = await interrupted();
    let moved: Awaited<ReturnType<typeof row>>;
    const results = await recovery.recover({
      launch: async (installation) => {
        moved = await store.startInstallation({
          by: "automatic",
          expectedGeneration: installation.generation,
          holder: "host:other",
          installationId,
          leaseExpiresAt: null,
          now: 2,
        });
        throw new Error("no launch");
      },
    });
    expect(results).toMatchObject([{ installationId, kind: "failed" }]);
    expect(await row()).toEqual(moved);
    expect(moved).toMatchObject({
      holder: "host:other",
      startAttempts: 1,
      status: "starting",
    });
  });

  it("surfaces a recovery settlement failure instead of reporting a persisted failure", async () => {
    const { programs, recovery, row, store } = await interrupted();
    await recovery.recover();
    const before = await row();
    vi.spyOn(store, "settleInstallation").mockRejectedValueOnce(
      new Error("storage unavailable")
    );
    await expect(
      recovery.recover({
        launch: () => Promise.reject(new Error("no launch")),
      })
    ).rejects.toThrow("storage unavailable");
    expect(await row()).toMatchObject({
      generation: (before?.generation ?? 0) + 2,
      holder: programs.ownership.holder,
      startAttempts: (before?.startAttempts ?? 0) + 1,
      status: "stopping",
    });
  });

  it("leaves a Program this process still runs active under its own holder", async () => {
    const { programs, recovery, row } = await interrupted();
    expect(
      await recovery.recover({ launch: () => Promise.resolve(launch) })
    ).toEqual([{ installationId, kind: "started" }]);
    const running = await programs.active(installationId);
    const live = await row();
    expect(live).toMatchObject({
      holder: programs.ownership.holder,
      status: "active",
    });

    expect(await recovery.recover()).toEqual([]);
    expect(
      await recovery.recover({
        launch: () => Promise.reject(new Error("no launch")),
      })
    ).toEqual([]);
    expect(await programs.active(installationId)).toEqual(running);
    expect(await row()).toEqual(live);
  });

  it("counts a failed supervisor start as one attempt", async () => {
    const { recovery, row, start, store } = await interrupted();
    await recovery.recover();
    const read = await row();
    const stop = vi.spyOn(store, "stopInstallation");
    start.mockRejectedValueOnce(new Error("container refused"));
    expect(
      await recovery.recover({ launch: () => Promise.resolve(launch) })
    ).toMatchObject([{ installationId, kind: "failed" }]);
    expect(start).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop.mock.calls[0]?.[0]).toMatchObject({
      by: "failure",
      expectedGeneration: (read?.generation ?? 0) + 1,
    });
    expect(await row()).toMatchObject({
      startAttempts: (read?.startAttempts ?? 0) + 1,
      status: "idle",
    });
  });
});

describe("Recovery of dead holders", () => {
  it("never changes enabled: a dead holder's active row settles idle and enabled, and a launch restarts it", async () => {
    const fixed = await installationFixture();
    const held = {
      holder: PREVIOUS,
      installationId,
      leaseExpiresAt: null,
      now: 1,
    };
    const starting = await fixed.store.startInstallation({
      ...held,
      by: "user",
      expectedGeneration: fixed.installation.generation,
    });
    const left = await fixed.store.settleInstallation({
      ...held,
      expectedGeneration: starting.generation,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-left"),
      to: "active",
    });
    const recovery = createModuleRuntimeRecovery({
      store: fixed.store,
      supervisor: fixed.programs,
    });
    const row = async () =>
      (await fixed.store.getGatewayContext(installationId))?.installation;

    expect(await recovery.recover()).toEqual([]);
    expect(await row()).toMatchObject({
      enabled: true,
      generation: left.generation + 1,
      holder: null,
      startAttempts: 0,
      status: "idle",
    });
    expect(fixed.start).not.toHaveBeenCalled();

    expect(
      await recovery.recover({ launch: () => Promise.resolve(launch) })
    ).toEqual([{ installationId, kind: "started" }]);
    expect(await row()).toMatchObject({
      enabled: true,
      holder: fixed.programs.ownership.holder,
      status: "active",
    });
    await fixed.programs.shutdown("test complete");
    expect(await row()).toMatchObject({ enabled: true, status: "idle" });
  });

  it("spends one attempt per interrupted start and settles failed after MAX_START_ATTEMPTS of them", async () => {
    const fixed = await installationFixture();
    const recovery = createModuleRuntimeRecovery({
      store: fixed.store,
      supervisor: fixed.programs,
    });
    const row = async () =>
      (await fixed.store.getGatewayContext(installationId))?.installation;
    for (let boot = 1; boot <= MAX_START_ATTEMPTS; boot += 1) {
      const current = await row();
      await fixed.store.startInstallation({
        by: boot === 1 ? "user" : "automatic",
        expectedGeneration: current?.generation ?? 0,
        holder: `host:boot-${boot}`,
        installationId,
        leaseExpiresAt: null,
        now: boot,
      });
      await recovery.recover();
      expect(await row()).toMatchObject({
        enabled: true,
        holder: null,
        startAttempts: boot,
        status: boot === MAX_START_ATTEMPTS ? "failed" : "idle",
      });
    }
    const resolve = vi.fn(() => Promise.resolve(launch));
    expect(await recovery.recover({ launch: resolve })).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("leaves detached rows for an attach", async () => {
    const fixed = await installationFixture();
    const held = {
      holder: PREVIOUS,
      installationId,
      leaseExpiresAt: null,
      now: 1,
    };
    const starting = await fixed.store.startInstallation({
      ...held,
      by: "user",
      expectedGeneration: fixed.installation.generation,
    });
    await fixed.store.settleInstallation({
      ...held,
      expectedGeneration: starting.generation,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-retained"),
      to: "active",
    });
    const detached = await fixed.store.settleInstallation({
      ...held,
      expectedGeneration: starting.generation,
      to: "detached",
    });
    const recovery = createModuleRuntimeRecovery({
      store: fixed.store,
      supervisor: fixed.programs,
    });
    const resolve = vi.fn(() => Promise.resolve(launch));

    expect(await recovery.recover({ launch: resolve })).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
    expect(fixed.start).not.toHaveBeenCalled();
    expect(
      (await fixed.store.getGatewayContext(installationId))?.installation
    ).toEqual(detached);
  });

  it("loses a take-over cleanly to a renewal that lands between recovery's read and its claim", async () => {
    const fixed = await installationFixture();
    const starting = await fixed.store.startInstallation({
      by: "user",
      expectedGeneration: fixed.installation.generation,
      holder: PREVIOUS,
      installationId,
      leaseExpiresAt: 5,
      now: 1,
    });
    let renewed: Awaited<ReturnType<Modules["renewInstallationLease"]>> | null =
      null;
    const takeOver = vi.fn(
      async (input: Parameters<typeof fixed.programs.takeOver>[0]) => {
        renewed = await fixed.store.renewInstallationLease({
          expectedGeneration: starting.generation,
          holder: PREVIOUS,
          installationId,
          leaseExpiresAt: 10,
          now: 2,
        });
        return fixed.programs.takeOver(input);
      }
    );
    const recovery = createModuleRuntimeRecovery({
      store: fixed.store,
      supervisor: {
        active: (id) => fixed.programs.active(id),
        failStart: (input) => fixed.programs.failStart(input),
        ownership: fixed.programs.ownership,
        start: (input) => fixed.programs.start(input),
        takeOver,
      },
    });

    expect(await recovery.recover()).toEqual([]);
    expect(takeOver).toHaveBeenCalledOnce();
    expect(
      (await fixed.store.getGatewayContext(installationId))?.installation
    ).toEqual(renewed);
    expect(renewed).toMatchObject({
      generation: starting.generation,
      holder: PREVIOUS,
      leaseExpiresAt: 10,
      startAttempts: 0,
      status: "starting",
    });
  });
});
