import { StorageApplicationError } from "@foundry/core/storage";
import {
  ensureInstallation,
  installationIdSchema,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import { createModuleInstallations } from "@foundry/modules/platform";
import { afterEach, describe, expect, it } from "vitest";
import {
  forecastInstallationId,
  gatedProvider,
  interruptInstallation,
  launch,
  type PlatformHost,
  platformHost,
  settings,
  weatherProvider,
} from "../helpers/platform-host";
import { WEATHER, weatherRequest } from "../helpers/published-module";

describe("platform", () => {
  const hosts: PlatformHost[] = [];

  async function host(...args: Parameters<typeof platformHost>) {
    const created = await platformHost(...args);
    hosts.push(created);
    return created;
  }

  afterEach(async () => {
    await Promise.all(hosts.splice(0).map((created) => created.dispose()));
  });

  const tag = (value: string) => `export const tag = "${value}";`;

  async function approved() {
    const h = await host();
    await h.access.approve({
      capability: WEATHER,
      installation: h.installation,
      version: h.v1,
    });
    return h;
  }

  function gatePrepare(h: PlatformHost) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.files.once("prepare", async (input) => {
      entered.resolve();
      await release.promise;
      return h.files.value.prepare(input);
    });
    return { entered: entered.promise, release: () => release.resolve() };
  }

  const grantsOf = async (h: PlatformHost) =>
    (await h.context())?.grants.map((grant) => grant.capability);

  it("ensures one Installation per id, created disabled at its Version", async () => {
    const h = await host();
    expect(h.installation).toMatchObject({
      contentId: h.v1.contentId,
      enabled: false,
      generation: 0,
      status: "idle",
    });
    expect(
      await ensureInstallation({
        installationId: forecastInstallationId,
        now: 1,
        store: h.registry,
        version: h.v1,
      })
    ).toEqual(h.installation);
  });

  it("refuses to select a Version for a running Installation before revoking or swapping anything", async () => {
    const h = await approved();
    await h.installations.start({
      installation: h.installation,
      launch,
      settings,
      version: h.v1,
    });
    const active = await h.row();
    const v2 = await h.publish("2.0.0", [weatherRequest(["Rome"])]);

    await expect(
      h.installations.selectVersion({
        installation: active ?? h.installation,
        version: v2,
      })
    ).rejects.toMatchObject({ code: "already-active" });

    expect(await h.row()).toMatchObject({
      contentId: h.v1.contentId,
      status: "active",
    });
    expect(await grantsOf(h)).toEqual([WEATHER]);
    expect(await h.checkedOutTag()).toBe(tag("1.0.0"));
  });

  it("takes the Installation's turn before the checkout's, as a start does", async () => {
    const h = await approved();
    const v2 = await h.publish("2.0.0", [weatherRequest(["Oslo"])]);
    const gate = gatePrepare(h);
    const started = h.installations.start({
      installation: h.installation,
      launch,
      settings,
      version: h.v1,
    });
    await gate.entered;
    const selected = h.installations.selectVersion({
      installation: h.installation,
      version: v2,
    });
    gate.release();

    await expect(started).resolves.toBeDefined();
    await expect(selected).rejects.toMatchObject({ code: "stale-generation" });
    expect((await h.row())?.status).toBe("active");
    expect(await h.checkedOutTag()).toBe(tag("1.0.0"));
  });

  it("takes the Installation's turn first even against a start that bypasses these calls", async () => {
    const h = await approved();
    const v2 = await h.publish("2.0.0", [weatherRequest(["Oslo"])]);
    const gate = gatePrepare(h);
    const started = h.platform.programs.start({
      expectedGeneration: h.installation.generation,
      installationId: forecastInstallationId,
      launch,
    });
    await gate.entered;
    const selected = h.installations.selectVersion({
      installation: h.installation,
      version: v2,
    });
    gate.release();

    await expect(started).resolves.toBeDefined();
    await expect(selected).rejects.toMatchObject({ code: "stale-generation" });
    expect((await h.row())?.status).toBe("active");
  });

  it("stops the Program a start called just before it brought up", async () => {
    const h = await approved();
    const started = h.installations.start({
      installation: h.installation,
      launch,
      settings,
      version: h.v1,
    });
    const stopped = h.installations.stop({
      installationId: forecastInstallationId,
      reason: "Closed",
    });

    await started;
    await expect(stopped).resolves.toBeUndefined();
    expect(await h.row()).toMatchObject({ enabled: false, status: "idle" });
    expect(await h.platform.programs.active(forecastInstallationId)).toBeNull();
    expect(h.liveHandles()).toEqual([]);
  });

  it("resolves a stop for an Installation that does not exist", async () => {
    const h = await host();
    await expect(
      h.installations.stop({
        installationId: installationIdSchema.parse("missing"),
        reason: "Closed",
      })
    ).resolves.toBeUndefined();
  });

  it.each([
    ["caller cancellation", false],
    ["host shutdown", true],
  ])("releases a policy wait on %s", async (_, shutdown) => {
    const h = await host();
    const gate = gatedProvider();
    const caller = new AbortController();
    const running = h.platform.programs.activate({
      installation: h.installation,
      launch,
      providers: [gate.provider],
      settings,
      signal: caller.signal,
      version: h.v1,
    });
    const rejected = expect(running).rejects.toBeDefined();
    await gate.entered;
    if (shutdown) {
      await h.platform.programs.shutdown("host shutdown");
    } else {
      caller.abort(new Error("caller cancelled"));
    }
    await rejected;
    await h.platform.programs.stop({
      installationId: forecastInstallationId,
      reason: "after cancelled policy",
    });
    gate.policy.resolve({ constraintsDigest: "late result" });
    expect(await h.row()).toMatchObject({
      enabled: false,
      generation: 0,
      status: "idle",
    });
    expect(h.driver.handles).toEqual([]);
  });

  it.each([
    ["caller cancellation", false],
    ["host shutdown", true],
  ])(
    "restores a staged checkout and releases the selection on %s",
    async (_, shutdown) => {
      const gate = gatedProvider();
      const h = await host({ providers: [gate.provider] });
      await h.checkouts.ensure({ version: h.v1 });
      const v2 = await h.publish("2.0.0", [weatherRequest(["Oslo"])]);
      const caller = new AbortController();
      const selected = h.installations.selectVersion({
        installation: h.installation,
        signal: caller.signal,
        version: v2,
      });
      const rejected = expect(selected).rejects.toBeDefined();
      await gate.entered;
      if (shutdown) {
        await h.platform.programs.shutdown("host shutdown");
      } else {
        caller.abort(new Error("caller cancelled"));
      }
      await rejected;
      gate.policy.resolve({ constraintsDigest: "late result" });
      expect(await h.checkedOutTag()).toBe(tag("1.0.0"));
      expect(await h.row()).toMatchObject({
        contentId: h.v1.contentId,
        enabled: false,
        generation: 0,
        status: "idle",
      });
    }
  );

  it("keeps the raw host start policy-free while activate refuses an unapproved request", async () => {
    const h = await host();
    await expect(
      h.platform.programs.activate({
        installation: h.installation,
        launch,
        providers: [weatherProvider],
        settings,
        version: h.v1,
      })
    ).rejects.toMatchObject({ name: "ModuleActivationRefusedError" });
    expect((await h.row())?.generation).toBe(0);
    expect(h.driver.handles).toEqual([]);

    await expect(
      h.platform.programs.start({
        expectedGeneration: h.installation.generation,
        installationId: forecastInstallationId,
        launch,
      })
    ).resolves.toBeDefined();
    expect((await h.row())?.status).toBe("active");
    expect((await h.context())?.grants).toEqual([]);
  });

  it("keeps existing Grants and restores the checkout when recording the selection fails", async () => {
    const h = await approved();
    await h.checkouts.ensure({ version: h.v1 });
    const v2 = await h.publish("2.0.0", [weatherRequest(["Rome"])]);
    h.store.once("selectInstallationVersion", () =>
      Promise.reject(new Error("store unavailable"))
    );

    await expect(
      h.installations.selectVersion({
        installation: h.installation,
        version: v2,
      })
    ).rejects.toThrow("store unavailable");

    expect((await h.row())?.contentId).toBe(h.v1.contentId);
    expect(await grantsOf(h)).toEqual([WEATHER]);
    expect(await h.checkedOutTag()).toBe(tag("1.0.0"));
  });

  it("keeps existing Grants when version selection aborts or fails before committing", async () => {
    const h = await approved();
    await h.checkouts.ensure({ version: h.v1 });
    const v2 = await h.publish("2.0.0", [weatherRequest(["Rome"])]);

    const caller = new AbortController();
    h.files.once("backup", () => {
      caller.abort(new Error("caller cancelled"));
      return Promise.resolve();
    });
    await expect(
      h.installations.selectVersion({
        installation: h.installation,
        signal: caller.signal,
        version: v2,
      }),
      "aborted before commit"
    ).rejects.toThrow("caller cancelled");
    expect((await h.row())?.contentId, "aborted keeps version").toBe(
      h.v1.contentId
    );
    expect(await grantsOf(h), "aborted keeps Grants").toEqual([WEATHER]);
    expect(await h.checkedOutTag(), "aborted restores checkout").toBe(
      tag("1.0.0")
    );

    h.files.once("backup", () => Promise.reject(new Error("backup failed")));
    await expect(
      h.installations.selectVersion({
        installation: h.installation,
        version: v2,
      }),
      "backup failed"
    ).rejects.toThrow("backup failed");
    expect((await h.row())?.contentId, "backup failure keeps version").toBe(
      h.v1.contentId
    );
    expect(await grantsOf(h), "backup failure keeps Grants").toEqual([WEATHER]);
    expect(await h.checkedOutTag(), "backup failure restores checkout").toBe(
      tag("1.0.0")
    );
  });

  it("keeps the swapped checkout when a post-commit carry-over effect throws after selection commits", async () => {
    const h = await approved();
    await h.checkouts.ensure({ version: h.v1 });
    const v2 = await h.publish("2.0.0", [weatherRequest(["Rome"])]);
    const failingAfterCommit = createModuleInstallations({
      checkouts: h.checkouts,
      invocations: {
        revoke: () => {
          throw new Error("post-commit cancel failed");
        },
      },
      programs: h.platform.programs,
      providers: [weatherProvider],
      store: h.store.value,
    });

    const error = await failingAfterCommit
      .selectVersion({
        installation: h.installation,
        version: v2,
      })
      .catch((caught: unknown) => caught);
    expect(error, "post-commit error surfaces").toBeInstanceOf(
      StorageApplicationError
    );
    expect((error as Error).cause).toEqual(
      expect.objectContaining({ message: "post-commit cancel failed" })
    );

    expect((await h.row())?.contentId, "selection committed").toBe(
      v2.contentId
    );
    expect(await grantsOf(h), "dropped Grant committed").toEqual([]);
    expect(await h.checkedOutTag(), "checkout stays on committed version").toBe(
      tag("2.0.0")
    );
  });

  it("still settles a failed start idle when its failure claim first hits a store error", async () => {
    const h = await host();
    h.containers.once("start", () =>
      Promise.reject(new Error("container refused"))
    );
    h.store.once("stopInstallation", () =>
      Promise.reject(new Error("store unavailable"))
    );
    const begin = () =>
      h.platform.programs.start({
        expectedGeneration: h.installation.generation,
        installationId: forecastInstallationId,
        launch,
      });

    await expect(begin()).rejects.toMatchObject({ code: "startup-failed" });

    expect(await h.row()).toMatchObject({
      enabled: true,
      holder: null,
      startAttempts: 1,
      status: "idle",
    });
    await expect(
      h.platform.programs.start({
        expectedGeneration: (await h.row())?.generation ?? -1,
        installationId: forecastInstallationId,
        launch,
      }),
      "a retry"
    ).resolves.toMatchObject({ installationId: forecastInstallationId });
  });

  it("spends no start attempt on a start that shutdown interrupts", async () => {
    const h = await host();
    const entered = Promise.withResolvers<void>();
    h.containers.once("start", (_spec, signal) => {
      entered.resolve();
      return new Promise((_, reject) => {
        signal?.addEventListener("abort", () =>
          reject(new Error("aborted by shutdown"))
        );
      });
    });
    const starting = h.platform.programs.start({
      expectedGeneration: h.installation.generation,
      installationId: forecastInstallationId,
      launch,
    });
    await entered.promise;

    await h.platform.programs.shutdown("Host closing");
    await expect(starting).rejects.toBeDefined();

    expect(await h.row()).toMatchObject({
      enabled: true,
      holder: null,
      startAttempts: 0,
      status: "idle",
    });
  });

  it("retries a teardown's final settle on shutdown when the store refused it the first time", async () => {
    const h = await host();
    const runtime = await h.platform.programs.start({
      expectedGeneration: h.installation.generation,
      installationId: forecastInstallationId,
      launch,
    });
    h.store.once("settleInstallation", () =>
      Promise.reject(new Error("store unavailable"))
    );

    await expect(
      h.platform.programs.release({
        expectedGeneration: runtime.generation,
        installationId: forecastInstallationId,
        reason: "Host draining",
      })
    ).rejects.toThrow("store unavailable");
    expect(await h.row(), "left stopping").toMatchObject({
      status: "stopping",
    });
    await expect(
      h.platform.programs.start({
        expectedGeneration: (await h.row())?.generation ?? -1,
        installationId: forecastInstallationId,
        launch,
      }),
      "a start before the settle"
    ).rejects.toMatchObject({ code: "cleanup-pending" });

    await h.platform.programs.shutdown("Host closing");
    expect(await h.row(), "after shutdown").toMatchObject({
      enabled: true,
      holder: null,
      status: "idle",
    });
  });

  it("never cleans up a Program this process still runs as one a previous process left", async () => {
    const h = await host();
    await interruptInstallation(h, "starting", false);
    const { recovery, programs } = h.platform;
    expect(
      await recovery.recover({ launch: () => Promise.resolve(launch) })
    ).toEqual([{ installationId: forecastInstallationId, kind: "started" }]);
    const running = await programs.active(forecastInstallationId);
    const owned = await h.row();

    expect(
      await recovery.recover({
        launch: () => Promise.reject(new Error("no launch")),
      })
    ).toEqual([]);

    expect(await programs.active(forecastInstallationId)).toEqual(running);
    expect(await h.row()).toEqual(owned);
    expect(h.liveHandles()).toHaveLength(1);
  });

  it("counts the take-over and a failed supervisor start once each", async () => {
    const h = await host();
    await interruptInstallation(h, "starting", false);
    h.containers.once("start", () =>
      Promise.reject(new Error("container refused"))
    );

    expect(
      await h.platform.recovery.recover({
        launch: () => Promise.resolve(launch),
      })
    ).toMatchObject([
      { installationId: forecastInstallationId, kind: "failed" },
    ]);

    expect(await h.row()).toMatchObject({
      enabled: true,
      startAttempts: 2,
      status: "idle",
    });
    expect(h.driver.handles).toEqual([]);
  });

  it("takes over every abandoned occurrence even when one container stop fails", async () => {
    const h = await host();
    await interruptInstallation(h, "stopping", true);
    const laterId = installationIdSchema.parse("later-installation");
    const later = await ensureInstallation({
      installationId: laterId,
      now: 0,
      store: h.registry,
      version: h.v1,
    });
    const held = { holder: "crashed-host", installationId: laterId, now: 1 };
    const left = await h.registry.settleInstallation({
      ...held,
      expectedGeneration: (
        await h.registry.startInstallation({
          ...held,
          by: "user",
          expectedGeneration: later.generation,
          leaseExpiresAt: null,
        })
      ).generation,
      leaseExpiresAt: null,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("left-running"),
      to: "active",
    });
    h.containers.once("stop", () =>
      Promise.reject(new Error("container still running"))
    );

    await expect(h.platform.recovery.recover()).rejects.toThrow("Could not");

    expect(h.events, "only the later occurrence's files released").toEqual([
      "release files",
    ]);
    expect(await h.row()).toMatchObject({ status: "stopping" });
    expect(await h.row(laterId)).toMatchObject({
      enabled: true,
      generation: left.generation + 1,
      startAttempts: 0,
      status: "idle",
    });
  });

  it("keeps the files and the attempt when the container stop fails, then shutdown retries the stop", async () => {
    const h = await host();
    const containerId = await interruptInstallation(h, "starting", true);
    h.containers.once("stop", (id) => {
      h.events.push(`stop ${id}`);
      return Promise.reject(new Error("container still running"));
    });

    await expect(
      h.platform.recovery.recover({
        launch: () => Promise.reject(new Error("no launch")),
      })
    ).rejects.toThrow("Could not");

    expect(h.events).toEqual([`stop ${containerId}`]);
    expect(await h.row()).toMatchObject({
      startAttempts: 1,
      status: "stopping",
    });

    await h.platform.programs.shutdown("Host closing");

    expect(h.events).toEqual([
      `stop ${containerId}`,
      `stop ${containerId}`,
      "release files",
    ]);
    expect(await h.row()).toMatchObject({ startAttempts: 1, status: "idle" });
  });
});
