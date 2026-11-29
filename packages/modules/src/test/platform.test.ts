import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { MAX_START_ATTEMPTS } from "@foundry/modules";
import { createNodeModulePlatform } from "@foundry/modules/node";
import {
  ModuleRuntimeCleanupError,
  validateModuleActivation,
} from "@foundry/modules/platform";
import { SandboxError } from "@foundry/sandbox";
import { afterEach, describe, expect, it } from "vitest";
import {
  API_DESTINATIONS,
  forecastInstallationId,
  interruptInstallation,
  launch,
  NETWORKED,
  type PlatformHost,
  platformHost,
  settings,
  WEATHER,
  weatherProvider,
} from "./helpers/platform-host";
import { weatherRequest } from "./helpers/published-module";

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

const noLaunch = () => Promise.reject(new Error("no launch"));

describe("platform container runtime", () => {
  it("mounts the verified checkout and isolated files, probes readiness, and reuses its registry row for the next Version", async () => {
    const h = await host();
    const runtime = h.runtime();
    const handle = await runtime.start({
      ...h.runtimeInput(h.v1, 0),
      launch: { ...launch, resources: { cpus: 2, memoryBytes: 1024 ** 3 } },
    });
    expect((await h.row())?.containerId, "linked").toBe(
      handle.runtimeInstanceId
    );
    expect(h.driver.handles[0]?.spec, "container spec").toMatchObject({
      cpus: 2,
      memoryMib: 1024,
      mounts: [
        {
          access: "read-only",
          source: {
            kind: "host-directory",
            path: join(h.checkoutsRoot, h.moduleId),
          },
          target: "/foundry/program",
        },
        {
          access: "read-write",
          source: { kind: "host-directory", path: h.filesRoot },
          target: "/foundry/files",
        },
      ],
      network: "none",
      workdir: "/foundry/program",
    });
    expect(await h.checkedOutTag(), "checkout").toBe(tag("1.0.0"));
    expect(h.services[0]?.spec, "service").toMatchObject({
      argv: ["bun", "outputs/packages/server/dist/index.js"],
      environment: expect.objectContaining({
        FOUNDRY_FILES_PATH: "/foundry/files",
      }) as unknown,
      readiness: {
        intervalMs: 50,
        kind: "http",
        path: "/_foundry/health",
        port: 3000,
        timeoutMs: 30_000,
      },
    });
    expect(h.health, "health probe").toEqual([
      new URL("/_foundry/health", handle.programOrigin).toString(),
    ]);
    expect(h.connected, "gateway").toEqual([
      new URL(
        "/_foundry/module-gateway",
        handle.programOrigin?.replace("http:", "ws:")
      ).toString(),
    ]);

    await handle.stop("stopped");
    expect(h.services[0]?.stopped, "service stopped").toBe("module-program");
    expect(h.driver.handles[0]?.removed, "container removed").toBe(true);

    const v2 = await h.publish("2.0.0", [weatherRequest(["Oslo"])]);
    const selected = await h.registry.selectInstallationVersion({
      expectedGeneration: 0,
      installationId: forecastInstallationId,
      now: 1,
      version: v2,
    });
    const again = await runtime.start(h.runtimeInput(v2, selected.generation));
    expect(again.runtimeInstanceId, "row reused").toBe(
      handle.runtimeInstanceId
    );
    expect(await h.sandbox.list(), "one registry row").toHaveLength(1);
    expect(h.driver.handles[1]?.spec.mounts[0]?.source, "next mount").toEqual({
      kind: "host-directory",
      path: join(h.checkoutsRoot, h.moduleId),
    });
    expect(await h.checkedOutTag(), "next checkout").toBe(tag("2.0.0"));
    await again.stop("complete");
  });

  it("starts a fresh container when the linked registry row no longer exists", async () => {
    const h = await host();
    const runtime = h.runtime();
    const first = await runtime.start(h.runtimeInput(h.v1, 0));
    await first.stop("stopped");
    await h.sandbox.delete(first.runtimeInstanceId);

    const second = await runtime.start(h.runtimeInput(h.v1, 0));

    expect(second.runtimeInstanceId).not.toBe(first.runtimeInstanceId);
    expect((await h.sandbox.list()).map((row) => row.id)).toEqual([
      second.runtimeInstanceId,
    ]);
    expect((await h.row())?.containerId).toBe(second.runtimeInstanceId);
    await second.stop("complete");
  });

  it("propagates a restart failure on an existing row instead of starting another container", async () => {
    const h = await host();
    const runtime = h.runtime();
    const first = await runtime.start(h.runtimeInput(h.v1, 0));
    await first.stop("stopped");
    const failure = new SandboxError(
      "invalid_contract",
      `container ${first.runtimeInstanceId} does not exist`
    );
    h.containers.once("restart", () => Promise.reject(failure));

    await expect(runtime.start(h.runtimeInput(h.v1, 0))).rejects.toBe(failure);

    expect(h.driver.handles).toHaveLength(1);
    expect((await h.sandbox.list()).map((row) => row.id)).toEqual([
      first.runtimeInstanceId,
    ]);
    expect((await h.row())?.containerId).toBe(first.runtimeInstanceId);
  });

  it("leaves retryable cleanup when the generation moves during container acquisition", async () => {
    const h = await host();
    h.containers.once("start", async (spec, signal) => {
      const container = await h.containers.value.start(spec, signal);
      await h.registry.startInstallation({
        by: "user",
        expectedGeneration: 0,
        holder: "another-host",
        installationId: forecastInstallationId,
        leaseExpiresAt: null,
        now: 1,
      });
      return container;
    });
    h.containers.once("delete", () =>
      Promise.reject(new Error("row cleanup failed"))
    );

    const failure: unknown = await h
      .runtime()
      .start(h.runtimeInput(h.v1, 0))
      .catch((error: unknown) => error);

    expect(failure, "error").toBeInstanceOf(ModuleRuntimeCleanupError);
    expect(h.driver.handles[0]?.removed, "container closed").toBe(true);
    expect(h.services, "no Program").toEqual([]);
    expect(await h.sandbox.list(), "row kept for retry").toHaveLength(1);
    await (failure as ModuleRuntimeCleanupError).cleanup();
    expect(await h.sandbox.list(), "after retry").toEqual([]);
    expect((await h.row())?.containerId, "never linked").toBeNull();
  });

  it("stops the Program and its container when the Gateway connection fails after readiness", async () => {
    const h = await host();
    h.transport.once("connect", () =>
      Promise.reject(new Error("gateway refused"))
    );

    await expect(h.runtime().start(h.runtimeInput(h.v1, 0))).rejects.toThrow(
      "gateway refused"
    );

    expect(h.services.map((service) => service.stopped)).toEqual([
      "module-program",
    ]);
    expect(h.driver.handles[0]?.removed).toBe(true);
    expect((await h.sandbox.list())[0]?.status).toBe("stopped");
  });
});

describe("platform released app network", () => {
  it("keeps the network disabled unless the declared destinations are approved exactly", async () => {
    const cases = [
      ["undeclared", {}, API_DESTINATIONS],
      ["declared but not approved", NETWORKED, undefined],
      [
        "approved for a different destination list",
        NETWORKED,
        [{ host: "api.example.org", ports: [443] }],
      ],
    ] as const;
    for (const [name, extra, grant] of cases) {
      const h = await host({ capabilities: [], extra });
      if (grant !== undefined) {
        await h.grantNetwork(grant);
      }
      const handle = await h.runtime().start(h.runtimeInput(h.v1, 0));
      expect(h.driver.handles[0]?.spec.network, name).toBe("none");
      await handle.stop("stopped");
    }
  });

  it("allows exactly the approved destinations, and nothing after a revoke and restart", async () => {
    const h = await host({ capabilities: [], extra: NETWORKED });
    await h.grantNetwork(API_DESTINATIONS);
    const runtime = h.runtime();
    const handle = await runtime.start(h.runtimeInput(h.v1, 0));
    expect(h.driver.handles[0]?.spec.network, "approved").toEqual({
      destinations: [{ host: "api.example.com", ports: [443] }],
      mode: "allowlist",
    });
    await handle.stop("stopped");

    await h.revokeAll("network revoked");
    const again = await runtime.start(h.runtimeInput(h.v1, 0));

    expect(again.runtimeInstanceId, "same row").toBe(handle.runtimeInstanceId);
    expect(h.driver.handles[1]?.spec.network, "after revoke").toBe("none");
    await again.stop("stopped");
  });

  it("cuts live container egress when the network Grant is revoked while running", async () => {
    const h = await host({ capabilities: [], extra: NETWORKED });
    await h.grantNetwork(API_DESTINATIONS);
    const handle = await h.runtime().start(h.runtimeInput(h.v1, 0));
    const cut = Promise.withResolvers<string>();
    h.containers.once("stop", async (id) => {
      try {
        await h.sandbox.stop(id);
      } finally {
        cut.resolve(id);
      }
    });

    await h.revokeAll("network revoked while running");

    expect(await cut.promise).toBe(handle.runtimeInstanceId);
    expect((await h.sandbox.get(handle.runtimeInstanceId))?.status).toBe(
      "stopped"
    );
    await handle.stop("stopped");
  });
});

describe("platform activation refusals", () => {
  it("refuses before acquiring anything", async () => {
    const h = await host();
    const v2 = await h.publish("2.0.0", [weatherRequest(["Oslo"])], {
      persistence: { files: "none" },
      resources: { memoryBytes: 512 * 1024 * 1024 },
    });
    const current = await h.installations.selectVersion({
      installation: h.installation,
      version: v2,
    });
    const fits = {
      files: "none",
      resources: { cpus: 1, memoryBytes: 512 * 1024 * 1024 },
    } as const;
    const start = (input: {
      readonly installation?: typeof current;
      readonly launch?: typeof launch;
      readonly version?: typeof v2;
    }) =>
      h.installations.start({
        installation: input.installation ?? current,
        launch: input.launch ?? fits,
        settings,
        version: input.version ?? v2,
      });
    type Refusal = readonly [string, () => Promise<unknown>, object];
    const refuse = async (refusals: readonly Refusal[]) => {
      for (const [name, act, expected] of refusals) {
        const error: unknown = await act().then(
          () => null,
          (failure: unknown) => failure
        );
        expect(error, name).toMatchObject(expected);
        expect(h.services, `${name}: no Program`).toEqual([]);
        expect(h.liveHandles(), `${name}: no container`).toEqual([]);
        expect(await h.row(), `${name}: row`).toMatchObject({
          contentId: v2.contentId,
          generation: current.generation,
          status: "idle",
        });
      }
    };

    await refuse([
      [
        "an unapproved required Capability",
        () => start({}),
        {
          facts: expect.arrayContaining([
            expect.objectContaining({
              blocking: true,
              kind: "ungranted-capability",
            }),
          ]) as unknown,
          name: "ModuleActivationRefusedError",
        },
      ],
      [
        "a stale selection",
        () => h.runtime().start(h.runtimeInput(v2, current.generation + 1)),
        { code: "conflict" },
      ],
      [
        "a stale Installation",
        () => start({ installation: h.installation, version: h.v1 }),
        { code: "conflict" },
      ],
      [
        "a Version no longer selected",
        () => start({ version: h.v1 }),
        { code: "conflict" },
      ],
    ]);
    await h.access.approve({
      capability: WEATHER,
      installation: current,
      version: v2,
    });
    await refuse([
      [
        "memory below the Module's requirement",
        () => start({ launch: { files: "none", resources: launch.resources } }),
        {
          facts: expect.arrayContaining([
            {
              blocking: true,
              detail: expect.any(String) as unknown,
              kind: "unsupported-requirement",
            },
          ]) as unknown,
          name: "ModuleActivationRefusedError",
        },
      ],
      [
        "CPUs beyond the host's limit",
        () =>
          start({
            launch: { ...fits, resources: { ...fits.resources, cpus: 64 } },
          }),
        { message: expect.stringContaining("resources.cpus") as unknown },
      ],
      [
        "a persistence mismatch",
        () => start({ launch: { ...fits, files: "installation" } }),
        {
          message: expect.stringContaining(
            'the Module requires "none"'
          ) as unknown,
        },
      ],
      [
        "missing mounts",
        () => {
          h.containers.once("start", (_spec, signal) =>
            h.sandbox.start({}, signal)
          );
          return h.runtime().start(h.runtimeInput(v2, current.generation));
        },
        { code: "mount-mismatch" },
      ],
    ]);

    await start({});
    expect((await h.row())?.status, "accepted once it fits").toBe("active");
  });
});

describe("platform version selection", () => {
  it("selects inside the selected checkout, carries unchanged Grants over, and rolls back a failed record", async () => {
    const h = await host();
    await h.access.approve({
      capability: WEATHER,
      installation: h.installation,
      version: h.v1,
    });
    await h.checkouts.ensure({ version: h.v1 });
    const v2 = await h.publish("2.0.0", [weatherRequest(["Oslo"])]);

    const selected = await h.installations.selectVersion({
      installation: h.installation,
      version: v2,
    });
    expect(selected, "selected").toMatchObject({
      contentId: v2.contentId,
      generation: h.installation.generation + 1,
    });
    expect(await h.checkedOutTag(), "checkout swapped").toBe(tag("2.0.0"));
    const grants = async () =>
      (await h.context())?.grants.map((grant) => grant.capability);
    expect(await grants(), "carried over").toEqual([WEATHER]);

    await expect(
      h.installations.selectVersion({
        installation: h.installation,
        version: h.v1,
      }),
      "stale"
    ).rejects.toThrow("generation");
    expect((await h.row())?.contentId, "stale kept selection").toBe(
      v2.contentId
    );
    expect(await h.checkedOutTag(), "stale kept checkout").toBe(tag("2.0.0"));

    const v3 = await h.publish("3.0.0", [weatherRequest(["Oslo"])]);
    h.store.once("selectInstallationVersion", () =>
      Promise.reject(new Error("store unavailable"))
    );
    await expect(
      h.installations.selectVersion({ installation: selected, version: v3 }),
      "record failed"
    ).rejects.toThrow("store unavailable");
    expect(await h.row(), "row rolled back").toMatchObject({
      contentId: v2.contentId,
      generation: selected.generation,
    });
    expect(await h.checkedOutTag(), "checkout restored").toBe(tag("2.0.0"));
    expect(await grants(), "unchanged Grant kept").toEqual([WEATHER]);
  });
});

describe("platform deletion", () => {
  it("deletes a running Installation outright, releasing its Program and removing its container, files, and row", async () => {
    const h = await host();
    await h.access.approve({
      capability: WEATHER,
      installation: h.installation,
      version: h.v1,
    });
    const { runtime } = await h.installations.start({
      installation: h.installation,
      launch,
      settings,
      version: h.v1,
    });

    await h.platform.modules.delete({
      expectedGeneration: runtime.generation,
      installationId: forecastInstallationId,
    });

    expect(await h.row(), "row").toBeUndefined();
    expect(
      await h.platform.programs.active(forecastInstallationId),
      "Program"
    ).toBeNull();
    expect(h.services[0]?.stopped, "service").toBe("module-program");
    expect(await h.sandbox.list(), "registry").toEqual([]);
    expect(h.liveHandles(), "containers").toEqual([]);
    expect(await readdir(h.filesRoot), "files").not.toContain(
      forecastInstallationId
    );
  });
});

describe("platform boot recovery", () => {
  it("stops a retained container a previous process left starting, through the Node platform, and keeps its row", async () => {
    const h = await host();
    const retained = await h.sandbox.start({});
    const [instance] = h.driver.handles;
    if (instance === undefined) {
      throw new Error("Expected a booted instance");
    }
    const remove = instance.remove.bind(instance);
    instance.remove = () => {
      instance.remove = remove;
      return Promise.reject(new Error("stuck"));
    };
    await expect(retained.close(), "close stuck").rejects.toThrow("stuck");
    const begun = await h.registry.startInstallation({
      by: "user",
      expectedGeneration: 0,
      holder: "crashed-host",
      installationId: forecastInstallationId,
      leaseExpiresAt: null,
      now: 1,
    });
    await h.registry.setInstallationContainerId({
      containerId: retained.id,
      expectedGeneration: begun.generation,
      installationId: forecastInstallationId,
      now: 1,
    });
    const platform = createNodeModulePlatform({
      artifacts: h.artifacts,
      checkoutsRoot: h.checkoutsRoot,
      containers: h.containers.value,
      files: {
        root: h.filesRoot,
        snapshotDatabase: () =>
          Promise.reject(new Error("No database to snapshot")),
      },
      providers: [],
      store: h.registry,
      transport: h.transport.value,
    });

    await platform.recovery.recover();

    expect(instance.removed, "instance removed").toBe(true);
    expect((await h.sandbox.get(retained.id))?.status, "row kept").toBe(
      "stopped"
    );
    expect(await h.row(), "settled").toMatchObject({
      enabled: true,
      holder: null,
      startAttempts: 1,
      status: "idle",
    });
    expect(h.driver.handles, "not restarted").toHaveLength(1);
  });

  it("stops a left-starting or left-stopping occurrence's container before releasing its files", async () => {
    for (const [status, startAttempts] of [
      ["starting", 1],
      ["stopping", 0],
    ] as const) {
      const h = await host();
      const containerId = await interruptInstallation(h, status, true);
      await h.platform.recovery.recover();
      expect(h.events, status).toEqual([
        `stop ${containerId}`,
        "release files",
      ]);
      expect(await h.row(), status).toMatchObject({
        enabled: true,
        holder: null,
        startAttempts,
        status: "idle",
      });
      expect(h.driver.handles, `${status}: not restarted`).toHaveLength(1);
    }
  });

  it("keeps the files and the stopping claim when the container cannot be stopped", async () => {
    const h = await host();
    await interruptInstallation(h, "starting", true);
    h.containers.once("stop", () =>
      Promise.reject(new Error("container still running"))
    );
    await expect(h.platform.recovery.recover()).rejects.toThrow("Could not");
    expect(h.events).not.toContain("release files");
    expect(await h.row()).toMatchObject({ status: "stopping" });
  });

  it("refuses recovery that fails the host's activation policy before acquiring anything", async () => {
    const h = await host();
    await interruptInstallation(h, "starting", false);
    const results = await h.platform.recovery.recover({
      async launch(installation) {
        await validateModuleActivation(
          { installation, launch, settings, version: h.v1 },
          { providers: [weatherProvider], store: h.registry }
        );
        return launch;
      },
    });
    expect(results).toMatchObject([
      { error: { name: "ModuleActivationRefusedError" }, kind: "failed" },
    ]);
    expect(h.driver.handles).toEqual([]);
    expect(await h.row()).toMatchObject({ startAttempts: 2, status: "idle" });
  });

  it("restarts through the raw supervisor once the host supplies an approved launch", async () => {
    const h = await host();
    await interruptInstallation(h, "starting", false);
    await h.platform.recovery.recover();
    const installation = await h.row();
    if (installation === undefined) {
      throw new Error("expected the interrupted Installation");
    }
    await h.access.approve({
      capability: WEATHER,
      installation,
      version: h.v1,
    });
    const results = await h.platform.recovery.recover({
      async launch(current) {
        await validateModuleActivation(
          { installation: current, launch, settings, version: h.v1 },
          { providers: [weatherProvider], store: h.registry }
        );
        return launch;
      },
    });
    expect(results).toEqual([
      { installationId: forecastInstallationId, kind: "started" },
    ]);
    expect(h.liveHandles()).toHaveLength(1);
    expect(await h.row()).toMatchObject({ startAttempts: 1, status: "active" });
    await h.platform.programs.shutdown("Host closing");
  });

  it("stops the container, then spends an attempt on each launch that cannot be resolved until the budget is gone", async () => {
    const h = await host();
    const containerId = await interruptInstallation(h, "starting", true);

    expect(
      await h.platform.recovery.recover({ launch: noLaunch }),
      "first boot"
    ).toEqual([
      {
        error: new Error("no launch"),
        installationId: forecastInstallationId,
        kind: "failed",
      },
    ]);
    expect(h.events, "takeover, then the failed launch").toEqual([
      `stop ${containerId}`,
      "release files",
      `stop ${containerId}`,
      "release files",
    ]);
    expect(await h.row(), "first boot row").toMatchObject({
      startAttempts: 2,
      status: "idle",
    });

    await h.platform.recovery.recover({ launch: noLaunch });
    const settled = await h.row();
    expect(settled, "budget spent").toMatchObject({
      startAttempts: MAX_START_ATTEMPTS,
      status: "failed",
    });
    expect(
      await h.platform.recovery.recover({ launch: noLaunch }),
      "next boot"
    ).toEqual([]);
    expect(await h.row(), "next boot row").toEqual(settled);
  });

  it("leaves the row idle for the next boot when the campaign is aborted mid-launch", async () => {
    const h = await host();
    await interruptInstallation(h, "starting", true);
    const campaign = new AbortController();
    await expect(
      h.platform.recovery.recover({
        launch: () => {
          campaign.abort(new Error("Host is shutting down"));
          return noLaunch();
        },
        signal: campaign.signal,
      })
    ).rejects.toThrow("Host is shutting down");
    expect(await h.row()).toMatchObject({
      enabled: true,
      startAttempts: 1,
      status: "idle",
    });
  });

  it("leaves a row the user stopped during launch to the user", async () => {
    const h = await host();
    await interruptInstallation(h, "starting", true);
    const results = await h.platform.recovery.recover({
      launch: async (installation) => {
        await h.platform.programs.stop({
          expectedGeneration: installation.generation,
          installationId: forecastInstallationId,
          reason: "User stopped it",
        });
        return noLaunch();
      },
    });
    expect(results).toMatchObject([
      { installationId: forecastInstallationId, kind: "failed" },
    ]);
    expect(await h.row()).toMatchObject({
      enabled: false,
      startAttempts: 1,
      status: "idle",
    });
  });

  it("leaves the row idle when recording a failed launch fails", async () => {
    const h = await host();
    await interruptInstallation(h, "starting", false);
    await h.platform.recovery.recover();
    const before = await h.row();
    h.store.once("transaction", () =>
      Promise.reject(new Error("storage unavailable"))
    );
    await expect(
      h.platform.recovery.recover({ launch: noLaunch })
    ).rejects.toThrow("storage unavailable");
    expect(await h.row()).toEqual(before);
  });

  it("stops an exhausted occurrence's container and settles it failed without resolving a launch", async () => {
    const h = await host();
    const containerId = await interruptInstallation(h, "starting", true);
    const held = {
      holder: "crashed-host",
      installationId: forecastInstallationId,
      now: 2,
    } as const;
    for (let spent = 1; spent < MAX_START_ATTEMPTS; spent += 1) {
      const current = await h.row();
      const stopping = await h.registry.stopInstallation({
        ...held,
        by: "failure",
        expectedGeneration: current?.generation ?? 0,
        leaseExpiresAt: null,
      });
      await h.registry.settleInstallation({
        ...held,
        expectedGeneration: stopping.generation,
        to: "stopped",
      });
      await h.registry.startInstallation({
        ...held,
        by: "automatic",
        expectedGeneration: stopping.generation,
        leaseExpiresAt: null,
      });
    }
    const results = await h.platform.recovery.recover({
      launch: () => Promise.reject(new Error("launch was resolved")),
    });
    expect(results).toEqual([]);
    expect(h.events).toEqual([`stop ${containerId}`, "release files"]);
    expect(await h.row()).toMatchObject({
      startAttempts: MAX_START_ATTEMPTS,
      status: "failed",
    });
  });
});
