import { createContainers } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createCloudFakeDriver } from "@foundry/sandbox/testing";
import { describe, expect, it, vi } from "vitest";
import { MAX_START_ATTEMPTS } from "../domain";
import { createModulePlatform } from "../platform/platform";
import { createModuleRuntimeRecovery } from "../platform/runtime-recovery";
import {
  createCloudModuleFixture,
  createIdleTransport,
  createServiceSpies,
  createStubFiles,
  wrapContainerServices,
} from "./helpers/cloud-runtime";
import {
  installationFixture,
  installationId,
  launch,
} from "./helpers/installation-fixture";

async function row(
  store: Awaited<ReturnType<typeof installationFixture>>["store"]
) {
  return (await store.getGatewayContext(installationId))?.installation;
}

describe("Installation lifecycle under the supervisor", () => {
  it("still finishes a failed start's cleanup and settles it idle when its failure claim first hits a store error", async () => {
    const { programs, start, store, installation } =
      await installationFixture();
    start.mockRejectedValueOnce(new Error("boot failed"));
    vi.spyOn(store, "stopInstallation").mockRejectedValueOnce(
      new Error("store unavailable")
    );

    await expect(
      programs.start({
        expectedGeneration: installation.generation,
        installationId,
        launch,
      })
    ).rejects.toMatchObject({ code: "startup-failed" });

    const settled = await row(store);
    expect(settled).toMatchObject({
      enabled: true,
      holder: null,
      startAttempts: 1,
      status: "idle",
    });
    await expect(
      programs.start({
        expectedGeneration: settled?.generation ?? -1,
        installationId,
        launch,
      })
    ).resolves.toMatchObject({ installationId });
  });

  it("retries a failed start automatically until the budget is spent, then leaves it failed for the user", async () => {
    const { programs, start, store, installation } =
      await installationFixture();
    start.mockRejectedValue(new Error("boot failed"));
    const recovery = createModuleRuntimeRecovery({
      store,
      supervisor: programs,
    });

    await expect(
      programs.start({
        expectedGeneration: installation.generation,
        installationId,
        launch,
      })
    ).rejects.toMatchObject({ code: "startup-failed" });
    expect(await row(store)).toMatchObject({
      startAttempts: 1,
      status: "idle",
    });

    for (let attempt = 2; attempt <= MAX_START_ATTEMPTS; attempt += 1) {
      expect(
        await recovery.recover({ launch: () => Promise.resolve(launch) })
      ).toMatchObject([{ installationId, kind: "failed" }]);
    }
    expect(await row(store)).toMatchObject({
      enabled: true,
      holder: null,
      startAttempts: MAX_START_ATTEMPTS,
      status: "failed",
    });
    expect(
      await recovery.recover({ launch: () => Promise.resolve(launch) })
    ).toEqual([]);
    expect(start).toHaveBeenCalledTimes(MAX_START_ATTEMPTS);
  });

  it("keeps an Installation enabled through release and turns it off only on a user stop", async () => {
    const { programs, store, installation } = await installationFixture();
    const runtime = await programs.start({
      expectedGeneration: installation.generation,
      installationId,
      launch,
    });

    await programs.release({
      expectedGeneration: runtime.generation,
      installationId,
      reason: "Host draining",
    });
    const released = await row(store);
    expect(released).toMatchObject({
      enabled: true,
      holder: null,
      runtimeInstanceId: null,
      status: "idle",
    });

    await programs.stop({ installationId, reason: "User stopped it" });
    expect(await row(store)).toMatchObject({ enabled: false, status: "idle" });
  });

  it("does not count a start that shutdown interrupts against the budget", async () => {
    const { programs, start, store, installation } =
      await installationFixture();
    const booted = Promise.withResolvers<never>();
    start.mockImplementationOnce(() => booted.promise);
    const starting = programs.start({
      expectedGeneration: installation.generation,
      installationId,
      launch,
    });
    await vi.waitFor(() => expect(start).toHaveBeenCalled());

    const shutdown = programs.shutdown("Host closing");
    booted.reject(new Error("aborted by shutdown"));
    await expect(starting).rejects.toBeDefined();
    await shutdown;

    expect(await row(store)).toMatchObject({
      enabled: true,
      holder: null,
      startAttempts: 0,
      status: "idle",
    });
  });

  it("retries a teardown's final settle on shutdown when the store refused it the first time", async () => {
    const { programs, start, store, installation } =
      await installationFixture();
    const runtime = await programs.start({
      expectedGeneration: installation.generation,
      installationId,
      launch,
    });
    vi.spyOn(store, "settleInstallation").mockRejectedValueOnce(
      new Error("store unavailable")
    );

    await expect(
      programs.release({
        expectedGeneration: runtime.generation,
        installationId,
        reason: "Host draining",
      })
    ).rejects.toThrow("store unavailable");
    expect(await row(store)).toMatchObject({ status: "stopping" });
    await expect(
      programs.start({
        expectedGeneration: (await row(store))?.generation ?? -1,
        installationId,
        launch,
      })
    ).rejects.toMatchObject({ code: "cleanup-pending" });

    await programs.shutdown("Host closing");
    expect(await row(store)).toMatchObject({
      enabled: true,
      holder: null,
      status: "idle",
    });
    expect(start).toHaveBeenCalledOnce();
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
