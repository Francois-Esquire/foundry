import type { ContentId } from "@foundry/artifacts";
import {
  createPortableProcess,
  type OwnerLiveness,
} from "@foundry/lib/process-identity";
import { SQLITE_D1_MAX_PARAMETERS } from "@foundry/lib/sqlite";
import type { Container, Containers, SandboxService } from "@foundry/sandbox";
import { createContainers } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import {
  createCloudFakeDriver,
  createFakeDriver,
} from "@foundry/sandbox/testing";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

import {
  defineModule,
  installationIdSchema,
  moduleIdSchema,
  runtimeInstanceIdSchema,
} from "../domain";
import { ModuleStoreConflictError } from "../errors";
import {
  advanceGatewayHeartbeat,
  completeGatewayRequest,
  createGatewaySessionState,
  dispatchGatewayInvocation,
  processProgramFrame,
} from "../gateway/frame-processor";
import type {
  ModuleGatewayHostFrame,
  ModuleGatewayRuntimeDispatcher,
  ModuleRuntimeIdentity,
  ModuleTransport,
} from "../gateway/types";
import { parseModuleManifest } from "../manifest";
import { Modules } from "../modules";
import { createContainerModuleProgramRuntime } from "../platform/container-runtime";
import { createModulePlatform } from "../platform/platform";
import {
  createModuleProgramRuntime,
  MODULE_FILES_ROOT,
  MODULE_PROGRAM_PORT,
  MODULE_PROGRAM_ROOT,
  resolveProgramEndpoint,
} from "../platform/program-runtime";
import { createModuleProgramSupervisor } from "../platform/program-supervisor";
import {
  decodeProcessHolder,
  encodeProcessHolder,
} from "../platform/program-teardown";
import { createModuleRuntimeRecovery } from "../platform/runtime-recovery";
import {
  preflightModuleActivation,
  unsupportedModuleRequirements,
} from "../preflight";
import {
  parseModuleSandboxIdlePolicy,
  resolveModuleSandboxLifetime,
  resolveModuleSettings,
} from "../settings";
import type { ModuleStore } from "../store";
import { MemoryModuleStore } from "../store/memory";
import { SqliteModuleStore } from "../store/sqlite";
import { modulePositions } from "../store/tables";
import { createModuleVersions } from "../version";
import {
  moduleFixture,
  PROGRAM_FILES,
  STRICT_MANIFEST,
  VALID_MANIFEST,
} from "./helpers/module-fixture";
import { publishedModule } from "./helpers/published-module";
import { libsqlDatabases } from "./helpers/sqlite";

const memoryDb = libsqlDatabases("memory");
const HTTPS_PREFIX = /^https:\/\//;
const BEARER_TOKEN_PREFIX = /^Bearer token-/;

function createIdleTransport() {
  let resolveClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let readyPending = true;
  const sent: unknown[] = [];
  const transport: ModuleTransport = {
    close: vi.fn(() => {
      resolveClosed();
      return Promise.resolve();
    }),
    closed,
    incoming: {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (readyPending) {
              readyPending = false;
              return Promise.resolve({
                done: false,
                value: { kind: "ready", mode: "runtime", protocol: 1 },
              });
            }
            return closed.then(() => ({ done: true, value: undefined }));
          },
          return: () => Promise.resolve({ done: true, value: undefined }),
        };
      },
    },
    send: vi.fn((frame: unknown) => {
      sent.push(frame);
      return Promise.resolve();
    }),
  };
  return { sent, transport };
}

function wrapContainerServices(
  registry: Containers,
  startService: ReturnType<typeof vi.fn>,
  stopService: ReturnType<typeof vi.fn>
): Containers {
  const wrap = (handle: Container): Container =>
    Object.create(handle, {
      services: {
        value: { ...handle.services, start: startService, stop: stopService },
      },
    }) as Container;
  return {
    ...registry,
    open: async (id, signal) => wrap(await registry.open(id, signal)),
    start: async (spec, signal) => wrap(await registry.start(spec, signal)),
  };
}

describe("Deliverable 1: Remote SandboxEndpoint & HTTP readiness", () => {
  it("resolves https remote endpoints to wss, preserves headers, enforces loopback only for loopback access, and rejects expired endpoints", () => {
    const remote = resolveProgramEndpoint({
      access: "private",
      expiresAt: "2099-01-01T00:00:00.000Z",
      headers: { authorization: "Bearer token-123" },
      protocol: "https",
      url: "https://3000-sbx-1.cloud.sandbox.test/ignored",
    });
    expect(remote.origin.toString()).toBe(
      "https://3000-sbx-1.cloud.sandbox.test/"
    );
    expect(remote.gatewayUrl.toString()).toBe(
      "wss://3000-sbx-1.cloud.sandbox.test/_foundry/module-gateway"
    );
    expect(remote.headers).toEqual({ authorization: "Bearer token-123" });

    const publicHttp = resolveProgramEndpoint({
      access: "public",
      protocol: "http",
      url: "http://edge.example.com:8080",
    });
    expect(publicHttp.gatewayUrl.toString()).toBe(
      "ws://edge.example.com:8080/_foundry/module-gateway"
    );

    expect(() =>
      resolveProgramEndpoint({
        access: "loopback",
        protocol: "http",
        url: "http://192.0.2.10:3000",
      })
    ).toThrow("loopback");

    expect(() =>
      resolveProgramEndpoint(
        {
          access: "private",
          expiresAt: "2020-01-01T00:00:00.000Z",
          protocol: "https",
          url: "https://expired.example.com",
        },
        Date.parse("2026-01-01T00:00:00.000Z")
      )
    ).toThrow("expired");
  });

  it("passes endpoint headers to health checks and transport.connect, defaults to HTTP readiness, and allows explicit TCP readiness override", async () => {
    const startService = vi.fn(() =>
      Promise.resolve({
        startedAt: Date.now(),
        wait: () => new Promise<never>(() => undefined),
      })
    );
    const stopService = vi.fn(() => Promise.resolve());
    const closeContainer = vi.fn(() => Promise.resolve());
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response("ok", { status: 200 }))
    );
    const connectMock = vi.fn(() =>
      Promise.resolve(createIdleTransport().transport)
    );

    const runtime = createModuleProgramRuntime({
      acquire: () =>
        Promise.resolve({
          close: closeContainer,
          id: "sbx-remote-1",
          ports: {
            endpoint: () =>
              Promise.resolve({
                access: "private",
                headers: { authorization: "Bearer secret-hdr" },
                protocol: "https",
                url: "https://3000-sbx-remote-1.cloud.test",
              }),
          },
          services: { start: startService, stop: stopService },
        }),
      fetch: fetchMock,
      transport: { connect: connectMock },
    });

    const { artifact, content } = await moduleFixture({
      files: {
        ...PROGRAM_FILES,
        "source/foundry.module.json": { bytes: JSON.stringify(VALID_MANIFEST) },
      },
    });
    const mod = defineModule({ artifact, id: moduleIdSchema.parse("remote") });
    const store = new Modules();
    await store.registerModule({ module: mod });
    const version = await createModuleVersions({
      artifacts: (await moduleFixture()).system,
      store,
    }).load({ contentId: content.id, moduleId: mod.id });
    const handle = await runtime.start({
      files: { installationId: installationIdSchema.parse("inst-remote") },
      generation: 1,
      installationId: installationIdSchema.parse("inst-remote"),
      launch: {
        files: "none",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
      version: version ?? {
        artifactId: artifact.id,
        contentId: content.id,
        digest: content.digest,
        manifest: parseModuleManifest(VALID_MANIFEST),
        moduleId: mod.id,
        tag: "1.0.0",
      },
    });

    expect(startService).toHaveBeenCalledWith(
      expect.objectContaining({
        readiness: {
          intervalMs: 50,
          kind: "http",
          path: "/_foundry/health",
          port: MODULE_PROGRAM_PORT,
          timeoutMs: 30_000,
        },
      })
    );
    expect(fetchMock).toHaveBeenCalledWith(
      new URL("https://3000-sbx-remote-1.cloud.test/_foundry/health"),
      expect.objectContaining({
        headers: {
          authorization: "Bearer secret-hdr",
          connection: "close",
        },
      })
    );
    expect(connectMock).toHaveBeenCalledWith({
      headers: { authorization: "Bearer secret-hdr" },
      url: new URL(
        "wss://3000-sbx-remote-1.cloud.test/_foundry/module-gateway"
      ),
    });
    expect(handle.programOrigin).toBe("https://3000-sbx-remote-1.cloud.test/");
    expect(handle.programHeaders).toEqual({
      authorization: "Bearer secret-hdr",
    });
    await handle.stop("done");

    const tcpRuntime = createModuleProgramRuntime({
      acquire: () =>
        Promise.resolve({
          close: closeContainer,
          id: "sbx-tcp-1",
          ports: {
            endpoint: () =>
              Promise.resolve({ host: "127.0.0.1", port: 43_000 }),
          },
          services: { start: startService, stop: stopService },
        }),
      fetch: fetchMock,
      readiness: {
        intervalMs: 25,
        kind: "tcp",
        port: MODULE_PROGRAM_PORT,
        timeoutMs: 5000,
      },
      transport: { connect: connectMock },
    });
    const tcpHandle = await tcpRuntime.start({
      files: { installationId: installationIdSchema.parse("inst-tcp") },
      generation: 1,
      installationId: installationIdSchema.parse("inst-tcp"),
      launch: {
        files: "none",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
      version: {
        artifactId: artifact.id,
        contentId: content.id,
        digest: content.digest,
        manifest: parseModuleManifest(VALID_MANIFEST),
        moduleId: mod.id,
        tag: "1.0.0",
      },
    });
    expect(startService).toHaveBeenLastCalledWith(
      expect.objectContaining({
        readiness: {
          intervalMs: 25,
          kind: "tcp",
          port: MODULE_PROGRAM_PORT,
          timeoutMs: 5000,
        },
      })
    );
    await tcpHandle.stop("done");
  });

  it("checks DriverCapabilities upfront in preflight", async () => {
    const manifest = parseModuleManifest(STRICT_MANIFEST);
    const missingEndpoints = unsupportedModuleRequirements({
      manifest,
      runtime: {
        capabilities: { endpoints: [], network: ["none"] },
        storageBytes: false,
      },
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

    const missingLifetime = await preflightModuleActivation({
      grants: [],
      principal: {
        contentId: "c1" as ContentId,
        generation: 1,
        installationId: installationIdSchema.parse("inst-1"),
        moduleId: moduleIdSchema.parse("mod-1"),
      },
      providers: [],
      runtime: {
        capabilities: {
          endpoints: ["private"],
          lifetime: { idle: false, ttl: false },
          network: ["none", "allowlist"],
          pause: false,
        },
        storageBytes: false,
      },
      settings: {
        sandbox: {
          idlePolicy: "pause-on-idle",
          idleTimeoutMs: 60_000,
          ttlMs: 300_000,
        },
      },
      version: { manifest },
    });
    expect(missingLifetime.compatible).toBe(false);
    expect(missingLifetime.facts.map((fact) => fact.detail)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("TTL"),
        expect.stringContaining("idle timeout"),
        expect.stringContaining("pausing"),
      ])
    );
  });
});

describe("Deliverables 2, 3 & 4: Capability-gated materialization, lifetime, attach/detach, recovery & waitUntil", () => {
  it("runs a Module on a remote cloud driver without host-directory mounts via copyIn + volume fallback and supports cross-isolate attach/detach", async () => {
    const {
      system: artifacts,
      artifact,
      content,
    } = await moduleFixture({
      files: {
        ...PROGRAM_FILES,
        "source/foundry.module.json": { bytes: JSON.stringify(VALID_MANIFEST) },
      },
    });
    const mod = defineModule({ artifact, id: moduleIdSchema.parse("cloud") });
    const store = new Modules({
      artifactOfContent: async (id) =>
        (await artifacts.getContent(id))?.artifactId ?? null,
    });
    await store.registerModule({ module: mod });
    const version = await createModuleVersions({ artifacts, store }).load({
      contentId: content.id,
      moduleId: mod.id,
    });
    if (version === null) {
      throw new Error("Expected version");
    }
    const installationId = installationIdSchema.parse("cloud-inst-1");
    await store.createInstallation({
      id: installationId,
      now: new Date("2026-11-28T00:00:00.000Z"),
      version,
    });

    const cloudDriver = createCloudFakeDriver();
    const containerStore = new MemoryContainerStore();
    const startService = vi.fn(() =>
      Promise.resolve({
        id: "module-program",
        startedAt: Date.now(),
        status: "ready",
        terminate: () => new Promise(() => undefined),
        wait: () => new Promise(() => undefined),
      } satisfies SandboxService)
    );
    const stopService = vi.fn(() => Promise.resolve());

    const containersA = wrapContainerServices(
      createContainers({
        driver: cloudDriver,
        holder: "iso-a",
        instanceLabel: "cloud-test",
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
        instanceLabel: "cloud-test",
        mountTargetRoot: "/foundry",
        store: containerStore,
      }),
      startService,
      stopService
    );

    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response("ok", { status: 200 }))
    );
    const connectMock = vi.fn(() =>
      Promise.resolve(createIdleTransport().transport)
    );
    const filesAdapter = {
      backup: () => Promise.resolve(),
      delete: () => Promise.resolve(),
      discardBackup: () => Promise.resolve(),
      prepare: ({
        installationId: id,
      }: {
        readonly installationId: typeof installationId;
      }) => Promise.resolve({ installationId: id }),
      release: () => Promise.resolve(),
      restoreBackup: () => Promise.resolve(false),
    };
    const trackedByWaitUntil: Promise<unknown>[] = [];

    const platformA = createModulePlatform({
      artifacts,
      containers: containersA,
      fetch: fetchMock,
      files: filesAdapter,
      holder: "iso-a",
      leaseTtlMs: 60_000,
      lifetime: {
        idleTimeoutMs: 30_000,
        ttlMs: 300_000,
        whenReleased: "keep",
      },
      providers: [],
      store,
      transport: { connect: connectMock },
      waitUntil: (promise) => {
        trackedByWaitUntil.push(promise);
      },
    });
    const platformB = createModulePlatform({
      artifacts,
      containers: containersB,
      fetch: fetchMock,
      files: filesAdapter,
      holder: "iso-b",
      leaseTtlMs: 60_000,
      lifetime: {
        idleTimeoutMs: 30_000,
        ttlMs: 300_000,
        whenReleased: "keep",
      },
      providers: [],
      store,
      transport: { connect: connectMock },
    });

    const started = await platformA.programs.start({
      expectedGeneration: 0,
      installationId,
      launch: {
        files: "installation",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
    });

    // Zero host-directory mounts; volume mount used for installation files; program copied in!
    expect(cloudDriver.handles).toHaveLength(1);
    const [remoteHandle] = cloudDriver.handles;
    expect(remoteHandle?.spec.mounts).toEqual([
      {
        access: "read-write",
        id: "installation-files",
        source: {
          kind: "volume",
          name: "foundry-module-files-cloud-inst-1",
        },
        target: MODULE_FILES_ROOT,
      },
    ]);
    expect(remoteHandle?.spec.lifetime).toEqual({
      idleTimeoutMs: 30_000,
      ttlMs: 300_000,
      whenReleased: "keep",
    });
    expect(
      remoteHandle?.files.has(
        `${MODULE_PROGRAM_ROOT}/outputs/program/server.js`
      )
    ).toBe(true);

    // Persisted runtimeInstanceId, holder, and leaseExpiresAt on Installation
    const persistedA = (await store.loadGatewayContext(installationId))
      ?.installation;
    expect(persistedA).toMatchObject({
      containerId: started.runtimeInstanceId,
      generation: 1,
      holder: "iso-a",
      runtimeInstanceId: started.runtimeInstanceId,
      status: "active",
    });
    expect(persistedA?.leaseExpiresAt).toBeInstanceOf(Date);

    // Isolate A detaches at turn end WITHOUT stopping or removing remote container
    await platformA.programs.detach({
      installationId,
      reason: "Turn finished",
    });
    expect(await platformA.programs.active(installationId)).toBeNull();
    expect(remoteHandle?.stopped).toBe(false);
    expect(remoteHandle?.removed).toBe(false);
    expect(remoteHandle?.disconnected).toBe(true);
    expect(stopService).not.toHaveBeenCalled();

    // Isolate B attaches to the live installation WITHOUT recreating the container
    const attached = await platformB.programs.attach({ installationId });
    expect(attached).toEqual(started);
    expect(cloudDriver.handles).toHaveLength(1);
    expect(remoteHandle?.disconnected).toBe(false);
    expect(startService).toHaveBeenCalledTimes(1);

    const persistedB = (await store.loadGatewayContext(installationId))
      ?.installation;
    expect(persistedB).toMatchObject({
      generation: 1,
      holder: "iso-b",
      runtimeInstanceId: started.runtimeInstanceId,
      status: "active",
    });
    const endpointB = await platformB.programs.viewEndpoint({ installationId });
    expect(endpointB?.origin).toMatch(HTTPS_PREFIX);
    expect(endpointB?.headers?.authorization).toMatch(BEARER_TOKEN_PREFIX);

    // Explicit stop from Isolate B stops the service & remote container cleanly
    await platformB.programs.stop({ installationId, reason: "Disabled" });
    expect(remoteHandle?.stopped).toBe(true);
    expect(
      (await store.loadGatewayContext(installationId))?.installation
    ).toMatchObject({
      holder: null,
      leaseExpiresAt: null,
      runtimeInstanceId: null,
      status: "disabled",
    });
  });

  it("supports zero-mount remote drivers via copyIn for both program and files", async () => {
    const {
      system: artifacts,
      artifact,
      content,
    } = await moduleFixture({
      files: {
        ...PROGRAM_FILES,
        "source/foundry.module.json": { bytes: JSON.stringify(VALID_MANIFEST) },
      },
    });
    const mod = defineModule({ artifact, id: moduleIdSchema.parse("nomount") });
    const store = new Modules();
    await store.registerModule({ module: mod });
    const version = await createModuleVersions({ artifacts, store }).load({
      contentId: content.id,
      moduleId: mod.id,
    });
    if (version === null) {
      throw new Error("Expected version");
    }
    const installationId = installationIdSchema.parse("nomount-inst");
    await store.createInstallation({
      id: installationId,
      now: new Date(),
      version,
    });

    const driver = createFakeDriver({
      capabilities: {
        endpoints: ["loopback"],
        mounts: [],
        network: ["none"],
      },
    });
    const startService = vi.fn(() =>
      Promise.resolve({
        id: "module-program",
        startedAt: Date.now(),
        status: "ready",
        terminate: () => new Promise(() => undefined),
        wait: () => new Promise(() => undefined),
      } satisfies SandboxService)
    );
    const stopService = vi.fn(() => Promise.resolve());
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
      artifacts,
      containers,
      fetch: vi.fn<typeof fetch>(() => Promise.resolve(new Response("ok"))),
      store,
      transport: {
        connect: vi.fn(() => Promise.resolve(createIdleTransport().transport)),
      },
    });
    const handle = await runtime.start({
      files: {
        files: { "seed.txt": "hello" },
        installationId,
      },
      generation: 0,
      installationId,
      launch: {
        files: "none",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
      version,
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

  it("prevents Replica B recovery from clobbering Replica A's live leased or live-process installations", async () => {
    const mod = await publishedModule();
    const v1 = await mod.publish("1.0.0");
    const liveId = installationIdSchema.parse("live-replica-a");
    const expiredId = installationIdSchema.parse("expired-replica-a");
    const nowMs = Date.parse("2026-11-28T12:00:00.000Z");

    await mod.store.createInstallation({
      id: liveId,
      now: new Date(nowMs),
      version: v1,
    });
    await mod.store.createInstallation({
      id: expiredId,
      now: new Date(nowMs),
      version: v1,
    });
    await mod.store.beginInstallationTransition({
      expectedGeneration: 0,
      holder: "replica-a",
      installationId: liveId,
      leaseExpiresAt: new Date(nowMs + 60_000),
      now: new Date(nowMs),
      status: "starting",
    });
    await mod.store.settleInstallationStatus({
      expectedGeneration: 1,
      holder: "replica-a",
      installationId: liveId,
      leaseExpiresAt: new Date(nowMs + 60_000),
      now: new Date(nowMs),
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-live"),
      status: "active",
    });
    await mod.store.beginInstallationTransition({
      expectedGeneration: 0,
      holder: "replica-a",
      installationId: expiredId,
      leaseExpiresAt: new Date(nowMs - 1000),
      now: new Date(nowMs - 61_000),
      status: "starting",
    });
    await mod.store.settleInstallationStatus({
      expectedGeneration: 1,
      holder: "replica-a",
      installationId: expiredId,
      leaseExpiresAt: new Date(nowMs - 1000),
      now: new Date(nowMs - 61_000),
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-expired"),
      status: "active",
    });

    const recovery = createModuleRuntimeRecovery({
      now: () => new Date(nowMs),
      store: mod.store,
      supervisor: mod.programs,
    });
    await recovery.normalizeInterrupted();

    expect(
      (await mod.store.loadGatewayContext(liveId))?.installation
    ).toMatchObject({
      generation: 1,
      holder: "replica-a",
      runtimeInstanceId: "rt-live",
      status: "active",
    });
    expect(
      (await mod.store.loadGatewayContext(expiredId))?.installation
    ).toMatchObject({
      generation: 2,
      holder: null,
      leaseExpiresAt: null,
      runtimeInstanceId: null,
      status: "starting",
    });

    // Also test OwnerLiveness with encoded ProcessIdentity
    const aliveOwner = createPortableProcess({
      id: () => "alive",
      now: () => 1,
    });
    const deadOwner = createPortableProcess({ id: () => "dead", now: () => 2 });
    const encodedAlive = encodeProcessHolder(aliveOwner);
    expect(decodeProcessHolder(encodedAlive)).toEqual(aliveOwner);
    const liveness: OwnerLiveness = {
      identity: () => aliveOwner,
      isGone: (owner) => owner.started === deadOwner.started,
    };
    const pidInst = installationIdSchema.parse("pid-inst");
    await mod.store.createInstallation({
      id: pidInst,
      now: new Date(nowMs),
      version: v1,
    });
    await mod.store.beginInstallationTransition({
      expectedGeneration: 0,
      holder: encodedAlive,
      installationId: pidInst,
      now: new Date(nowMs),
      status: "starting",
    });
    const livenessRecovery = createModuleRuntimeRecovery({
      liveness,
      now: () => new Date(nowMs),
      store: mod.store,
      supervisor: mod.programs,
    });
    await livenessRecovery.normalizeInterrupted();
    expect(
      (await mod.store.loadGatewayContext(pidInst))?.installation
    ).toMatchObject({
      generation: 1,
      holder: encodedAlive,
      status: "starting",
    });
  });

  it("unlocks cloud-safe sandbox idle/TTL settings while keeping keep-on default", () => {
    expect(parseModuleSandboxIdlePolicy("pause-on-idle")).toBe("pause-on-idle");
    expect(parseModuleSandboxIdlePolicy("stop-on-idle")).toBe("stop-on-idle");
    expect(() => parseModuleSandboxIdlePolicy("bogus")).toThrow();

    const cloud = resolveModuleSettings({
      requests: {},
      sandbox: {
        idlePolicy: "stop-on-idle",
        idleTimeoutMs: 60_000,
        ttlMs: 300_000,
        whenReleased: "keep",
      },
    });
    expect(cloud.ok).toBe(true);
    if (cloud.ok) {
      expect(cloud.effective["sandbox.idlePolicy"]).toBe("stop-on-idle");
      expect(cloud.effective["sandbox.idleTimeoutMs"]).toBe(60_000);
      expect(cloud.effective["sandbox.ttlMs"]).toBe(300_000);
      expect(cloud.effective["sandbox.whenReleased"]).toBe("keep");
    }
    expect(
      resolveModuleSandboxLifetime({
        idlePolicy: "pause-on-idle",
        idleTimeoutMs: 10_000,
        ttlMs: 60_000,
      })
    ).toEqual({ idleTimeoutMs: 10_000, ttlMs: 60_000 });
    expect(
      resolveModuleSettings({
        requests: {},
        sandbox: { idlePolicy: "stop-on-idle" },
      }).ok
    ).toBe(false);
  });

  it("tracks and drains unexpected-close background promises via waitUntil", async () => {
    const tracked: Promise<unknown>[] = [];
    const mod = await publishedModule();
    const v1 = await mod.publish("1.0.0");
    const installationId = installationIdSchema.parse("drain-inst");
    await mod.store.createInstallation({
      id: installationId,
      now: new Date(),
      version: v1,
    });
    const sessionClosed = Promise.withResolvers<{
      readonly code: "transport-closed";
      readonly reason: string;
    }>();
    const supervisor = createModuleProgramSupervisor({
      files: {
        backup: () => Promise.resolve(),
        delete: () => Promise.resolve(),
        discardBackup: () => Promise.resolve(),
        prepare: ({ installationId: id }) =>
          Promise.resolve({ installationId: id }),
        release: () => Promise.resolve(),
        restoreBackup: () => Promise.resolve(false),
      },
      gateway: {
        connect: () =>
          Promise.resolve({
            close: () => Promise.resolve(),
            closed: sessionClosed.promise,
            mode: "runtime" as const,
            publishCatalogChange: () => Promise.resolve(),
          }),
        connectDevelopment: () => Promise.reject(new Error("unused")),
      },
      removeContainer: () => Promise.resolve(),
      runtime: {
        start: () =>
          Promise.resolve({
            programOrigin: "http://127.0.0.1:3000",
            runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-drain"),
            stop: () => Promise.resolve(),
            transport: createIdleTransport().transport,
          }),
      },
      stopRetainedContainer: () => Promise.resolve(),
      store: mod.store,
      versions: createModuleVersions({
        artifacts: mod.artifacts,
        store: mod.store,
      }),
      waitUntil: (promise) => {
        tracked.push(promise);
      },
    });
    await supervisor.start({
      expectedGeneration: 0,
      installationId,
      launch: {
        files: "none",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
    });
    sessionClosed.resolve({
      code: "transport-closed",
      reason: "Socket dropped",
    });
    await vi.waitFor(() => {
      expect(tracked.length).toBeGreaterThan(0);
    });
    await Promise.all(tracked);
    await supervisor.shutdown("done");
    expect(
      (await mod.store.loadGatewayContext(installationId))?.installation.status
    ).toBe("failed");
  });
});

describe("Deliverable 5: Stateless Gateway frame processor core", () => {
  it("drives invocations, bounded seenRequestIds FIFO eviction, cancellation, heartbeats, and JSON hibernation serialization without timers", async () => {
    let state = createGatewaySessionState("runtime");
    const opts = { maximumInFlight: 1, maximumSeenRequestIds: 2 };

    // Invoke req-1
    let step = processProgramFrame(
      state,
      {
        alias: "echo",
        id: "req-1",
        input: { x: 1 },
        kind: "invoke",
        mode: "unary",
      },
      opts
    );
    ({ state } = step);
    expect(step.effects).toEqual([
      {
        kind: "invoke",
        request: {
          alias: "echo",
          id: "req-1",
          input: { x: 1 },
          kind: "invoke",
          mode: "unary",
        },
      },
    ]);

    // Simulate Cloudflare DO WebSocket hibernation round-trip
    state = JSON.parse(JSON.stringify(state)) as typeof state;

    // Duplicate req-1 rejected
    step = processProgramFrame(
      state,
      { alias: "echo", id: "req-1", input: {}, kind: "invoke", mode: "unary" },
      opts
    );
    expect(step.effects).toEqual([
      {
        frame: {
          code: "duplicate-request",
          id: "req-1",
          kind: "failure",
          message: "Gateway request ID has already been used",
        },
        kind: "send",
      },
    ]);

    // Capacity exceeded while req-1 is in flight
    step = processProgramFrame(
      state,
      { alias: "echo", id: "req-2", input: {}, kind: "invoke", mode: "unary" },
      opts
    );
    ({ state } = step);
    expect(step.effects[0]).toMatchObject({
      frame: { code: "capacity-exceeded", id: "req-2", kind: "failure" },
      kind: "send",
    });

    // Complete req-1 and verify bounded FIFO eviction (cap = 2 -> req-3 evicts req-1)
    state = completeGatewayRequest(state, "req-1");
    step = processProgramFrame(
      state,
      { alias: "echo", id: "req-3", input: {}, kind: "invoke", mode: "unary" },
      opts
    );
    state = completeGatewayRequest(step.state, "req-3");
    expect(state.seenRequestIds).toEqual(["req-2", "req-3"]);

    // Heartbeat progression + ack + timeout
    const hb1 = advanceGatewayHeartbeat(state);
    expect(hb1.effects).toEqual([
      { frame: { kind: "heartbeat", sequence: 1 }, kind: "send" },
    ]);
    const acked = processProgramFrame(hb1.state, {
      kind: "heartbeat",
      sequence: 1,
    });
    expect(acked.state.missedHeartbeats).toBe(0);
    const miss1 = advanceGatewayHeartbeat(acked.state);
    const miss2 = advanceGatewayHeartbeat(miss1.state);
    const timedOut = advanceGatewayHeartbeat(miss2.state);
    expect(timedOut.effects).toEqual([
      {
        close: {
          code: "protocol-error",
          reason: "Gateway heartbeat timed out",
        },
        kind: "close",
      },
    ]);

    // Dispatch helper works directly without DefaultModuleGatewaySession
    const sent: ModuleGatewayHostFrame[] = [];
    const dispatcher: ModuleGatewayRuntimeDispatcher = {
      dispatch: () => Promise.resolve({ mode: "unary", output: { ok: true } }),
      revoke: vi.fn(),
    };
    const runtime: ModuleRuntimeIdentity = {
      contentId: "c1" as ContentId,
      generation: 1,
      installationId: installationIdSchema.parse("inst-1"),
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-1"),
    };
    await dispatchGatewayInvocation({
      binding: {
        capabilities: [],
        mode: "runtime",
        moduleId: moduleIdSchema.parse("mod-1"),
        runtime,
      },
      request: {
        alias: "echo",
        id: "req-1",
        input: { x: 1 },
        kind: "invoke",
        mode: "unary",
      },
      runtimeDispatcher: dispatcher,
      send: (frame) => {
        sent.push(frame);
        return Promise.resolve();
      },
      signal: new AbortController().signal,
    });
    expect(sent).toEqual([
      { id: "req-1", kind: "result", output: { ok: true } },
    ]);
  });
});

describe("Deliverable 6: Store scalability, D1 parameter cap, & module_positions OCC hygiene", () => {
  it("batches multi-row commits within Cloudflare D1 <= 99 parameter limit and avoids module_positions hotspot on updates", async () => {
    const database = await memoryDb.open();
    const store = new SqliteModuleStore({
      database,
      maxParameters: SQLITE_D1_MAX_PARAMETERS - 1,
      scope: "d1",
    });
    const registry = new Modules({ store });
    const owners = Array.from({ length: 25 }, (_, index) => ({
      artifactId: `art-${String(index).padStart(2, "0")}` as never,
      id: moduleIdSchema.parse(`mod-${String(index).padStart(2, "0")}`),
    }));
    await store.commit({ putModules: owners });
    const manifest = parseModuleManifest(VALID_MANIFEST);
    await store.commit({
      putManifests: owners.map((owner, index) => ({
        contentId: `c-${String(index).padStart(2, "0")}` as ContentId,
        manifest,
        moduleId: owner.id,
      })),
    });

    // Paginate retained manifests cleanly
    const page1 = await registry.listRetainedManifestsPage({ limit: 10 });
    expect(page1.items).toHaveLength(10);
    expect(page1.total).toBe(25);
    expect(page1.nextCursor).toBe("c-09");
    const page2 = await registry.listRetainedManifestsPage({
      cursor: page1.nextCursor,
      limit: 20,
    });
    expect(page2.items).toHaveLength(15);
    expect(page2.nextCursor).toBeUndefined();

    // Update-only commits do NOT increment module_positions!
    const [beforePos] = await database
      .select({ next: modulePositions.next })
      .from(modulePositions)
      .where(eq(modulePositions.scope, "d1"));
    const inst = await registry.createInstallation({
      id: installationIdSchema.parse("hot-inst"),
      now: new Date("2026-11-28T00:00:00.000Z"),
      version: {
        artifactId: owners[0]?.artifactId as never,
        contentId: "c-00" as ContentId,
        moduleId: owners[0]?.id as never,
      },
    });
    const [afterInsertPos] = await database
      .select({ next: modulePositions.next })
      .from(modulePositions)
      .where(eq(modulePositions.scope, "d1"));
    expect(afterInsertPos?.next).toBe((beforePos?.next ?? 0) + 1);

    await registry.setInstallationLease({
      expectedGeneration: inst.generation,
      holder: "replica-a",
      installationId: inst.id,
      leaseExpiresAt: new Date("2026-11-28T01:00:00.000Z"),
      now: new Date("2026-11-28T00:01:00.000Z"),
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-hot"),
    });
    const [afterUpdatePos] = await database
      .select({ next: modulePositions.next })
      .from(modulePositions)
      .where(eq(modulePositions.scope, "d1"));
    expect(afterUpdatePos?.next).toBe(afterInsertPos?.next);

    // maintainPositions: false skips module_positions entirely
    const noPosStore = new SqliteModuleStore({
      database,
      maintainPositions: false,
      maxParameters: 99,
      scope: "no-pos",
    });
    await noPosStore.commit({ putModules: owners.slice(0, 12) });
    const noPosRows = await database
      .select()
      .from(modulePositions)
      .where(eq(modulePositions.scope, "no-pos"));
    expect(noPosRows).toEqual([]);
  });

  it("enforces generation CAS preconditions even on a non-transactional store", async () => {
    const inner = new MemoryModuleStore();
    const nonTxStore: ModuleStore = {
      commit: (write) => inner.commit(write),
      getInstallation: (id) => inner.getInstallation(id),
      getManifest: (id) => inner.getManifest(id),
      getModule: (id) => inner.getModule(id),
      listInstallations: (query) => inner.listInstallations(query),
      listManifests: (query) => inner.listManifests(query),
      listModules: (query) => inner.listModules(query),
    };
    const regA = new Modules({ store: nonTxStore });
    const regB = new Modules({ store: nonTxStore });
    const mod = {
      artifactId: "art-cas" as never,
      id: moduleIdSchema.parse("mod-cas"),
    };
    await regA.registerModule({ module: mod });
    const created = await regA.createInstallation({
      id: installationIdSchema.parse("inst-cas"),
      now: new Date(0),
      version: {
        artifactId: mod.artifactId,
        contentId: "c-cas" as ContentId,
        moduleId: mod.id,
      },
    });
    const outcomes = await Promise.allSettled([
      regA.beginInstallationTransition({
        expectedGeneration: created.generation,
        installationId: created.id,
        now: new Date(1),
        status: "starting",
      }),
      regB.beginInstallationTransition({
        expectedGeneration: created.generation,
        installationId: created.id,
        now: new Date(2),
        status: "starting",
      }),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((o) => o.status === "rejected");
    expect(
      rejected?.status === "rejected" ? rejected.reason : undefined
    ).toBeInstanceOf(ModuleStoreConflictError);
  });
});
