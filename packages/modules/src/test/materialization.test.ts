import { digestJson } from "@foundry/lib/digest";
import { createContainers } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import {
  createCloudFakeDriver,
  createFakeDriver,
} from "@foundry/sandbox/testing";
import { describe, expect, it, vi } from "vitest";
import { ModuleStoreConflictError } from "../errors";
import { NETWORK_GRANT } from "../grants";
import { parseModuleManifest } from "../manifest";
import {
  ModuleActivationRefusedError,
  unsupportedSandboxCapabilities,
  validateModuleActivation,
} from "../platform/activation";
import { createContainerModuleProgramRuntime } from "../platform/container-runtime";
import { createModulePlatform } from "../platform/platform";
import {
  MODULE_FILES_ROOT,
  MODULE_PROGRAM_ROOT,
} from "../platform/program-runtime";
import {
  MODULE_SETTING_HOST_POLICY,
  parseModuleSandboxIdlePolicy,
  resolveModuleSandboxLifetime,
  resolveModuleSettings,
} from "../settings";
import {
  createCloudModuleFixture,
  createIdleTransport,
  createServiceSpies,
  createStubFiles,
  wrapContainerServices,
} from "./helpers/cloud-runtime";
import { STRICT_MANIFEST } from "./helpers/module-fixture";

const LEASE_VOLUME_NAME = /^foundry-module-files-lease-keep-inst-[a-f0-9]{64}$/;

describe("Materialization, driver capability preflight, lifetime wiring, and safe detach", () => {
  it("checks DriverCapabilities and non-durable installation persistence upfront in platform preflight", async () => {
    const manifest = parseModuleManifest(STRICT_MANIFEST);
    const missingEndpoints = unsupportedSandboxCapabilities({
      capabilities: { endpoints: [], mounts: ["volume"], network: ["none"] },
      manifest,
    });
    expect(missingEndpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          blocking: true,
          detail: expect.stringContaining("endpoints"),
          kind: "unsupported-requirement",
        }),
        expect.objectContaining({
          blocking: false,
          detail: expect.stringContaining("allowlist"),
          kind: "unsupported-requirement",
        }),
      ])
    );

    const noDurableMounts = unsupportedSandboxCapabilities({
      capabilities: {
        endpoints: ["private"],
        mounts: [],
        network: ["none", "allowlist"],
      },
      launch: { files: "installation" },
      manifest,
    });
    expect(noDurableMounts).toEqual([
      expect.objectContaining({
        blocking: true,
        detail: expect.stringContaining("durable installation persistence"),
        kind: "unsupported-requirement",
      }),
    ]);

    const fixture = await createCloudModuleFixture({
      installationName: "inst-preflight",
      manifest: STRICT_MANIFEST,
      moduleName: "preflight-mod",
    });
    await expect(
      validateModuleActivation(
        {
          installation: fixture.installation,
          launch: {
            files: "installation",
            resources: { cpus: 1, memoryBytes: 512 * 1024 * 1024 },
          },
          settings: {
            policy: MODULE_SETTING_HOST_POLICY,
            sandbox: {
              idlePolicy: "stop-on-idle",
              idleTimeoutMs: 60_000,
              ttlMs: 300_000,
            },
            user: {},
          },
          version: fixture.version,
        },
        {
          providers: [],
          runtime: {
            capabilities: {
              endpoints: ["private"],
              lifetime: { idle: false, ttl: false },
              mounts: [],
              network: ["none", "allowlist"],
            },
            storageBytes: false,
          },
          store: fixture.store,
        }
      )
    ).rejects.toSatisfy((error: unknown) => {
      if (!(error instanceof ModuleActivationRefusedError)) {
        return false;
      }
      const details = error.facts.map((fact) => fact.detail);
      return (
        details.some((detail) => detail.includes("TTL")) &&
        details.some((detail) => detail.includes("idle timeout")) &&
        details.some((detail) => detail.includes("durable installation"))
      );
    });
  });

  it("validates supported idle policies and wires settings.sandbox lifetime into container spec on activate", async () => {
    expect(parseModuleSandboxIdlePolicy("keep-on")).toBe("keep-on");
    expect(parseModuleSandboxIdlePolicy("stop-on-idle")).toBe("stop-on-idle");
    expect(() => parseModuleSandboxIdlePolicy("pause-on-idle")).toThrow();
    expect(() => parseModuleSandboxIdlePolicy("bogus")).toThrow();

    expect(
      resolveModuleSettings({
        requests: {},
        sandbox: { idlePolicy: "keep-on", idleTimeoutMs: 10_000 },
      }).ok
    ).toBe(false);
    expect(
      resolveModuleSettings({
        requests: {},
        sandbox: { idlePolicy: "stop-on-idle" },
      }).ok
    ).toBe(false);
    expect(
      resolveModuleSandboxLifetime({
        idlePolicy: "stop-on-idle",
        idleTimeoutMs: 10_000,
        ttlMs: 60_000,
        whenReleased: "keep",
      })
    ).toEqual({ idleTimeoutMs: 10_000, ttlMs: 60_000, whenReleased: "keep" });

    const fixture = await createCloudModuleFixture({
      installationName: "inst-wired-lifetime",
      moduleName: "wired-lifetime",
    });
    const driver = createCloudFakeDriver();
    const { startService, stopService } = createServiceSpies();
    const containers = wrapContainerServices(
      createContainers({
        driver,
        instanceLabel: "lifetime-wire-test",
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
      providers: [],
      store: fixture.store,
      transport: {
        connect: () => Promise.resolve(createIdleTransport().transport),
      },
    });

    await platform.programs.activate({
      installation: fixture.installation,
      launch: {
        files: "installation",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
      providers: [],
      settings: {
        policy: MODULE_SETTING_HOST_POLICY,
        sandbox: {
          idlePolicy: "stop-on-idle",
          idleTimeoutMs: 45_000,
          ttlMs: 180_000,
          whenReleased: "keep",
        },
        user: {},
      },
      version: fixture.version,
    });

    expect(driver.handles[0]?.spec.lifetime).toEqual({
      idleTimeoutMs: 45_000,
      ttlMs: 180_000,
      whenReleased: "keep",
    });
    await platform.programs.stop({
      installationId: fixture.installationId,
      reason: "done",
    });
  });

  it("throws mount-mismatch for persistence installation on zero-mount drivers while allowing persistence none via copyIn", async () => {
    const fixture = await createCloudModuleFixture({
      installationName: "nomount-inst",
      moduleName: "nomount",
    });
    const driver = createFakeDriver({
      capabilities: {
        endpoints: ["loopback"],
        mounts: [],
        network: ["none"],
      },
    });
    const { startService, stopService } = createServiceSpies();
    const containers = wrapContainerServices(
      createContainers({
        driver,
        instanceLabel: "nomount-test",
        store: new MemoryContainerStore(),
      }),
      startService,
      stopService
    );
    const runtime = createContainerModuleProgramRuntime({
      artifacts: fixture.artifacts,
      containers,
      fetch: vi.fn<typeof fetch>(() => Promise.resolve(new Response("ok"))),
      store: fixture.store,
      transport: {
        connect: vi.fn(() => Promise.resolve(createIdleTransport().transport)),
      },
    });

    await expect(
      runtime.start({
        files: { installationId: fixture.installationId },
        generation: 0,
        installationId: fixture.installationId,
        launch: {
          files: "installation",
          resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
        },
        version: fixture.version,
      })
    ).rejects.toMatchObject({ code: "mount-mismatch" });
    expect(driver.handles).toHaveLength(0);

    const handle = await runtime.start({
      files: {
        files: { "seed.txt": "hello" },
        installationId: fixture.installationId,
      },
      generation: 0,
      installationId: fixture.installationId,
      launch: {
        files: "none",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
      version: fixture.version,
    });
    expect(driver.handles[0]?.spec.mounts).toEqual([]);
    expect(
      driver.handles[0]?.files.has(
        `${MODULE_PROGRAM_ROOT}/outputs/program/server.js`
      )
    ).toBe(true);
    expect(
      new TextDecoder().decode(
        driver.handles[0]?.files.get(`${MODULE_FILES_ROOT}/seed.txt`)
      )
    ).toBe("hello");
    await handle.stop("done");
  });

  it("refuses destructive detach when whenReleased is not keep and defaults keep on lease-mode reconnectable platforms", async () => {
    const fixture = await createCloudModuleFixture({
      installationName: "nonkeep-inst",
      moduleName: "nonkeep",
    });
    const driver = createFakeDriver();
    const { startService, stopService } = createServiceSpies();
    const containers = wrapContainerServices(
      createContainers({
        driver,
        instanceLabel: "nonkeep-test",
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
      providers: [],
      store: fixture.store,
      transport: {
        connect: () => Promise.resolve(createIdleTransport().transport),
      },
    });

    await platform.programs.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch: {
        files: "none",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
    });
    await expect(
      platform.programs.detach({
        installationId: fixture.installationId,
        reason: "turn-end",
      })
    ).rejects.toMatchObject({ code: "detach-unsupported" });
    expect(driver.handles[0]?.stopped).toBe(false);
    expect(driver.handles[0]?.removed).toBe(false);
    expect(
      await platform.programs.active(fixture.installationId)
    ).not.toBeNull();
    await platform.programs.stop({
      installationId: fixture.installationId,
      reason: "cleanup",
    });

    const cloudFixture = await createCloudModuleFixture({
      installationName: "lease-keep-inst",
      moduleName: "lease-keep",
    });
    const cloudDriver = createCloudFakeDriver();
    const cloudStore = new MemoryContainerStore();
    const cloudContainers = wrapContainerServices(
      createContainers({
        driver: cloudDriver,
        instanceLabel: "lease-keep-test",
        mountTargetRoot: "/foundry",
        store: cloudStore,
      }),
      startService,
      stopService
    );
    const leasePlatform = createModulePlatform({
      artifacts: cloudFixture.artifacts,
      containers: cloudContainers,
      fetch: vi.fn<typeof fetch>(() => Promise.resolve(new Response("ok"))),
      files: createStubFiles(),
      ownership: { holder: "iso-a", kind: "lease", ttlMs: 60_000 },
      providers: [],
      store: cloudFixture.store,
      transport: {
        connect: () => Promise.resolve(createIdleTransport().transport),
      },
    });

    await leasePlatform.programs.start({
      expectedGeneration: 0,
      installationId: cloudFixture.installationId,
      launch: {
        files: "installation",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
    });
    await leasePlatform.programs.detach({
      installationId: cloudFixture.installationId,
      reason: "turn-end",
    });
    expect(cloudDriver.handles[0]?.stopped).toBe(false);
    expect(cloudDriver.handles[0]?.removed).toBe(false);
    expect(cloudDriver.handles[0]?.disconnected).toBe(true);
    expect(cloudDriver.handles[0]?.spec.mounts).toEqual([
      {
        access: "read-write",
        id: "installation-files",
        source: {
          kind: "volume",
          name: expect.stringMatching(LEASE_VOLUME_NAME),
        },
        target: MODULE_FILES_ROOT,
      },
    ]);
  });

  it("requires bounded lifetime to detach network-enabled containers and revalidates network grants on attach", async () => {
    const fixture = await createCloudModuleFixture({
      installationName: "net-inst",
      manifest: STRICT_MANIFEST,
      moduleName: "net-mod",
    });
    await fixture.store.authorization.grant({
      holder: {
        kind: "exact",
        principal: {
          id: fixture.installationId,
          kind: "module.installation",
        },
      },
      requestedBy: { id: "host", kind: "module.host" },
      scope: {
        action: "module.capability",
        constraintsDigest: await digestJson(
          STRICT_MANIFEST.network.destinations
        ),
        target: {
          kind: "exact",
          value: `${NETWORK_GRANT.capability}@${NETWORK_GRANT.version}`,
        },
      },
    });

    const cloudDriver = createCloudFakeDriver();
    const containerStore = new MemoryContainerStore();
    const { startService, stopService } = createServiceSpies();
    const containersA = wrapContainerServices(
      createContainers({
        driver: cloudDriver,
        holder: "iso-a",
        instanceLabel: "net-detach-test",
        mountTargetRoot: "/foundry",
        store: containerStore,
      }),
      startService,
      stopService
    );
    const containersB = wrapContainerServices(
      createContainers({
        driver: cloudDriver,
        holder: "iso-b",
        instanceLabel: "net-detach-test",
        mountTargetRoot: "/foundry",
        store: containerStore,
      }),
      startService,
      stopService
    );

    const unboundedPlatform = createModulePlatform({
      artifacts: fixture.artifacts,
      containers: containersA,
      fetch: vi.fn<typeof fetch>(() => Promise.resolve(new Response("ok"))),
      files: createStubFiles(),
      lifetime: { whenReleased: "keep" },
      ownership: { holder: "iso-a", kind: "lease", ttlMs: 60_000 },
      providers: [],
      store: fixture.store,
      transport: {
        connect: () => Promise.resolve(createIdleTransport().transport),
      },
    });

    await unboundedPlatform.programs.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch: {
        files: "installation",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
    });
    await expect(
      unboundedPlatform.programs.detach({
        installationId: fixture.installationId,
        reason: "turn-end",
      })
    ).rejects.toMatchObject({ code: "detach-unsupported" });
    await unboundedPlatform.programs.stop({
      installationId: fixture.installationId,
      reason: "restart-bounded",
    });

    const boundedPlatformA = createModulePlatform({
      artifacts: fixture.artifacts,
      containers: containersA,
      fetch: vi.fn<typeof fetch>(() => Promise.resolve(new Response("ok"))),
      files: createStubFiles(),
      lifetime: { ttlMs: 120_000, whenReleased: "keep" },
      ownership: { holder: "iso-a", kind: "lease", ttlMs: 60_000 },
      providers: [],
      store: fixture.store,
      transport: {
        connect: () => Promise.resolve(createIdleTransport().transport),
      },
    });
    const boundedPlatformB = createModulePlatform({
      artifacts: fixture.artifacts,
      containers: containersB,
      fetch: vi.fn<typeof fetch>(() => Promise.resolve(new Response("ok"))),
      files: createStubFiles(),
      lifetime: { ttlMs: 120_000, whenReleased: "keep" },
      ownership: { holder: "iso-b", kind: "lease", ttlMs: 60_000 },
      providers: [],
      store: fixture.store,
      transport: {
        connect: () => Promise.resolve(createIdleTransport().transport),
      },
    });

    const currentGen =
      (await fixture.store.getGatewayContext(fixture.installationId))
        ?.installation.generation ?? 0;
    const started = await boundedPlatformA.programs.start({
      expectedGeneration: currentGen,
      installationId: fixture.installationId,
      launch: {
        files: "installation",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
    });

    const runtimeDirect = createContainerModuleProgramRuntime({
      artifacts: fixture.artifacts,
      containers: containersB,
      fetch: vi.fn<typeof fetch>(() => Promise.resolve(new Response("ok"))),
      store: fixture.store,
      transport: {
        connect: () => Promise.resolve(createIdleTransport().transport),
      },
    });
    await expect(
      runtimeDirect.attach?.({
        containerId: "wrong-container-id",
        generation: started.generation,
        installationId: fixture.installationId,
        runtimeInstanceId: started.runtimeInstanceId,
        version: fixture.version,
      })
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);

    await boundedPlatformA.programs.detach({
      installationId: fixture.installationId,
      reason: "turn-end",
    });

    await fixture.store.authorization.revoke(
      {
        kind: "principal",
        principal: {
          id: fixture.installationId,
          kind: "module.installation",
        },
      },
      "revoked while detached"
    );

    await expect(
      boundedPlatformB.programs.attach({
        installationId: fixture.installationId,
      })
    ).rejects.toMatchObject({ code: "attach-failed" });
    expect(cloudDriver.handles.at(-1)?.stopped).toBe(true);
  });
});
