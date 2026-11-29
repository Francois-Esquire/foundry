import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  type ArtifactId,
  Artifacts,
  artifactIdSchema,
  type Content,
  type ContentId,
  digestTree,
  type EntryInputs,
  type FileInputs,
} from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { interceptCommits } from "@foundry/artifacts/testing";
import type { StorageNode } from "@foundry/core/storage";
import { digestJson } from "@foundry/lib/digest";
import {
  createPortableProcess,
  type OwnerLiveness,
  PORTABLE_OWNER_LIVENESS,
} from "@foundry/lib/process-identity";
import {
  type AccessRegistry,
  applyModuleSourceChanges,
  createModuleAccess,
  createModuleManagement,
  createModuleProjects,
  createModuleVersions,
  defineModule,
  defineModuleVersion,
  ensureInstallation,
  type Installation,
  type InstallationId,
  importModulePackage,
  installationIdSchema,
  installationSchema,
  isStrictModuleManifest,
  MODULE_CONTENT_MANIFEST_PATH,
  MODULE_MIME,
  MODULE_SETTING_HOST_POLICY,
  MODULE_SOURCE_LIMITS,
  type Module,
  type ModuleId,
  ModuleStoreConflictError,
  Modules,
  type ModuleUnit,
  moduleIdSchema,
  moduleSettingRequests,
  moduleSourceAdmissionProblem,
  moduleSourceChanges,
  PORTABLE_SCHEMA_DIALECT,
  parseModuleManifest,
  pruneRetainedManifests,
  type RuntimeInstanceId,
  requireModuleSettings,
  resolveModuleSettings,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import {
  createModuleCapabilityCatalog,
  createModuleGateway,
  createModuleGatewayRuntimeDispatcher,
  type ModuleCapabilityProvider,
  type ModuleGateway,
  type ModuleGatewayClose,
  ModuleGatewayContractError,
  type ModuleGatewayDispatchResult,
  type ModuleGatewayInvocationFrame,
  type ModuleGatewaySession,
  type ModuleTransport,
} from "@foundry/modules/gateway";
import {
  createModuleCheckouts,
  createModuleSelectedCheckouts,
  ModuleInstallationFilesError,
} from "@foundry/modules/node";
import {
  type CreateModuleProgramSupervisorOptions,
  createContainerModuleProgramRuntime,
  createModulePlatform,
  createModuleProgramSupervisor,
  createModuleRuntimeRecovery,
  decodeProcessHolder,
  encodeProcessHolder,
  type ModuleOwnershipPolicy,
  type ModuleProgramLaunch,
  type ModuleProgramRuntimeAdapter,
  ModuleProgramRuntimeError,
  type ModuleProgramRuntimeHandle,
  type ModuleProgramSupervisor,
  ModuleRuntimeCleanupError,
  resolveModuleOwnership,
  type WaitUntil,
} from "@foundry/modules/platform";
import { buildModuleSdkPack } from "@foundry/modules/sdk";
import type {
  ModuleStore,
  ModuleStoreWrite,
  StoredInstallation,
} from "@foundry/modules/store";
import { MemoryModuleStore } from "@foundry/modules/store/memory";
import {
  type ModuleDatabase,
  SqliteModuleStore,
} from "@foundry/modules/store/sqlite";
import { modules } from "@foundry/modules/store/tables";
import { upgradeModuleWorkspaceSource } from "@foundry/modules/template";
import {
  type Container,
  containerSpecSchema,
  createContainers,
} from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createCloudFakeDriver } from "@foundry/sandbox/testing";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createIdleTransport,
  createServiceSpies,
  createStubFiles,
  wrapContainerServices,
} from "./helpers/cloud-runtime";
import { failingArtifacts } from "./helpers/failing-artifacts";
import {
  RecordingTransport,
  runningInstallation,
  signalled,
  streamProvider,
  trackedSignal,
  unaryProvider,
} from "./helpers/gateway-host";
import {
  moduleFixture,
  PROGRAM_FILES,
  STRICT_MANIFEST,
  VALID_MANIFEST,
} from "./helpers/module-fixture";
import {
  contents,
  installationId as filesInstallation,
  installationHost,
  missing,
  mode,
  seedLegacy,
  temporaryDirectory,
  tree,
} from "./helpers/node-host";
import {
  API_DESTINATIONS,
  forecastInstallationId,
  gatedProvider,
  interruptInstallation,
  launch,
  NETWORKED,
  type PlatformHost,
  platformHost,
  settings,
  weatherProvider,
} from "./helpers/platform-host";
import {
  publishedModule,
  WEATHER,
  weatherRequest,
} from "./helpers/published-module";
import { faultySourceRegistry } from "./helpers/source-faulty-registry";
import {
  addBlob,
  alteredPackage,
  embeddingManifest,
  overridingArtifacts,
  packagedFixture,
} from "./helpers/source-fixtures";
import { libsqlDatabases } from "./helpers/sqlite";
import {
  composeReactWorkspace,
  DATABASE_INDEX_PATH,
  exchangeHeartbeats,
  fileOf,
  generationNineWorkspace,
  generationSixBunApiWorkspace,
  heartbeatTranscript,
  inlineProgramGateway,
  jsonOf,
  linesAround,
  NOTES_MIGRATION_PATH,
  replaceLines,
  SERVER_PATH,
  type WorkspaceFiles,
} from "./helpers/template-workspace";

const HOLDER_ISSUE = /holder/;

describe("gateway", () => {
  const NOTIFY = { alias: "notify", capability: "platform.notifications" };
  const READY = { kind: "ready", mode: "runtime", protocol: 1 } as const;
  const UNARY: ModuleGatewayInvocationFrame = {
    alias: "notify",
    id: "request-1",
    input: { title: "hello" },
    kind: "invoke",
    mode: "unary",
  };
  const STREAM: ModuleGatewayInvocationFrame = { ...UNARY, mode: "stream" };

  function constraintsThat(
    resolve: () => Promise<{ constraintsDigest: string }>
  ) {
    const asked = signalled();
    const resolveConstraints: ModuleCapabilityProvider["resolveConstraints"] =
      () => {
        asked.done();
        return resolve();
      };
    return { asked: asked.reached, resolveConstraints };
  }

  function recordingInvoke() {
    const invoked: unknown[] = [];
    return {
      invoke: (input: unknown) => {
        invoked.push(input);
        return Promise.resolve({ delivered: true });
      },
      invoked,
    };
  }

  function steps(invoked: unknown[] = []) {
    return streamProvider(
      "platform.notifications",
      async function* events(input) {
        invoked.push(input);
        await Promise.resolve();
        yield { step: 1 };
        yield { step: 2 };
      }
    );
  }

  async function streamed(result: Promise<ModuleGatewayDispatchResult>) {
    const settled = await result;
    if (settled.mode !== "stream") {
      throw new Error("expected a stream");
    }
    return settled.events[Symbol.asyncIterator]();
  }

  it("reserves a Runtime Instance while its handshake is in flight", async () => {
    const host = await runningInstallation([]);
    const gateway = createModuleGateway({ store: host.store });
    const first = new RecordingTransport();
    const pending = gateway.connect({
      capabilities: [],
      runtime: host.runtime,
      transport: first,
    });
    await first.next((frame) => frame.kind === "hello");

    await expect(
      gateway.connect({
        capabilities: [],
        runtime: host.runtime,
        transport: new RecordingTransport(),
      })
    ).rejects.toMatchObject({ code: "duplicate-request" });

    first.push(READY);
    const session = await pending;
    await session.close("done");
  });

  it("cancels an invocation whose Grant is revoked while its constraints resolve, before any provider effect", async () => {
    const host = await runningInstallation([NOTIFY]);
    const resolving = Promise.withResolvers<{ constraintsDigest: string }>();
    const constraints = constraintsThat(() => resolving.promise);
    const provider = recordingInvoke();
    const dispatcher = createModuleGatewayRuntimeDispatcher({
      providers: [
        unaryProvider("platform.notifications", provider.invoke, constraints),
      ],
      store: host.store,
    });

    const dispatch = dispatcher.dispatch({
      capabilities: host.capabilities,
      request: UNARY,
      runtime: host.runtime,
      signal: new AbortController().signal,
    });
    await constraints.asked;
    await host.revoke("platform.notifications");
    resolving.resolve({ constraintsDigest: "digest" });

    await expect(dispatch).rejects.toMatchObject({ code: "cancelled" });
    expect(provider.invoked).toEqual([]);
  });

  it("releases an admission whose constraints never resolve once the caller aborts", async () => {
    const host = await runningInstallation([NOTIFY]);
    const constraints = constraintsThat(() => new Promise(() => undefined));
    const provider = recordingInvoke();
    const dispatcher = createModuleGatewayRuntimeDispatcher({
      providers: [
        unaryProvider("platform.notifications", provider.invoke, constraints),
      ],
      store: host.store,
    });
    const caller = trackedSignal();

    const dispatch = dispatcher.dispatch({
      capabilities: host.capabilities,
      request: UNARY,
      runtime: host.runtime,
      signal: caller.signal,
    });
    await constraints.asked;
    expect(caller.listeners(), "listening while admitted").toBe(1);
    caller.abort();

    await expect(dispatch).rejects.toMatchObject({ code: "cancelled" });
    expect(caller.listeners(), "listener released").toBe(0);
    expect(provider.invoked).toEqual([]);
  });

  it("releases an admission whose constraints never resolve once the host revokes it", async () => {
    const host = await runningInstallation([NOTIFY]);
    const constraints = constraintsThat(() => new Promise(() => undefined));
    const provider = recordingInvoke();
    const dispatcher = createModuleGatewayRuntimeDispatcher({
      providers: [
        unaryProvider("platform.notifications", provider.invoke, constraints),
      ],
      store: host.store,
    });
    const caller = trackedSignal();

    const dispatch = dispatcher.dispatch({
      capabilities: host.capabilities,
      request: UNARY,
      runtime: host.runtime,
      signal: caller.signal,
    });
    await constraints.asked;
    dispatcher.revoke({
      capability: "platform.other",
      installationId: host.runtime.installationId,
      reason: "Another Grant was revoked",
    });
    dispatcher.revoke({
      capability: "platform.notifications",
      installationId: host.runtime.installationId,
      reason: "Module Grant was revoked",
    });

    await expect(dispatch).rejects.toMatchObject({ code: "cancelled" });
    expect(caller.listeners()).toBe(0);
    expect(provider.invoked).toEqual([]);
  });

  it("reports cancellation when it wins before the provider returns", async () => {
    const host = await runningInstallation([NOTIFY]);
    const controller = new AbortController();
    const started = signalled();
    const finish = Promise.withResolvers<unknown>();
    const dispatcher = createModuleGatewayRuntimeDispatcher({
      providers: [
        unaryProvider("platform.notifications", () => {
          started.done();
          return finish.promise;
        }),
      ],
      store: host.store,
    });

    const dispatch = dispatcher.dispatch({
      capabilities: host.capabilities,
      request: UNARY,
      runtime: host.runtime,
      signal: controller.signal,
    });
    await started.reached;
    controller.abort();
    finish.resolve({ delivered: true });

    await expect(dispatch).rejects.toMatchObject({ code: "cancelled" });
  });

  it("stops a stream that is cancelled or revoked between events", async () => {
    for (const end of ["abort", "revoke"] as const) {
      const host = await runningInstallation([NOTIFY]);
      const controller = new AbortController();
      const dispatcher = createModuleGatewayRuntimeDispatcher({
        providers: [steps()],
        store: host.store,
      });
      const events = await streamed(
        dispatcher.dispatch({
          capabilities: host.capabilities,
          request: STREAM,
          runtime: host.runtime,
          signal: controller.signal,
        })
      );
      expect(await events.next(), end).toEqual({
        done: false,
        value: { step: 1 },
      });
      if (end === "abort") {
        controller.abort();
      } else {
        await host.revoke("platform.notifications");
      }
      await expect(events.next(), end).rejects.toMatchObject({
        code: "cancelled",
      });
    }
  });

  it("settles and releases a stream cancelled before anyone reads it", async () => {
    const host = await runningInstallation([NOTIFY]);
    const caller = trackedSignal();
    const statuses: string[] = [];
    const invoked: unknown[] = [];
    const dispatcher = createModuleGatewayRuntimeDispatcher({
      observe: (record) => statuses.push(record.status),
      providers: [steps(invoked)],
      store: host.store,
    });

    const events = await streamed(
      dispatcher.dispatch({
        capabilities: host.capabilities,
        request: STREAM,
        runtime: host.runtime,
        signal: caller.signal,
      })
    );
    expect(statuses, "running").toEqual(["running"]);
    caller.abort();

    expect(statuses, "cancelled unread").toEqual(["running", "cancelled"]);
    expect(caller.listeners(), "released").toBe(0);
    await expect(events.next()).rejects.toMatchObject({ code: "cancelled" });
    expect(statuses, "settled once").toEqual(["running", "cancelled"]);
    expect(invoked, "provider never ran").toEqual([]);
  });

  it("records a read stream once, as complete, and releases the caller", async () => {
    const host = await runningInstallation([NOTIFY]);
    const caller = trackedSignal();
    const statuses: string[] = [];
    const dispatcher = createModuleGatewayRuntimeDispatcher({
      observe: (record) => statuses.push(record.status),
      providers: [steps()],
      store: host.store,
    });

    const settled = await dispatcher.dispatch({
      capabilities: host.capabilities,
      request: STREAM,
      runtime: host.runtime,
      signal: caller.signal,
    });
    if (settled.mode !== "stream") {
      throw new Error("expected a stream");
    }
    const events: unknown[] = [];
    for await (const event of settled.events) {
      events.push(event);
    }
    caller.abort();

    expect(events).toEqual([{ step: 1 }, { step: 2 }]);
    expect(statuses).toEqual(["running", "complete"]);
    expect(caller.listeners()).toBe(0);
  });

  it("keeps dispatching when the invocation observer throws", async () => {
    const host = await runningInstallation([NOTIFY]);
    const logged: unknown[] = [];
    const error = vi
      .spyOn(console, "error")
      .mockImplementation((...args) => logged.push(args[0]));
    try {
      const dispatcher = createModuleGatewayRuntimeDispatcher({
        observe: () => {
          throw new Error("observer broke");
        },
        providers: [
          unaryProvider("platform.notifications", () =>
            Promise.resolve({ delivered: true })
          ),
        ],
        store: host.store,
      });
      await expect(
        dispatcher.dispatch({
          capabilities: host.capabilities,
          request: UNARY,
          runtime: host.runtime,
          signal: new AbortController().signal,
        })
      ).resolves.toEqual({ mode: "unary", output: { delivered: true } });
      expect(logged).toEqual(["[modules] invocation observer failed:"]);
    } finally {
      error.mockRestore();
    }
  });

  it("refuses two providers for one capability version", async () => {
    const host = await runningInstallation([]);
    const provider = unaryProvider("platform.notifications", () =>
      Promise.resolve({})
    );
    expect(() =>
      createModuleGatewayRuntimeDispatcher({
        providers: [provider, provider],
        store: host.store,
      })
    ).toThrow(ModuleGatewayContractError);
  });

  it("settles a session even when closing its transport fails", async () => {
    const host = await runningInstallation([]);
    const gateway = createModuleGateway({ store: host.store });
    const cases = [
      [new Error("socket broke"), { message: "socket broke" }],
      ["not an error", { code: "transport-closed" }],
    ] as const;
    for (const [closeFailure, rejection] of cases) {
      const transport = new RecordingTransport({ closeFailure });
      transport.push(READY);
      const session = await gateway.connect({
        capabilities: [],
        runtime: host.runtime,
        transport,
      });
      await expect(session.close("done")).rejects.toMatchObject(rejection);
      expect(await session.closed).toEqual({
        code: "requested",
        reason: "done",
      });
    }
  });
});

describe("registry", () => {
  const WEATHER_READ = "host.weather.read";
  const NEWS_READ = "host.news.read";
  const OBJECT = { $schema: PORTABLE_SCHEMA_DIALECT, type: "object" } as const;

  function provider(capability: string): ModuleCapabilityProvider {
    return {
      registration: {
        descriptor: {
          capability,
          documentation: "Reads.",
          input: OBJECT,
          output: OBJECT,
          version: 1,
        },
        input: { description: OBJECT, parse: (value: unknown) => value },
        invoke: () => Promise.resolve({}),
        mode: "unary",
        output: { description: OBJECT, parse: (value: unknown) => value },
      },
      resolveConstraints: ({ releaseConstraints }) =>
        Promise.resolve({
          constraintsDigest: `digest:${JSON.stringify(releaseConstraints)}`,
        }),
    };
  }

  const providers = [provider(WEATHER_READ), provider(NEWS_READ)];

  function manifest(capabilities: readonly string[]) {
    return JSON.stringify({
      capabilities: capabilities.map((capability) => ({
        alias: capability.split(".")[1],
        capability,
        reason: "Reads",
        required: false,
        version: 1,
      })),
      compatibility: { gateway: "1", runtime: "bun@1" },
      format: "foundry.module-manifest/1",
      program: { entry: "outputs/packages/server/dist/index.js" },
      views: { home: { path: "/" } },
    });
  }

  async function project(artifacts: Artifacts, registry: Modules) {
    const projects = createModuleProjects({ artifacts, store: registry });
    const moduleId = moduleIdSchema.parse("forecast");
    const created = await projects.create({
      id: moduleId,
      name: "Forecast",
      source: { "foundry.module.json": manifest([WEATHER_READ, NEWS_READ]) },
    });
    const saved = await projects.workspaceSource({ moduleId });
    const { version } = await projects.publish({
      catalog: createModuleCapabilityCatalog({
        generation: 1,
        registrations: providers.map((item) => item.registration),
      }),
      expected: saved.binding,
      moduleId,
      outputs: { "packages/server/dist/index.js": new Uint8Array([1]) },
      source: saved.source,
      tag: "1.0.0",
    });
    return { created, moduleId, version };
  }

  async function granted(store?: ModuleStore) {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const registry = new Modules(store === undefined ? {} : { store });
    const { version } = await project(artifacts, registry);
    const installation = await ensureInstallation({
      installationId: installationIdSchema.parse("forecast-installation"),
      now: 0,
      store: registry,
      version,
    });
    const access = createModuleAccess({ providers, store: registry });
    for (const capability of [WEATHER_READ, NEWS_READ]) {
      await access.approve({ capability, installation, version });
    }
    return { installation, registry, version };
  }

  function cancellations(fail?: string) {
    const seen: string[] = [];
    return {
      revoke: ({ capability }: { readonly capability: string }) => {
        seen.push(capability);
        if (capability === fail) {
          throw new Error("cancellation failed");
        }
      },
      seen,
    };
  }

  function failingAfterRevoke(registry: Modules): AccessRegistry {
    return {
      authorization: registry.authorization,
      getGatewayContext: (id) => registry.getGatewayContext(id),
      transaction: (work) =>
        registry.transaction((inner, effects) =>
          work(
            {
              authorization: new Proxy(inner.authorization, {
                get(target, property) {
                  if (property === "revoke") {
                    return async (
                      ...args: Parameters<typeof target.revoke>
                    ) => {
                      await target.revoke(...args);
                      throw new Error(
                        "Failed after the write, before the commit"
                      );
                    };
                  }
                  const value: unknown = Reflect.get(target, property);
                  return typeof value === "function"
                    ? value.bind(target)
                    : value;
                },
              }),
              getGatewayContext: (id) => inner.getGatewayContext(id),
            },
            effects
          )
        ),
    };
  }

  async function registeredModule() {
    const { artifact, content } = await moduleFixture();
    const module = defineModule({
      artifact,
      id: moduleIdSchema.parse("notes"),
    });
    const version = defineModuleVersion({
      artifact,
      content,
      manifest: VALID_MANIFEST,
      module,
    });
    const registry = new Modules();
    await registry.registerModule({ module });
    return { module, registry, version };
  }

  describe("registry and access", () => {
    it("reads each input field by name, an own property or one inherited, in every command", async () => {
      const { registry, version } = await registeredModule();
      const inherited = <T extends object>(fields: T): T =>
        Object.create(fields) as T;
      const id = installationIdSchema.parse("notes-1");
      expect(
        await registry.createInstallation(
          inherited({ id, now: 1, version: inherited({ ...version }) })
        )
      ).toMatchObject({ id, moduleId: version.moduleId });
      await registry.deleteInstallation(
        inherited({ expectedGeneration: 0, installationId: id })
      );
      await registry.deleteModule(inherited({ moduleId: version.moduleId }));
      expect(await registry.getModule(version.moduleId)).toBeNull();
    });

    it("reads each value nested in a retained manifest once, and keeps what that read gave", async () => {
      const { module, registry, version } = await registeredModule();
      let reads = 0;
      const retained = {
        ...structuredClone(version.manifest),
        get views() {
          reads += 1;
          return reads === 1
            ? structuredClone(version.manifest.views)
            : Object.create({ inherited: "lost" });
        },
      };
      await registry.retainManifest({
        contentId: version.contentId,
        manifest: retained,
        module,
      });
      expect(reads).toBe(1);
      expect(await registry.getRetainedManifest(version.contentId)).toEqual(
        version.manifest
      );
    });

    it("takes a retained manifest when the command is called, though it waits its turn", async () => {
      const { module, registry, version } = await registeredModule();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holding = registry.transaction(async () => {
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
      const changing = structuredClone(version.manifest) as {
        views: Record<string, unknown>;
      };
      const retaining = registry.retainManifest({
        contentId: version.contentId,
        manifest: changing as unknown as typeof version.manifest,
        module,
      });
      changing.views = { changed: { path: "/changed" } };
      release.resolve();
      await Promise.all([holding, retaining]);
      expect(await registry.getRetainedManifest(version.contentId)).toEqual(
        version.manifest
      );
    });

    it("lists through a store's own paging when it has it, never draining its plain lists", async () => {
      const inner = new MemoryModuleStore();
      const drained = () =>
        Promise.reject(new Error("the plain list must not be drained"));
      const paging: ModuleStore = {
        commit: (write) => inner.commit(write),
        getInstallation: (id) => inner.getInstallation(id),
        getManifest: (contentId) => inner.getManifest(contentId),
        getModule: (id) => inner.getModule(id),
        listInstallations: (query) =>
          query.limit === 1 ? inner.listInstallations(query) : drained(),
        listInstallationsPage: (query) => inner.listInstallationsPage(query),
        listManifests: (query) => inner.listManifests(query),
        listModules: (query) =>
          query.limit === 1 ? inner.listModules(query) : drained(),
        listModulesPage: (query) => inner.listModulesPage(query),
      };
      const registry = new Modules({ store: paging });
      const alpha = await moduleFixture();
      const beta = await moduleFixture();
      const a = defineModule({
        artifact: alpha.artifact,
        id: moduleIdSchema.parse("alpha"),
      });
      await registry.registerModule({
        module: defineModule({
          artifact: beta.artifact,
          id: moduleIdSchema.parse("beta"),
        }),
      });
      await registry.registerModule({ module: a });
      await registry.createInstallation({
        id: installationIdSchema.parse("inst-1"),
        now: 0,
        version: defineModuleVersion({
          artifact: alpha.artifact,
          content: alpha.content,
          manifest: VALID_MANIFEST,
          module: a,
        }),
      });
      expect(await registry.listModules({ limit: 1 })).toEqual({
        items: [a],
        nextCursor: a.id,
        total: 2,
      });
      expect(
        (
          await registry.listInstallations({ limit: 1, moduleId: a.id })
        ).items.map((item) => item.id)
      ).toEqual(["inst-1"]);
    });

    it.each(["revoke", "carryOver"] as const)(
      "a %s that rolls back cancels nothing",
      async (operation) => {
        const { installation, registry } = await granted();
        const invocations = cancellations();
        const access = createModuleAccess({
          invocations,
          providers,
          store: failingAfterRevoke(registry),
        });
        await expect(
          operation === "revoke"
            ? access.revoke({
                capability: WEATHER_READ,
                installationId: installation.id,
              })
            : access.carryOver({
                expectedGeneration: installation.generation,
                installationId: installation.id,
                requests: [],
              })
        ).rejects.toThrow("Failed after the write, before the commit");
        expect(
          (await registry.getGatewayContext(installation.id))?.grants
        ).toHaveLength(2);
        expect(invocations.seen).toEqual([]);
      }
    );

    it("cancels every Grant a carry-over dropped, in capability order, though one cancellation fails", async () => {
      const { installation, registry } = await granted();
      const invocations = cancellations(NEWS_READ);
      const access = createModuleAccess({
        invocations,
        providers,
        store: registry,
      });
      await expect(
        access.carryOver({
          expectedGeneration: installation.generation,
          installationId: installation.id,
          requests: [],
        })
      ).rejects.toThrow("cancellation failed");
      expect(
        (await registry.getGatewayContext(installation.id))?.grants
      ).toEqual([]);
      expect(invocations.seen).toEqual([NEWS_READ, WEATHER_READ]);
    });

    it.each(["revoke", "carryOver"] as const)(
      "a %s cancels once its store transaction has committed, and never before",
      async (operation) => {
        const memory = new MemoryModuleStore();
        let committed = false;
        const watched: ModuleStore = {
          commit: (write) => memory.commit(write),
          getInstallation: (id) => memory.getInstallation(id),
          getManifest: (contentId) => memory.getManifest(contentId),
          getModule: (id) => memory.getModule(id),
          listInstallations: (query) => memory.listInstallations(query),
          listManifests: (query) => memory.listManifests(query),
          listModules: (query) => memory.listModules(query),
          async transaction(work) {
            committed = false;
            const result = await memory.transaction(work);
            committed = true;
            return result;
          },
        };
        const { installation, registry } = await granted(watched);
        const afterCommit: boolean[] = [];
        const access = createModuleAccess({
          invocations: {
            revoke: () => {
              afterCommit.push(committed);
            },
          },
          providers,
          store: registry,
        });
        await (operation === "revoke"
          ? access.revoke({
              capability: WEATHER_READ,
              installationId: installation.id,
            })
          : access.carryOver({
              expectedGeneration: installation.generation,
              installationId: installation.id,
              requests: [],
            }));
        expect(afterCommit).toEqual(
          operation === "revoke" ? [true] : [true, true]
        );
      }
    );
  });

  describe("Module retirement", () => {
    it("deletes every Installation across pages of the registry before archiving", async () => {
      const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
      const registry = new Modules();
      const { created, moduleId, version } = await project(artifacts, registry);
      for (const name of ["a", "b", "c"]) {
        await registry.createInstallation({
          id: installationIdSchema.parse(name),
          now: 0,
          version,
        });
      }
      const onePerPage = new Proxy(registry, {
        get(inner, property) {
          if (property === "listInstallations") {
            return (input: Parameters<Modules["listInstallations"]>[0]) =>
              inner.listInstallations({ ...input, limit: 1 });
          }
          const value: unknown = Reflect.get(inner, property);
          return typeof value === "function" ? value.bind(inner) : value;
        },
      });
      const deleted: string[] = [];
      const management = createModuleManagement({
        artifacts,
        programs: {
          delete: async (input) => {
            deleted.push(input.installationId);
            await registry.deleteInstallation(input);
          },
          selectVersion: () => Promise.reject(new Error("unused")),
        },
        store: onePerPage,
      });
      await management.deleteModule({ moduleId });
      expect(deleted).toEqual(["a", "b", "c"]);
      expect(await registry.getModule(moduleId)).toBeNull();
      expect((await artifacts.get(created.artifactId))?.status).toBe(
        "archived"
      );
    });

    async function retiring(failCommits: { fail: boolean }) {
      const artifacts = new Artifacts({
        store: interceptCommits(new MemoryArtifactStore(), (write, commit) =>
          failCommits.fail
            ? Promise.reject(new Error("simulated Artifact commit failure"))
            : commit(write)
        ),
      });
      const registry = new Modules();
      const { created, moduleId } = await project(artifacts, registry);
      return { artifacts, created, moduleId, registry };
    }

    const programs = {
      delete: () => Promise.resolve(),
      selectVersion: () => Promise.reject(new Error("unused")),
    };

    it("archives before retiring: a failed Artifact write leaves the Module registered, and a retry completes", async () => {
      const control = { fail: false };
      const { artifacts, created, moduleId, registry } =
        await retiring(control);
      const management = createModuleManagement({
        artifacts,
        programs,
        store: registry,
      });
      control.fail = true;
      await expect(management.deleteModule({ moduleId })).rejects.toThrow(
        "simulated Artifact commit failure"
      );
      expect(await registry.getModule(moduleId)).toEqual(created.module);
      expect((await artifacts.get(created.artifactId))?.status).not.toBe(
        "archived"
      );
      control.fail = false;
      await management.deleteModule({ moduleId });
      expect(await registry.getModule(moduleId)).toBeNull();
      expect((await artifacts.get(created.artifactId))?.status).toBe(
        "archived"
      );
    });

    it("archives again harmlessly when the registry step failed, and a retry completes", async () => {
      const control = { fail: false };
      const { artifacts, created, moduleId, registry } =
        await retiring(control);
      let failRetire = true;
      const retireFailingOnce = (target: Modules): Modules =>
        new Proxy(target, {
          get(inner, property) {
            if (property === "deleteModule" && failRetire) {
              return () => {
                failRetire = false;
                return Promise.reject(new Error("registry unavailable"));
              };
            }
            if (property === "transaction") {
              return (work: Parameters<Modules["transaction"]>[0]) =>
                inner.transaction((bound, effects) =>
                  work(retireFailingOnce(bound), effects)
                );
            }
            const value: unknown = Reflect.get(inner, property);
            return typeof value === "function" ? value.bind(inner) : value;
          },
        });
      const management = createModuleManagement({
        artifacts,
        programs,
        store: retireFailingOnce(registry),
      });
      await expect(management.deleteModule({ moduleId })).rejects.toThrow(
        "registry unavailable"
      );
      expect(await registry.getModule(moduleId)).toEqual(created.module);
      const archived = await artifacts.get(created.artifactId);
      expect(archived?.status).toBe("archived");
      await management.deleteModule({ moduleId });
      expect(await registry.getModule(moduleId)).toBeNull();
      expect(await artifacts.get(created.artifactId)).toMatchObject({
        archivedAt: archived?.archivedAt,
        status: "archived",
      });
    });

    it("selects through the supervisor without Grant carry-over when the registry's commits are the host's", async () => {
      const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
      const registry = new Modules();
      const { moduleId, version } = await project(artifacts, registry);
      const selections: unknown[] = [];
      await registry.transaction(async (bound) => {
        const management = createModuleManagement({
          artifacts,
          programs: {
            delete: () => Promise.resolve(),
            selectVersion: (input) => {
              selections.push(input);
              return Promise.reject(new Error("recorded"));
            },
          },
          store: bound as never,
        });
        await expect(
          management.selectVersion({
            contentId: version.contentId,
            expectedGeneration: 0,
            installationId: installationIdSchema.parse("x"),
          })
        ).rejects.toThrow("recorded");
      });
      expect(selections).toEqual([
        {
          contentId: version.contentId,
          expectedGeneration: 0,
          installationId: "x",
        },
      ]);
      expect(moduleId satisfies ModuleId).toBe("forecast");
    });
  });
});

describe("node", () => {
  const PROGRAM_OUTPUTS: EntryInputs = {
    "outputs/empty": { type: "directory" },
    "outputs/packages/app/dist/index.html": { bytes: "<main></main>" },
    "outputs/program/server.js": { bytes: "export const server = 1;" },
    [MODULE_CONTENT_MANIFEST_PATH]: { bytes: JSON.stringify(VALID_MANIFEST) },
    "source/src/index.ts": { bytes: "export {};" },
  };

  async function programCheckouts() {
    const root = path.join(
      await temporaryDirectory("foundry-module-checkouts-"),
      "checkouts"
    );
    const { system, content } = await moduleFixture({ files: PROGRAM_OUTPUTS });
    const version = {
      contentId: content.id,
      digest: content.digest,
      moduleId: moduleIdSchema.parse("checkouts"),
    };
    return {
      checkouts: createModuleCheckouts({ artifacts: system, root }),
      content,
      root,
      version,
    };
  }

  async function selectedCheckouts() {
    const root = await temporaryDirectory("foundry-selected-");
    const module = await publishedModule();
    const folder = path.join(root, module.moduleId);
    return {
      checkout: path.join(folder, "artifact"),
      checkouts: createModuleSelectedCheckouts({
        artifacts: module.artifacts,
        checkoutPath: (moduleId) => path.join(root, moduleId, "artifact"),
      }),
      folder,
      publish: module.publish,
      server: (checkout: string) =>
        readFile(
          path.join(checkout, "outputs/packages/server/dist/index.js"),
          "utf8"
        ),
    };
  }

  it("fills only the outputs tree, empty directories included, read-only", async () => {
    const { checkouts, content, root, version } = await programCheckouts();
    const { hostPath } = await checkouts.ensure({ version });
    expect(hostPath).toBe(path.join(root, content.digest));
    expect(await tree(hostPath)).toEqual([
      "outputs/",
      "outputs/empty/",
      "outputs/packages/",
      "outputs/packages/app/",
      "outputs/packages/app/dist/",
      "outputs/packages/app/dist/index.html",
      "outputs/program/",
      "outputs/program/server.js",
    ]);
    expect(await mode(path.join(hostPath, "outputs/program/server.js"))).toBe(
      0o444
    );
  });

  it("moves a damaged checkout aside and refills it, whatever the damage", async () => {
    const damages: [string, (hostPath: string) => Promise<unknown>][] = [
      [
        "changed bytes",
        async (hostPath) => {
          const target = path.join(hostPath, "outputs/program/server.js");
          await chmod(target, 0o644);
          await writeFile(target, "tampered");
        },
      ],
      [
        "an extra file",
        (hostPath) =>
          writeFile(path.join(hostPath, "outputs/injected.js"), "extra"),
      ],
      [
        "a missing file",
        (hostPath) => rm(path.join(hostPath, "outputs/program/server.js")),
      ],
      [
        "a missing empty directory",
        (hostPath) =>
          rm(path.join(hostPath, "outputs/empty"), { recursive: true }),
      ],
      [
        "an extra empty directory",
        (hostPath) => mkdir(path.join(hostPath, "outputs/extra")),
      ],
      [
        "a link in place of a file",
        async (hostPath) => {
          const target = path.join(hostPath, "outputs/program/server.js");
          await rm(target);
          await symlink("/etc/hosts", target);
        },
      ],
    ];
    for (const [damage, corrupt] of damages) {
      const { checkouts, content, root, version } = await programCheckouts();
      const { hostPath } = await checkouts.ensure({ version });
      await corrupt(hostPath);

      await expect(checkouts.ensure({ version }), damage).resolves.toEqual({
        hostPath,
      });
      expect(
        await readFile(
          path.join(hostPath, "outputs/program/server.js"),
          "utf8"
        ),
        damage
      ).toBe("export const server = 1;");
      const refilled = await tree(hostPath);
      expect(refilled, damage).not.toContain("outputs/injected.js");
      expect(refilled, damage).not.toContain("outputs/extra/");
      expect(refilled, damage).toContain("outputs/empty/");
      const entries = await readdir(root);
      expect(entries, damage).toContain(content.digest);
      expect(
        entries.filter((entry) => entry.startsWith(".corrupt-")),
        damage
      ).toHaveLength(1);
    }
  });

  it("puts the previous selected files back when the record fails", async () => {
    const { checkout, checkouts, folder, publish, server } =
      await selectedCheckouts();
    const v1 = await publish("1.0.0");
    const v2 = await publish("2.0.0");
    await checkouts.select(v1, () => Promise.resolve());
    await expect(
      checkouts.select(v2, () => Promise.reject(new Error("record failed")))
    ).rejects.toThrow("record failed");
    expect(await server(checkout)).toBe('export const tag = "1.0.0";');
    expect(
      (await readdir(folder)).filter((name) => name.startsWith("."))
    ).toEqual([]);
  });

  it("re-projects an interrupted swap, a different selection, and tampered files", async () => {
    const { checkout, checkouts, folder, publish, server } =
      await selectedCheckouts();
    const v1 = await publish("1.0.0");
    const v2 = await publish("2.0.0");
    await checkouts.ensure({ version: v1 });

    await rename(checkout, path.join(folder, ".artifact-aside"));
    await mkdir(path.join(folder, ".artifact-staging"));
    expect((await checkouts.ensure({ version: v1 })).hostPath).toBe(checkout);
    expect(await server(checkout)).toBe('export const tag = "1.0.0";');
    expect(
      (await readdir(folder)).filter((name) => name.startsWith("."))
    ).toEqual([]);

    await checkouts.select(v2, () => Promise.resolve());
    await checkouts.ensure({ version: v1 });
    expect(await server(checkout)).toBe('export const tag = "1.0.0";');

    const target = path.join(checkout, "outputs/packages/server/dist/index.js");
    await chmod(target, 0o644);
    await writeFile(target, "tampered");
    await checkouts.ensure({ version: v1 });
    expect(await server(checkout)).toBe('export const tag = "1.0.0";');
  });

  it("refuses a selected Version whose Content does not match and creates no folder", async () => {
    const { checkouts, folder, publish } = await selectedCheckouts();
    const v1 = await publish("1.0.0");
    await expect(
      checkouts.select({ ...v1, digest: "0".repeat(64) }, () =>
        Promise.resolve()
      )
    ).rejects.toThrow("does not match");
    expect(await missing(folder)).toBe(true);
  });

  it("removes an emptied legacy Installation directory but never the legacy root", async () => {
    const host = await installationHost();
    await seedLegacy(host.live);
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    expect(await missing(host.legacy)).toBe(true);
    expect((await stat(host.legacyRoot)).isDirectory()).toBe(true);
  });

  it("finishes an interrupted legacy move without touching what already arrived", async () => {
    const host = await installationHost();
    const entries = await seedLegacy(host.live);
    await mkdir(host.directory, { recursive: true });
    await rm(path.join(host.live, "data.sqlite"));
    await writeFile(host.database, "main");

    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    expect(await contents(host.directory)).toEqual(entries);
  });

  it("never overwrites an occupied legacy destination and keeps the legacy source", async () => {
    const host = await installationHost();
    await seedLegacy(host.live);
    await mkdir(host.directory, { recursive: true });
    await writeFile(host.database, "newer");

    await expect(
      host.files.prepare({
        installationId: filesInstallation,
        persistence: "installation",
      })
    ).rejects.toThrow("both copies were left untouched");
    expect(await readFile(host.database, "utf8")).toBe("newer");
    expect(await readFile(path.join(host.live, "data.sqlite"), "utf8")).toBe(
      "main"
    );
    await expect(host.files.backup(filesInstallation)).rejects.toBeInstanceOf(
      ModuleInstallationFilesError
    );
  });

  it("marks an empty database backup and restores it by removing the database and stale sidecars", async () => {
    const host = await installationHost();
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await host.files.backup(filesInstallation);
    expect(await readdir(host.backups)).toEqual([".data.sqlite.backup-empty"]);
    await host.files.discardBackup(filesInstallation);

    await writeFile(host.database, "");
    await host.files.backup(filesInstallation);
    expect(await readdir(host.backups)).toEqual([".data.sqlite.backup-empty"]);

    await writeFile(host.database, "failed first migration");
    await writeFile(`${host.database}-wal`, "failed frames");
    await writeFile(`${host.database}-shm`, "failed index");
    expect(await host.files.restoreBackup(filesInstallation)).toBe(true);
    expect(await readdir(host.directory)).toEqual([]);
  });

  it("restores the database without the failed version's sidecars", async () => {
    const host = await installationHost();
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await writeFile(host.database, "before");
    await host.files.backup(filesInstallation);
    await writeFile(host.database, "half migrated");
    await writeFile(`${host.database}-wal`, "failed version frames");
    await writeFile(`${host.database}-shm`, "failed version index");

    expect(await host.files.restoreBackup(filesInstallation)).toBe(true);
    expect(await contents(host.directory)).toEqual({ "data.sqlite": "before" });
    expect(await contents(host.backups)).toEqual({
      "data.sqlite.bak": "before",
    });
  });

  it("restores the database writable by its owner whatever the umask", async () => {
    const host = await installationHost();
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await writeFile(host.database, "before");
    await host.files.backup(filesInstallation);
    await writeFile(host.database, "half migrated");

    const previous = process.umask(0o277);
    try {
      expect(await host.files.restoreBackup(filesInstallation)).toBe(true);
    } finally {
      process.umask(previous);
    }
    expect(await readFile(host.database, "utf8")).toBe("before");
    expect(await mode(host.database)).toBe(0o600);
  });

  it("leaves no partial backup when the host snapshot fails", async () => {
    const host = await installationHost();
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await writeFile(host.database, "later");
    host.driver.failNext("injected snapshot failure");

    await expect(host.files.backup(filesInstallation)).rejects.toThrow(
      "injected snapshot failure"
    );
    expect(await contents(host.directory)).toEqual({ "data.sqlite": "later" });
    expect(await readdir(host.backups)).toEqual([]);
  });

  it("restores only the regular file the host wrote, never an entry the Program placed", async () => {
    const host = await installationHost();
    const outside = path.join(host.base, "outside.txt");
    await writeFile(outside, "host only");
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await writeFile(host.database, "program data");
    await symlink(outside, path.join(host.directory, "data.sqlite.bak"));
    await writeFile(path.join(host.directory, ".data.sqlite.backup-empty"), "");

    expect(await host.files.restoreBackup(filesInstallation)).toBe(false);
    expect(await readFile(host.database, "utf8")).toBe("program data");

    await host.files.backup(filesInstallation);
    expect(
      await readFile(path.join(host.backups, "data.sqlite.bak"), "utf8")
    ).toBe("program data");
    await host.files.discardBackup(filesInstallation);

    await symlink(outside, path.join(host.backups, "data.sqlite.bak"));
    await expect(
      host.files.restoreBackup(filesInstallation)
    ).rejects.toBeInstanceOf(ModuleInstallationFilesError);
    await rm(path.join(host.backups, "data.sqlite.bak"));
    await mkdir(path.join(host.backups, "data.sqlite.bak"));
    await expect(
      host.files.restoreBackup(filesInstallation)
    ).rejects.toBeInstanceOf(ModuleInstallationFilesError);
    expect(await readFile(host.database, "utf8")).toBe("program data");
    expect(await readFile(outside, "utf8")).toBe("host only");
    expect(
      (await readdir(host.directory)).filter((name) =>
        name.endsWith(".restore")
      )
    ).toEqual([]);
  });

  it("honors the empty-backup marker by its presence alone, whatever kind of entry it is", async () => {
    for (const place of [
      (marker: string) => mkdir(marker),
      (marker: string) => symlink("missing-target", marker),
    ]) {
      const host = await installationHost();
      await host.files.prepare({
        installationId: filesInstallation,
        persistence: "installation",
      });
      await writeFile(host.database, "program data");
      await mkdir(host.backups, { recursive: true });
      await place(path.join(host.backups, ".data.sqlite.backup-empty"));

      expect(await host.files.restoreBackup(filesInstallation)).toBe(true);
      expect(await readdir(host.directory)).toEqual([]);
    }
  });

  it("refuses to snapshot a database or sidecar that is not a regular file", async () => {
    const host = await installationHost();
    const outside = path.join(host.base, "outside-wal");
    await writeFile(outside, "host only");
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await writeFile(host.database, "before");
    await symlink(outside, `${host.database}-wal`);

    await expect(host.files.backup(filesInstallation)).rejects.toBeInstanceOf(
      ModuleInstallationFilesError
    );
    expect(await readdir(host.backups)).toEqual([]);
    expect(await readFile(outside, "utf8")).toBe("host only");

    await rm(`${host.database}-wal`);
    await rm(host.database);
    await mkdir(host.database);
    await expect(host.files.backup(filesInstallation)).rejects.toThrow(
      "not a real file"
    );
    expect(await readdir(host.backups)).toEqual([]);
  });

  it("refuses links in place of its directories and never follows them", async () => {
    const host = await installationHost();
    const outside = path.join(host.base, "outside");
    await mkdir(path.join(outside, filesInstallation), { recursive: true });
    await writeFile(path.join(outside, "host.txt"), "host only");
    await mkdir(path.join(host.root, ".ephemeral"), { recursive: true });
    await symlink(outside, host.ephemeral);

    await expect(
      host.files.prepare({
        installationId: filesInstallation,
        persistence: "none",
      })
    ).rejects.toBeInstanceOf(ModuleInstallationFilesError);
    await expect(host.files.release(filesInstallation)).rejects.toBeInstanceOf(
      ModuleInstallationFilesError
    );
    await expect(host.files.delete(filesInstallation)).rejects.toBeInstanceOf(
      ModuleInstallationFilesError
    );
    await rm(path.join(host.root, ".ephemeral"), { recursive: true });

    await symlink(outside, path.join(host.root, ".ephemeral"));
    await expect(
      host.files.prepare({
        installationId: filesInstallation,
        persistence: "none",
      })
    ).rejects.toBeInstanceOf(ModuleInstallationFilesError);
    await rm(path.join(host.root, ".ephemeral"));

    await rm(host.directory, { force: true, recursive: true });
    await symlink(outside, host.directory);
    await expect(
      host.files.prepare({
        installationId: filesInstallation,
        persistence: "installation",
      })
    ).rejects.toThrow("not a real directory");
    await expect(host.files.delete(filesInstallation)).rejects.toThrow(
      "not a real directory"
    );
    await rm(host.directory);

    await mkdir(path.join(host.root, ".backups"), { recursive: true });
    await symlink(outside, host.backups);
    await expect(host.files.backup(filesInstallation)).rejects.toThrow(
      "not a real directory"
    );
    await expect(host.files.restoreBackup(filesInstallation)).rejects.toThrow(
      "not a real directory"
    );

    expect(await readFile(path.join(outside, "host.txt"), "utf8")).toBe(
      "host only"
    );
    expect(await readdir(path.join(outside, filesInstallation))).toEqual([]);
  });

  it("removes a run whose Program took its own permissions away", async () => {
    const host = await installationHost();
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "none",
    });
    const locked = path.join(host.ephemeral, "locked");
    await mkdir(path.join(locked, "inner"), { recursive: true });
    await writeFile(path.join(locked, "inner", "file.txt"), "x");
    await chmod(path.join(locked, "inner"), 0o000);
    await chmod(locked, 0o000);

    await host.files.release(filesInstallation);
    expect(await missing(host.ephemeral)).toBe(true);
  });

  it("keeps a failed run removal for the next release or prepare", async () => {
    if (process.getuid?.() === 0) {
      return;
    }
    const host = await installationHost();
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "none",
    });
    await writeFile(path.join(host.ephemeral, "run.txt"), "x");
    const namespace = path.join(host.root, ".ephemeral");
    await chmod(namespace, 0o500);
    try {
      await expect(host.files.release(filesInstallation)).rejects.toThrow();
      expect(await readdir(host.ephemeral)).toEqual(["run.txt"]);
    } finally {
      await chmod(namespace, 0o700);
    }
    const next = await host.files.prepare({
      installationId: filesInstallation,
      persistence: "none",
    });
    expect(await readdir(next.hostPath)).toEqual([]);
  });

  it("leaves nothing behind for an aborted run prepare and removes the run on delete", async () => {
    const host = await installationHost();
    await expect(
      host.files.prepare({
        installationId: filesInstallation,
        persistence: "none",
        signal: AbortSignal.abort(),
      })
    ).rejects.toThrow();
    expect(await missing(host.ephemeral)).toBe(true);

    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "none",
    });
    await host.files.delete(filesInstallation);
    expect(await missing(host.ephemeral)).toBe(true);
  });

  it("serializes the operations of one Installation", async () => {
    const host = await installationHost();
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await writeFile(host.database, "before");
    const held = host.driver.holdNext();

    const backup = host.files.backup(filesInstallation);
    await held.entered;
    const restored = host.files.restoreBackup(filesInstallation);
    held.release();
    await backup;

    await expect(restored).resolves.toBe(true);
    expect(await readFile(host.database, "utf8")).toBe("before");
  });
});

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

  it("loses a changed Grant even when recording the selection fails, and restores the checkout", async () => {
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
    expect((await h.context())?.grants).toEqual([]);
    expect(await h.checkedOutTag()).toBe(tag("1.0.0"));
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

describe("source", () => {
  const fileDatabases = libsqlDatabases("file");
  const id = moduleIdSchema.parse("notes");
  const source = {
    "bun.lock": "captured lock",
    "foundry.module.json": JSON.stringify(VALID_MANIFEST),
    "src/index.ts": "export {};",
  };

  async function project() {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const store = new Modules();
    const projects = createModuleProjects({ artifacts, store });
    const created = await projects.create({ id, name: "Notes", source });
    return { artifacts, created, projects, store };
  }

  function importInto(artifacts: Artifacts, encoded: string) {
    return importModulePackage({ artifacts, encoded, modules: new Modules() });
  }

  async function firstFile(encoded: string): Promise<StorageNode> {
    const envelope = JSON.parse(encoded) as {
      content: { tree: Record<string, StorageNode> };
    };
    const file = Object.values(envelope.content.tree).find(
      (node) => node.type === "file"
    );
    if (file === undefined) {
      throw new Error("Package has no file");
    }
    return Promise.resolve(file);
  }

  async function releases(
    entries: FileInputs = embeddingManifest(VALID_MANIFEST)
  ) {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const artifact = await artifacts.create({
      entries,
      freeze: { tag: "1.0.0" },
      id: artifactIdSchema.parse("artifact-1"),
      name: "Module",
      type: MODULE_MIME,
    });
    if (!artifact.content) {
      throw new Error("Fixture requires Content");
    }
    const module = defineModule({
      artifact,
      id: moduleIdSchema.parse("module-1"),
    });
    const store = new Modules();
    await store.registerModule({ module });
    let latest: Content = artifact.content;
    const release = async (tag: string, next: FileInputs) => {
      const successor = await artifacts.revise({
        artifactId: artifact.id,
        changes: { put: next, replace: true },
        contentId: latest.id,
        expectedRevision: latest.revision,
      });
      latest = await artifacts.freeze(successor.id, { tag });
      return latest;
    };
    return {
      artifacts,
      content: artifact.content,
      module,
      release,
      store,
      versions: createModuleVersions({ artifacts, store }),
    };
  }

  it("treats a source path named __proto__ as an ordinary file", () => {
    const files = (entries: [string, string][]) => Object.fromEntries(entries);
    const before = files([["__proto__", "old"]]);
    const after = files([["__proto__", "new"]]);
    const edited = moduleSourceChanges(before, after);
    const added = moduleSourceChanges({}, after);
    const removed = moduleSourceChanges(before, {});
    expect(Object.entries(edited)).toEqual([["__proto__", "new"]]);
    expect(Object.entries(added)).toEqual([["__proto__", "new"]]);
    expect(Object.entries(removed)).toEqual([["__proto__", null]]);
    for (const changes of [edited, added, removed]) {
      expect(Object.getPrototypeOf(changes)).toBe(Object.prototype);
    }
    expect(Object.entries(applyModuleSourceChanges(before, edited))).toEqual([
      ["__proto__", "new"],
    ]);
    expect(Object.entries(applyModuleSourceChanges({}, added))).toEqual([
      ["__proto__", "new"],
    ]);
    const emptied = applyModuleSourceChanges(before, removed);
    expect(Object.entries(emptied)).toEqual([]);
    expect(Object.getPrototypeOf(emptied)).toBe(Object.prototype);
  });

  it("counts file length in UTF-16 code units and the total in UTF-8 bytes", () => {
    const limits = {
      maxBytes: 12,
      maxFileCodeUnits: 6,
      maxFiles: 3,
      maxPathCharacters: 8,
    };
    const emoji = "😀";
    expect(moduleSourceAdmissionProblem({ a: emoji.repeat(3) }, limits)).toBe(
      null
    );
    expect(
      moduleSourceAdmissionProblem({ a: emoji.repeat(4) }, limits)
    ).toContain("UTF-16 code units");
    expect(
      moduleSourceAdmissionProblem(
        { a: emoji.repeat(2), b: emoji.repeat(2) },
        limits
      )
    ).toContain("UTF-8 bytes");
    expect(
      moduleSourceAdmissionProblem({ a: "abcdef", b: "abcdef" }, limits)
    ).toBe(null);
  });

  it("keeps the host source ceilings when given limits above them", () => {
    const above = { ...MODULE_SOURCE_LIMITS, maxPathCharacters: 10_000 };
    const longPath = "a".repeat(MODULE_SOURCE_LIMITS.maxPathCharacters + 1);
    expect(moduleSourceAdmissionProblem({ [longPath]: "" }, above)).toContain(
      `longer than ${MODULE_SOURCE_LIMITS.maxPathCharacters} characters`
    );
    expect(MODULE_SOURCE_LIMITS).toEqual({
      maxBytes: 16_777_216,
      maxFileCodeUnits: 4_194_304,
      maxFiles: 2048,
      maxPathCharacters: 512,
    });
  });

  it("imports a file-only format 2 package by adding its parent directories", async () => {
    const packaged = await packagedFixture();
    const encoded = await alteredPackage(packaged.encoded, (envelope) => {
      envelope.format = "foundry.module/2";
      envelope.content.tree = Object.fromEntries(
        Object.entries(envelope.content.tree).filter(
          ([, node]) => node.type === "file"
        )
      );
    });
    const target = new Artifacts({ store: new MemoryArtifactStore() });
    const version = await importInto(target, encoded);
    expect((await target.getContent(version.contentId))?.digest).toBe(
      packaged.content.digest
    );
  });

  it("adds every missing parent of a format 2 tree once, including those above a listed directory", async () => {
    const packaged = await packagedFixture();
    const file = await firstFile(packaged.encoded);
    const added = {
      "outputs/a/b": { type: "directory" },
      "outputs/a/b/c/d": file,
      "outputs/a/b/c/e": file,
      "outputs/x/y/z": file,
    } as const;
    const expected: Record<string, StorageNode> = {
      ...packaged.content.tree,
      ...added,
      "outputs/a": { type: "directory" },
      "outputs/a/b/c": { type: "directory" },
      "outputs/x": { type: "directory" },
      "outputs/x/y": { type: "directory" },
    };
    const encoded = await alteredPackage(packaged.encoded, async (envelope) => {
      envelope.format = "foundry.module/2";
      envelope.content.tree = {
        ...Object.fromEntries(
          Object.entries(envelope.content.tree).filter(
            ([, node]) => node.type === "file"
          )
        ),
        ...added,
      };
      envelope.content.digest = await digestTree(expected);
    });
    const target = new Artifacts({ store: new MemoryArtifactStore() });
    const version = await importInto(target, encoded);
    expect(
      Object.keys(
        (await target.getContent(version.contentId))?.tree ?? {}
      ).sort()
    ).toEqual(Object.keys(expected).sort());
  });

  it("rejects a format 2 tree whose implied directories pass the entry limit, before persisting", async () => {
    const packaged = await packagedFixture();
    const file = await firstFile(packaged.encoded);
    const encoded = await alteredPackage(packaged.encoded, (envelope) => {
      const implied: Record<string, StorageNode> = {};
      for (let branch = 0; branch < 100; branch += 1) {
        const segments = Array.from(
          { length: 50 },
          (_, depth) => `b${branch}d${depth}`
        );
        implied[`${segments.join("/")}/file`] = file;
      }
      envelope.format = "foundry.module/2";
      envelope.content.tree = implied;
    });
    const target = new Artifacts({ store: new MemoryArtifactStore() });
    await expect(importInto(target, encoded)).rejects.toThrow("entry limit");
    expect(await target.get(packaged.artifact.id)).toBe(null);
  });

  it("rejects a format 2 tree path too long to check out, before expanding it", async () => {
    const packaged = await packagedFixture();
    const file = await firstFile(packaged.encoded);
    const encoded = await alteredPackage(packaged.encoded, (envelope) => {
      envelope.format = "foundry.module/2";
      envelope.content.tree = { [`${"a/".repeat(4096)}file`]: file };
    });
    const target = new Artifacts({ store: new MemoryArtifactStore() });
    await expect(importInto(target, encoded)).rejects.toThrow(
      "tree path exceeds 1024 characters"
    );
    expect(await target.get(packaged.artifact.id)).toBe(null);
  });

  it("rejects paths sharing one blob whose combined size passes the budget, before persisting", async () => {
    const packaged = await packagedFixture();
    const encoded = await alteredPackage(
      packaged.encoded,
      async (envelope) => {
        const bytes = new Uint8Array(1024 * 1024).fill(7);
        const digest = await addBlob(envelope, bytes);
        envelope.content.tree["outputs/copies"] = { type: "directory" };
        for (let copy = 0; copy < 40; copy += 1) {
          envelope.content.tree[`outputs/copies/${copy}.bin`] = {
            bytes: bytes.byteLength,
            digest,
            mime: null,
            type: "file",
          };
        }
      },
      { redigest: true }
    );
    expect(encoded.length).toBeLessThan(4 * 1024 * 1024);
    const target = new Artifacts({ store: new MemoryArtifactStore() });
    await expect(importInto(target, encoded)).rejects.toThrow(
      "exceed 32 MiB in total"
    );
    expect(await target.get(packaged.artifact.id)).toBe(null);
  });

  it("rejects the previous foundry.module/1 package format", async () => {
    await expect(
      importInto(
        new Artifacts({ store: new MemoryArtifactStore() }),
        JSON.stringify({ format: "foundry.module/1" })
      )
    ).rejects.toThrow("Unsupported Module Package format");
  });

  it("preserves source links and empty output directories on import", async () => {
    const packaged = await packagedFixture();
    let landed: Record<string, StorageNode> = {};
    const encoded = await alteredPackage(
      packaged.encoded,
      (envelope) => {
        envelope.content.tree = {
          ...envelope.content.tree,
          "outputs/empty": { type: "directory" },
          source: { type: "directory" },
          "source/program": {
            target: "../outputs/program/server.js",
            type: "symlink",
          },
        };
        ({ tree: landed } = envelope.content);
      },
      { redigest: true }
    );
    const target = new Artifacts({ store: new MemoryArtifactStore() });
    const version = await importInto(target, encoded);
    expect(await target.getContent(version.contentId)).toMatchObject({
      tree: landed,
    });
  });

  it.each([
    ["legacy foundry.module/1", VALID_MANIFEST],
    ["strict foundry.module-manifest/1", STRICT_MANIFEST],
  ] as const)(
    "round-trips a %s version whose source embeds it reordered and reindented",
    async (_name, manifest) => {
      const reordered = Object.fromEntries(Object.entries(manifest).reverse());
      const packaged = await packagedFixture({
        files: {
          ...PROGRAM_FILES,
          [MODULE_CONTENT_MANIFEST_PATH]: {
            bytes: JSON.stringify(reordered, null, 4),
            mime: "application/json",
          },
        },
        manifest,
      });
      const target = new Artifacts({ store: new MemoryArtifactStore() });
      const registry = new Modules();
      const imported = await importModulePackage({
        artifacts: target,
        encoded: packaged.encoded,
        modules: registry,
      });
      expect(imported.manifest).toEqual(packaged.version.manifest);
      expect(imported.manifest.format).toBe(manifest.format);
      expect(await registry.listRetainedManifests()).toEqual([]);
      expect(
        await createModuleVersions({ artifacts: target, store: registry }).get({
          contentId: imported.contentId,
          moduleId: packaged.module.id,
        })
      ).toEqual(imported);
    }
  );

  it("succeeds when a project's registration committed but the acknowledgment was lost", async () => {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const registry = new Modules();
    const store = {
      ...faultySourceRegistry(registry, () => ({})),
      async transaction<T>(
        work: Parameters<Modules["transaction"]>[0]
      ): Promise<T> {
        await registry.transaction(work);
        throw new Error("acknowledgment lost after the commit");
      },
    } as ModuleUnit<"getModule" | "registerModule">;
    const created = await createModuleProjects({ artifacts, store }).create({
      id,
      name: "Notes",
      source,
    });
    expect(created.idempotent).toBe(false);
    expect(await registry.getModule(id)).toEqual(created.module);
    expect((await artifacts.get(created.artifactId))?.status).not.toBe(
      "archived"
    );
    expect(
      await createModuleProjects({ artifacts, store: registry }).create({
        id,
        name: "Notes",
        source,
      })
    ).toEqual({ ...created, idempotent: true });
  });

  it("archives nothing, and keeps the original error, when the reconciling read fails", async () => {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const unreadable: { on: boolean } = { on: false };
    const store = faultySourceRegistry(new Modules(), (commands) => ({
      getModule: (moduleId) =>
        unreadable.on
          ? Promise.reject(new Error("registry unreadable"))
          : commands.getModule(moduleId),
      registerModule: () => {
        unreadable.on = true;
        return Promise.reject(new Error("registration failed"));
      },
    }));
    await expect(
      createModuleProjects({ artifacts, store }).create({
        id,
        name: "Notes",
        source,
      })
    ).rejects.toThrow("registration failed");
    const [made] = (await artifacts.list({ includeArchived: true })).items;
    expect(made?.status).not.toBe("archived");
  });

  it("refuses to return as idempotent a Module whose Artifact is archived or missing", async () => {
    const { artifacts, created, projects } = await project();
    await artifacts.archive(created.artifactId);
    await expect(
      projects.create({ id, name: "Notes", source })
    ).rejects.toThrow(
      `Module ${id} names Artifact ${created.artifactId}, which is archived`
    );

    const store = new Modules();
    await store.registerModule({
      module: { artifactId: artifactIdSchema.parse("gone"), id },
    });
    await expect(
      createModuleProjects({
        artifacts: new Artifacts({ store: new MemoryArtifactStore() }),
        store,
      }).create({ id, name: "Notes", source })
    ).rejects.toThrow(`Module ${id} names Artifact gone, which does not exist`);
  });

  it("refuses corrupted or non-UTF-8 source rather than returning altered bytes", async () => {
    const { artifacts, projects, store } = await project();
    const tampered = overridingArtifacts(artifacts, {
      readFile: async (contentId, filePath) => {
        const file = await artifacts.readFile(contentId, filePath);
        return file === null
          ? null
          : { ...file, blob: new TextEncoder().encode("tampered") };
      },
    });
    await expect(
      createModuleProjects({ artifacts: tampered, store }).workspaceSource({
        moduleId: id,
      })
    ).rejects.toThrow("byte verification");
    const opened = await projects.workspaceSource({ moduleId: id });
    await artifacts.write({
      artifactId: opened.binding.artifactId,
      changes: {
        put: { "source/src/index.ts": { bytes: new Uint8Array([0xff]) } },
      },
      expectedContentId: opened.binding.contentId,
    });
    await expect(projects.workspaceSource({ moduleId: id })).rejects.toThrow(
      "UTF-8"
    );
  });

  it("revises frozen source without changing the released bytes and discards stale outputs", async () => {
    const { artifacts, created, projects } = await project();
    const content = (await artifacts.get(created.artifactId))?.content;
    if (!content) {
      throw new Error("Expected source Content");
    }
    const built = await artifacts.write({
      artifactId: created.artifactId,
      changes: { put: { "outputs/program/server.js": { bytes: "release" } } },
      expectedContentId: content.id,
      freeze: { tag: "1.0.0" },
      metadata: { entry: "outputs/program/server.js" },
    });
    const opened = await projects.workspaceSource({ moduleId: id });
    const saved = await projects.saveWorkspaceSource({
      expected: opened.binding,
      moduleId: id,
      source: { ...source, "src/index.ts": "next" },
    });
    expect(saved.contentId).not.toBe(built.id);
    expect((await artifacts.getContent(built.id))?.state).toBe("frozen");
    expect(
      new TextDecoder().decode(
        (await artifacts.readFile(built.id, "outputs/program/server.js"))?.blob
      )
    ).toBe("release");
    const next = await artifacts.getContent(saved.contentId);
    expect(next?.tree["outputs/program/server.js"]).toBe(undefined);
    expect(next?.metadata.entry).toBe(undefined);
    await expect(
      projects.saveWorkspaceSource({
        expected: opened.binding,
        moduleId: id,
        source,
      })
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
  });

  it("serializes concurrent creation of one identity", async () => {
    const { artifacts, store } = await project();
    const projects = createModuleProjects({ artifacts, store });
    const other = moduleIdSchema.parse("other");
    const created = await Promise.all([
      projects.create({ id: other, name: "Other", source }),
      projects.create({ id: other, name: "Other", source }),
    ]);
    expect(created.map((made) => made.idempotent).sort()).toEqual([
      false,
      true,
    ]);
    expect(created[0].artifactId).toBe(created[1].artifactId);
    expect((await artifacts.list()).items).toHaveLength(2);
  });

  it("persists incomplete or manifest-less edits in place without cutting a version", async () => {
    const { artifacts, created, projects } = await project();
    const opened = await projects.workspaceSource({ moduleId: id });
    const withoutManifest = { "src/index.ts": "draft" };
    await projects.saveWorkspaceSource({
      expected: opened.binding,
      moduleId: id,
      source: withoutManifest,
    });
    expect((await projects.workspaceSource({ moduleId: id })).source).toEqual(
      withoutManifest
    );
    expect(await artifacts.listContents(created.artifactId)).toHaveLength(1);
  });

  it("resolves the pinned Content, not the Artifact's active one", async () => {
    const { content, module, release, versions } = await releases();
    await release(
      "2.0.0",
      embeddingManifest({
        ...VALID_MANIFEST,
        views: { next: { path: "/next" } },
      })
    );
    const pinned = await versions.get({
      contentId: content.id,
      moduleId: module.id,
    });
    expect(pinned?.tag).toBe("1.0.0");
    expect(pinned?.manifest.views).toEqual({});
  });

  it("lets a retained manifest outrank the embedded source without touching the Content", async () => {
    const { artifacts, content, module, store, versions } = await releases();
    const retained = parseModuleManifest({
      ...VALID_MANIFEST,
      views: { retained: { path: "/retained" } },
    });
    await store.retainManifest({
      contentId: content.id,
      manifest: retained,
      module,
    });
    expect(
      (await versions.get({ contentId: content.id, moduleId: module.id }))
        ?.manifest
    ).toEqual(retained);
    expect((await artifacts.getContent(content.id))?.digest).toBe(
      content.digest
    );
  });

  it("prunes only retained manifests their Content reproduces, keeping output-only ones", async () => {
    const { artifacts, content, module, release, store } = await releases();
    const outputOnly = await release("1.1.0", PROGRAM_FILES);
    const equal = parseModuleManifest(VALID_MANIFEST);
    await store.retainManifest({
      contentId: content.id,
      manifest: equal,
      module,
    });
    await store.retainManifest({
      contentId: outputOnly.id,
      manifest: equal,
      module,
    });
    await pruneRetainedManifests({ artifacts, store });
    expect(
      (await store.listRetainedManifests()).map(({ contentId }) => contentId)
    ).toEqual([outputOnly.id]);
  });

  it("caps a Manifest setting default at the host ceiling and keeps authoring concurrency at one", () => {
    const strict = (declared: object) =>
      moduleSettingRequests(
        parseModuleManifest({ ...STRICT_MANIFEST, settings: declared })
      );
    expect(
      requireModuleSettings({
        requests: strict({ "queues.workflows.concurrency": { default: 64 } }),
      })["queues.workflows.concurrency"]
    ).toBe(4);
    expect(
      MODULE_SETTING_HOST_POLICY["queues.authoring.concurrency"].ceiling
    ).toBe(1);
    expect(
      requireModuleSettings({
        requests: strict({ "queues.authoring.concurrency": { default: 3 } }),
      })["queues.authoring.concurrency"]
    ).toBe(1);
    expect(
      resolveModuleSettings({
        requests: strict({ "queues.authoring.concurrency": { minimum: 2 } }),
      }).ok
    ).toBe(false);
  });

  it("asks for network in the sandbox destination allowlist's own shape", () => {
    const manifest = parseModuleManifest(STRICT_MANIFEST);
    const destinations =
      (isStrictModuleManifest(manifest) && manifest.network?.destinations) ||
      [];
    expect(
      containerSpecSchema.parse({
        network: { destinations, mode: "allowlist" },
      }).network
    ).toEqual({ destinations, mode: "allowlist" });
  });

  it("digests editor MIME types independent of their declared order", async () => {
    const reordered = parseModuleManifest({
      ...STRICT_MANIFEST,
      editors: [
        {
          ...STRICT_MANIFEST.editors[0],
          mimeTypes: ["text/markdown", "text/plain"],
        },
      ],
    });
    expect(
      isStrictModuleManifest(reordered) && reordered.editors?.[0]?.mimeTypes
    ).toEqual(["text/markdown", "text/plain"]);
    expect(await digestJson(reordered)).toBe(
      await digestJson(parseModuleManifest(STRICT_MANIFEST))
    );
  });

  it.each([
    ["MemoryModuleStore", () => Promise.resolve(new MemoryModuleStore())],
    [
      "SqliteModuleStore on a file",
      async () =>
        new SqliteModuleStore({
          database: await fileDatabases.open(),
          scope: "s",
        }),
    ],
  ] as const)(
    "completes a Module delete on a retry after the Artifact write fails over %s",
    async (_name, open) => {
      const failing = failingArtifacts();
      failing.fail = false;
      const registry = new Modules({ store: await open() });
      const { module } = await createModuleProjects({
        artifacts: failing.artifacts,
        store: registry,
      }).create({ id, name: "Notes", source });
      const management = createModuleManagement({
        artifacts: failing.artifacts,
        programs: {
          delete: () => Promise.resolve(),
          selectVersion: () => Promise.reject(new Error("unused")),
        },
        store: registry,
      });
      failing.fail = true;
      await expect(management.deleteModule({ moduleId: id })).rejects.toThrow(
        "simulated Artifact commit failure"
      );
      expect(await registry.getModule(id)).toEqual(module);
      failing.fail = false;
      await management.deleteModule({ moduleId: id });
      expect(await registry.getModule(id)).toBe(null);
      expect((await failing.artifacts.get(module.artifactId))?.status).toBe(
        "archived"
      );
    }
  );
});

describe("stores", () => {
  const memory = libsqlDatabases("memory");

  const POISON = "poison" as InstallationId;

  function module(id: string): Module {
    return { artifactId: `artifact-${id}` as ArtifactId, id: id as ModuleId };
  }

  function installation(id: InstallationId, owner: Module): StoredInstallation {
    return {
      installation: {
        containerId: null,
        contentId: "content" as ContentId,
        createdAt: 0,
        enabled: false,
        generation: 0,
        holder: null,
        id,
        leaseExpiresAt: null,
        moduleId: owner.id,
        runtimeInstanceId: null,
        startAttempts: 0,
        status: "idle",
        updatedAt: 0,
      },
    };
  }

  function failFilingPoison() {
    const { set } = Map.prototype;
    vi.spyOn(Map.prototype, "set").mockImplementation(function (
      this: Map<unknown, unknown>,
      key: unknown,
      value: unknown
    ) {
      if (key === POISON) {
        throw new Error("filing failed");
      }
      return set.call(this, key, value);
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("refuses an Installation record whose fields contradict its status, whether stored or parsed", async () => {
    const owner = module("forecast");
    const { installation: idle } = installation(
      "ghost" as InstallationId,
      owner
    );
    const store = new MemoryModuleStore();
    await store.commit({
      putInstallations: [
        { installation: { ...idle, holder: "ghost-host" } as Installation },
      ],
      putModules: [owner],
    });
    const registry = new Modules({ store });
    await expect(
      registry.getGatewayContext(idle.id),
      "a stored idle row with a holder"
    ).rejects.toThrow(HOLDER_ISSUE);
    await expect(
      registry.setInstallationContainerId({
        containerId: "container-1",
        expectedGeneration: 0,
        installationId: idle.id,
        now: 1,
      }),
      "a write over it"
    ).rejects.toThrow(HOLDER_ISSUE);

    const forbidden: [string, object][] = [
      ["an idle one with a lease", { leaseExpiresAt: 1 }],
      ["an idle one with a runtime instance", { runtimeInstanceId: "r-1" }],
      ["a starting one with no holder", { enabled: true, status: "starting" }],
      [
        "a starting one the user has not enabled",
        { holder: "host", status: "starting" },
      ],
      [
        "an active one with no runtime instance",
        { enabled: true, holder: "host", status: "active" },
      ],
      [
        "a detached one with a holder",
        {
          enabled: true,
          holder: "host",
          runtimeInstanceId: "r-1",
          status: "detached",
        },
      ],
      ["a stopping one with no holder", { status: "stopping" }],
      ["a failed one the user has not enabled", { status: "failed" }],
    ];
    for (const [name, fields] of forbidden) {
      expect(
        installationSchema.safeParse({ ...idle, ...fields }).success,
        name
      ).toBe(false);
    }
  });

  it("a memory store write that fails part-way through applying leaves nothing", async () => {
    const store = new MemoryModuleStore();
    const kept = module("kept");
    await store.commit({ putModules: [kept] });
    const owner = module("partial");

    failFilingPoison();
    await expect(
      store.commit({
        deleteModules: [kept.id],
        putInstallations: [installation(POISON, owner)],
        putModules: [owner],
      })
    ).rejects.toThrow("filing failed");
    vi.restoreAllMocks();

    expect(await store.getModule(owner.id), "partial module").toBeNull();
    expect(await store.getModule(kept.id), "kept module").toEqual(kept);
    expect(
      (await store.listModules({ limit: 10 })).items,
      "listed modules"
    ).toEqual([kept]);
  });

  it("a memory store transaction's commit that fails part-way leaves nothing in the view, though the work goes on", async () => {
    const store = new MemoryModuleStore();
    const owner = module("partial");

    await store.transaction(async (view) => {
      failFilingPoison();
      await expect(
        view.commit({
          putInstallations: [installation(POISON, owner)],
          putModules: [owner],
        })
      ).rejects.toThrow("filing failed");
      vi.restoreAllMocks();
      expect(await view.getModule(owner.id), "inside the view").toBeNull();
      await view.commit({ putModules: [module("after")] });
    });

    expect(
      (await store.listModules({ limit: 10 })).items.map(({ id }) => id),
      "after the transaction"
    ).toEqual(["after"]);
  });

  it.each([
    ["a put", { putModules: [module("d")] }],
    ["a delete-only commit", { deleteModules: ["c" as ModuleId] }],
  ] as const)(
    "a SQLite scope with rows but no position counter yet starts past them, from %s",
    async (_first, write: ModuleStoreWrite) => {
      const database = await memory.open();
      await database.insert(modules).values(
        ["a", "b", "c"].map((id, index) => ({
          ...module(id),
          position: index + 1,
          scope: "s",
        }))
      );
      const store = new SqliteModuleStore({ database, scope: "s" });
      await store.commit(write);
      await store.commit({
        deleteModules: ["c" as ModuleId],
        putModules: [module("e")],
      });

      const positions = await database
        .select({ id: modules.id, position: modules.position })
        .from(modules)
        .where(eq(modules.scope, "s"));
      expect(
        positions.find((row) => row.id === "e")?.position,
        "position of the first new row"
      ).toBeGreaterThan(3);
      expect(
        new Set(positions.map((row) => row.position)).size,
        "distinct positions"
      ).toBe(positions.length);
    }
  );
});

describe("template", () => {
  const INLINE_SCHEMA_DATABASE_INDEX = `import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";

import * as schema from "./schema";

const configuredPath =
  process.env.FOUNDRY_MODULE_DATA_PATH;
const path =
  configuredPath ??
  fileURLToPath(new URL("../.data/data.sqlite", import.meta.url));
mkdirSync(dirname(path), { recursive: true });
function openDatabase(): Database {
  const client = new Database(path);
  client.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)");
  return client;
}

let client: Database;
try {
  client = openDatabase();
} catch (error) {
  const corrupt =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "SQLITE_CORRUPT";
  if (configuredPath !== undefined || !corrupt) throw error;
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(path + suffix, { force: true });
  }
  client = openDatabase();
}

export const db = drizzle({ client, schema });
`;
  const INLINE_SCHEMA_NOTES_MIGRATION = `CREATE TABLE \`notes\` (
  \`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  \`body\` text NOT NULL
);
`;
  const LEGACY_GATEWAY = `const gatewayModes = new WeakMap<object, "development" | "runtime">();
Bun.serve({
  websocket: {
    message(socket, message) {
      if (typeof message !== "string") {
        socket.close(1003, "Gateway accepts JSON text frames");
        return;
      }
      try {
        const frame: unknown = JSON.parse(message);
        if (
          typeof frame !== "object" || frame === null || Array.isArray(frame) ||
          (frame as { kind?: unknown }).kind !== "hello" ||
          (frame as { protocol?: unknown }).protocol !== 1 ||
          ((frame as { mode?: unknown }).mode !== "development" &&
            (frame as { mode?: unknown }).mode !== "runtime")
        ) {
          socket.close(1002, "Gateway hello is invalid");
          return;
        }
        const mode = (frame as { readonly mode: "development" | "runtime" }).mode;
        gatewayModes.set(socket, mode);
        socket.send(JSON.stringify({ kind: "ready", protocol: 1, mode }));
      } catch {
        socket.close(1007, "Gateway frame is not JSON");
      }
    },
    close(socket) { gatewayModes.delete(socket); },
  },
});
`;
  const RESOLVED_TARGET =
    "    const target = new URL(url.pathname + url.search, developmentAppOrigin);\n";
  const ASSIGNED_TARGET_LINE =
    "    const target = new URL(developmentAppOrigin);";
  const SERVER_PACKAGE_PATH = "packages/server/package.json";
  const PLAIN_BUILD = "bun build src/index.ts --outdir dist --target bun";

  const serverBuild = (files: WorkspaceFiles) =>
    jsonOf<{ scripts: Record<string, string> }>(files, SERVER_PACKAGE_PATH)
      .scripts.build;

  const withPlainServerBuild = (files: WorkspaceFiles) => {
    const server = jsonOf<{ scripts: Record<string, string> }>(
      files,
      SERVER_PACKAGE_PATH
    );
    server.scripts.build = PLAIN_BUILD;
    return {
      ...files,
      [SERVER_PACKAGE_PATH]: `${JSON.stringify(server, null, 2)}\n`,
    };
  };

  it("repairs the bundler-inlined NODE_ENV lookup in existing Programs", async () => {
    const { files } = await composeReactWorkspace();
    const current = fileOf(files, SERVER_PATH);
    const originLine = "const developmentAppOrigin =";
    const broken = replaceLines(current, originLine, 2, originLine, []).replace(
      'process.env["NODE_ENV"] === "production"\n    ? undefined',
      'process.env.NODE_ENV === "production"\n    ? undefined'
    );
    expect(broken).toContain("process.env.NODE_ENV ===");

    const upgraded = upgradeModuleWorkspaceSource({
      ...files,
      [SERVER_PATH]: broken,
    });

    expect(upgraded[SERVER_PATH]).toBe(current);
    expect(upgraded[SERVER_PATH]).not.toContain("process.env.NODE_ENV ===");
  });

  it("keeps the development proxy on its origin for paths starting with two slashes", async () => {
    const { files } = await composeReactWorkspace();
    const current = fileOf(files, SERVER_PATH);
    const assigned = linesAround(current, ASSIGNED_TARGET_LINE, 2, 2);
    expect(current).not.toContain("new URL(url.pathname + url.search");
    const upgradeServer = (server: string) =>
      upgradeModuleWorkspaceSource({ ...files, [SERVER_PATH]: server })[
        SERVER_PATH
      ];

    const resolved = current.replace(assigned, RESOLVED_TARGET);
    expect(resolved).toContain("new URL(url.pathname + url.search");
    const wrapped = current.replace(
      assigned,
      `    const target = new URL(
      url.pathname +
        url.search,
      developmentAppOrigin,
    );
`
    );
    expect(wrapped).toContain("const target = new URL(\n");
    const twice = current.replace(
      assigned,
      `${RESOLVED_TARGET}${RESOLVED_TARGET}`
    );

    expect(upgradeServer(resolved)).toBe(current);
    expect(upgradeServer(wrapped)).toBe(current);
    expect(upgradeServer(twice)).toBe(
      current.replace(assigned, `${assigned}${assigned}`)
    );
  });

  it("upgrades version 9 development routing without changing application source", async () => {
    const { files } = await composeReactWorkspace();
    const legacy = generationNineWorkspace(files);

    const upgraded = upgradeModuleWorkspaceSource(legacy);

    expect(upgraded["package.json"]).not.toContain("@parcel/watcher");
    expect(upgraded["packages/server/scripts/watch.ts"]).toBeUndefined();
    expect(upgraded["package.json"]).toContain('"build": "turbo run build"');
    expect(upgraded["turbo.json"]).toContain('"persistent": true');
    expect(upgraded["eslint.config.js"]).toContain('"**/.tmp/**"');
    expect(upgraded[".foundry/scripts/watch-build.ts"]).toBeUndefined();
    expect(upgraded["packages/server/package.json"]).toContain(
      '"dev": "bun --watch src/index.ts"'
    );
    expect(upgraded["packages/app/package.json"]).toContain(
      '"dev": "bunx vite --host 0.0.0.0"'
    );
    expect(upgraded[".foundry/provenance.json"]).toContain(
      '"format": "foundry.module-template/13"'
    );
    expect(upgraded["packages/server/src/index.ts"]).toContain(
      "return serveApplication(request)"
    );
    expect(upgraded["packages/database/src/index.ts"]).toContain(
      'fileURLToPath(new URL("../.data/data.sqlite", import.meta.url))'
    );
    expect(upgraded["packages/app/src/App.tsx"]).toBe(
      legacy["packages/app/src/App.tsx"]
    );
  });

  it("repairs legacy release paths and restores the pinned SDK", async () => {
    const sdk = await buildModuleSdkPack();
    const { files } = await composeReactWorkspace(sdk);
    const damaged: Record<string, string> = {
      ...files,
      "foundry.module.json": fileOf(files, "foundry.module.json").replace(
        "outputs/packages/server/dist/index.js",
        "outputs/program/index.js"
      ),
    };
    for (const filePath of Object.keys(damaged)) {
      if (filePath.startsWith("packages/module-sdk/dist/")) {
        Reflect.deleteProperty(damaged, filePath);
      }
    }

    const upgraded = upgradeModuleWorkspaceSource(damaged, sdk);

    expect(upgraded["foundry.module.json"]).toContain(
      '"entry": "outputs/packages/server/dist/index.js"'
    );
    expect(upgraded["packages/module-sdk/dist/index.js"]).toBe(
      sdk.files["dist/index.js"]
    );
    expect(upgraded["packages/module-sdk/dist/generate.js"]).toBe(
      sdk.files["dist/generate.js"]
    );
    expect(upgradeModuleWorkspaceSource(upgraded, sdk)).toBe(upgraded);
  });

  it("upgrades a byte-identical inline-schema database package and leaves an authored one alone", async () => {
    const { files } = await composeReactWorkspace();
    const previous = {
      ...files,
      [DATABASE_INDEX_PATH]: INLINE_SCHEMA_DATABASE_INDEX,
      [NOTES_MIGRATION_PATH]: INLINE_SCHEMA_NOTES_MIGRATION,
    };

    const upgraded = upgradeModuleWorkspaceSource(previous);
    expect(upgraded[DATABASE_INDEX_PATH]).toBe(files[DATABASE_INDEX_PATH]);
    expect(upgraded[NOTES_MIGRATION_PATH]).toBe(files[NOTES_MIGRATION_PATH]);
    expect(upgradeModuleWorkspaceSource(upgraded)).toBe(upgraded);

    const authoredIndex = `${INLINE_SCHEMA_DATABASE_INDEX}\nexport const authored = true;\n`;
    const authored = upgradeModuleWorkspaceSource({
      ...previous,
      [DATABASE_INDEX_PATH]: authoredIndex,
    });
    expect(authored[DATABASE_INDEX_PATH]).toBe(authoredIndex);
    expect(authored[NOTES_MIGRATION_PATH]).toBe(INLINE_SCHEMA_NOTES_MIGRATION);

    const authoredMigration = INLINE_SCHEMA_NOTES_MIGRATION.replace(
      "`body` text NOT NULL",
      "`body` text NOT NULL,\n  `pinned` integer"
    );
    const keptIndex = upgradeModuleWorkspaceSource({
      ...previous,
      [NOTES_MIGRATION_PATH]: authoredMigration,
    });
    expect(keptIndex[DATABASE_INDEX_PATH]).toBe(INLINE_SCHEMA_DATABASE_INDEX);
    expect(keptIndex[NOTES_MIGRATION_PATH]).toBe(authoredMigration);
  });

  it("copies migrations into the server build only when the workspace has a journal", async () => {
    const { files } = await composeReactWorkspace();

    expect(
      serverBuild(upgradeModuleWorkspaceSource(withPlainServerBuild(files)))
    ).toContain("cp -R ../database/drizzle dist/drizzle");

    const withoutJournal = Object.fromEntries(
      Object.entries(withPlainServerBuild(files)).filter(
        ([filePath]) => !filePath.startsWith("packages/database/drizzle/")
      )
    );
    expect(serverBuild(upgradeModuleWorkspaceSource(withoutJournal))).toBe(
      PLAIN_BUILD
    );
  });

  it("keeps authored GraphQL documents and client across upgrades", async () => {
    const { files } = await composeReactWorkspace();
    const documentsPath = "packages/app/src/module.graphql";
    const clientPath = "packages/app/src/module-client.ts";
    const documents = `${fileOf(files, documentsPath)}\nquery Authored { __typename }\n`;
    const client = `${fileOf(files, clientPath)}export const authored = true;\n`;

    const upgraded = upgradeModuleWorkspaceSource({
      ...files,
      [clientPath]: client,
      [documentsPath]: documents,
    });

    expect(upgraded[documentsPath]).toBe(documents);
    expect(upgraded[clientPath]).toBe(client);

    const legacy = upgradeModuleWorkspaceSource({
      ...files,
      [clientPath]: fileOf(files, clientPath).replace(
        '"../generated/client/graphql"',
        '"../../../.foundry/generated/client/graphql"'
      ),
    });
    expect(legacy[clientPath]).toBe(files[clientPath]);
  });

  it("repairs required Turbo wiring after a current workspace drifts", async () => {
    const { files } = await composeReactWorkspace();
    const drifted = {
      ...files,
      "turbo.json": `${JSON.stringify(
        {
          $schema: "https://turbo.build/schema.json",
          tasks: {
            build: { dependsOn: ["^build"], outputs: ["dist/**"] },
            custom: { cache: false },
            dev: { cache: false, persistent: true },
          },
          ui: "stream",
        },
        null,
        2
      )}\n`,
    };

    const upgraded = upgradeModuleWorkspaceSource(drifted);
    const turbo = jsonOf<{
      globalEnv?: string[];
      tasks?: Record<string, { dependsOn?: string[]; cache?: boolean }>;
    }>(upgraded, "turbo.json");
    expect(turbo.tasks?.generate).toBeDefined();
    expect(turbo.tasks?.build?.dependsOn).toEqual(["generate", "^build"]);
    expect(turbo.tasks?.typecheck).toBeDefined();
    expect(turbo.tasks?.custom).toEqual({ cache: false });
    expect(turbo.globalEnv).toContain("FOUNDRY_MODULE_DATA_PATH");
    expect(turbo.globalEnv).toContain("FOUNDRY_FILES_PATH");
    expect(upgradeModuleWorkspaceSource(upgraded)).toBe(upgraded);
  });

  it("repairs an existing hello-only Program so it answers heartbeats without changing application source", async () => {
    const { files } = await composeReactWorkspace();
    const source: Record<string, string> = {
      ...files,
      [SERVER_PATH]: `const applicationMarker = "preserve me";\n${LEGACY_GATEWAY}`,
    };

    const upgraded = upgradeModuleWorkspaceSource(source);
    const server = fileOf(upgraded, SERVER_PATH);
    const { bound, unbound } = exchangeHeartbeats(
      inlineProgramGateway(server, "const gatewayModes ="),
      "runtime"
    );

    expect(bound.sent).toEqual(heartbeatTranscript("runtime"));
    expect(bound.closes).toEqual([]);
    expect(unbound.sent).toEqual([]);
    expect(unbound.closes).toEqual([
      { code: 1002, reason: "Gateway hello is invalid" },
    ]);
    expect(server).toContain('const applicationMarker = "preserve me";');
    expect(upgraded["packages/app/src/App.tsx"]).toBe(
      source["packages/app/src/App.tsx"]
    );
    expect(upgradeModuleWorkspaceSource(upgraded)).toBe(upgraded);
  });

  it("upgrades generation 6 orchestration without rewriting a Bun API application", () => {
    const legacy = generationSixBunApiWorkspace();

    const upgraded = upgradeModuleWorkspaceSource(legacy);

    expect(upgraded["packages/app/index.ts"]).toBe(
      legacy["packages/app/index.ts"]
    );
    expect(upgraded["packages/app/src/App.tsx"]).toBeUndefined();
    expect(upgraded["packages/app/package.json"]).toContain(
      '"dev": "bunx vite --host 0.0.0.0"'
    );
    expect(upgraded["packages/app/package.json"]).toContain(
      '"build": "bunx vite build"'
    );
    expect(upgraded["package.json"]).toContain("@types/react");
    expect(upgraded["package.json"]).toContain('"dev": "turbo run dev"');
    expect(upgraded["foundry.module.json"]).toContain('"Repaired Module"');
    expect(upgraded["turbo.json"]).toContain('"persistent": true');
    expect(upgraded[".foundry/provenance.json"]).toContain(
      '"format": "foundry.module-template/13"'
    );
  });

  it("gives a composed workspace with no views a home view named after its package", () => {
    const upgraded = upgradeModuleWorkspaceSource({
      ".foundry/provenance.json": JSON.stringify({
        format: "foundry.module-template/4",
      }),
      "foundry.module.json": JSON.stringify({
        format: "foundry.module/1",
        views: {},
      }),
      "package.json": JSON.stringify({ name: "untitled-module" }),
    });

    expect(jsonOf(upgraded, "foundry.module.json")).toEqual({
      format: "foundry.module/1",
      views: { home: { path: "/", title: "untitled-module" } },
    });
  });
});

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
        teardownObservationMs: OBSERVATION_MS,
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
});

describe("ownership", () => {
  const T0 = Date.parse("2026-11-28T12:00:00.000Z");
  const resources = { cpus: 1, memoryBytes: 256 * 1024 * 1024 } as const;
  const programLaunch = { files: "installation", resources } as const;
  const filelessLaunch = { files: "none", resources } as const;
  const liveA = createPortableProcess({ id: () => "live-a", now: () => 1 });
  const liveB = createPortableProcess({ id: () => "live-b", now: () => 2 });
  let runtimes = 0;

  function interceptable(target: Modules) {
    const overrides = new Map<PropertyKey, unknown>();
    const value = new Proxy(target, {
      get(object, property) {
        const member: unknown = Reflect.get(object, property, object);
        if (typeof member !== "function") {
          return member;
        }
        return (...args: unknown[]) => {
          const override = overrides.get(property);
          overrides.delete(property);
          const call = (override ?? member) as (...input: unknown[]) => unknown;
          return call.apply(object, args);
        };
      },
    });
    return {
      once<K extends keyof Modules>(key: K, override: Modules[K]) {
        overrides.set(key, override);
      },
      value,
    };
  }

  async function registered(...names: readonly string[]) {
    const { artifact, content, system } = await moduleFixture({
      files: {
        ...PROGRAM_FILES,
        "source/foundry.module.json": { bytes: JSON.stringify(VALID_MANIFEST) },
      },
    });
    const registry = new Modules({
      artifactOfContent: async (id) =>
        (await system.getContent(id))?.artifactId ?? null,
    });
    const module = defineModule({
      artifact,
      id: moduleIdSchema.parse("ownership"),
    });
    await registry.registerModule({ module });
    const versions = createModuleVersions({
      artifacts: system,
      store: registry,
    });
    const version = await versions.get({
      contentId: content.id,
      moduleId: module.id,
    });
    if (version === null) {
      throw new Error("Expected the published Version");
    }
    const ids: InstallationId[] = [];
    for (const name of names) {
      const id = installationIdSchema.parse(name);
      await registry.createInstallation({ id, now: T0, version });
      ids.push(id);
    }
    const faults = interceptable(registry);
    return {
      artifacts: system,
      faults,
      ids,
      registry,
      store: faults.value,
      version,
      versions,
    };
  }

  type Registered = Awaited<ReturnType<typeof registered>>;

  const rowOf = async (registry: Modules, id: InstallationId) =>
    (await registry.getGatewayContext(id))?.installation;

  const idleGateway: ModuleGateway = {
    connect: () =>
      Promise.resolve({
        close: () => Promise.resolve(),
        closed: new Promise<ModuleGatewayClose>(() => undefined),
        mode: "runtime" as const,
        publishCatalogChange: () => Promise.resolve(),
      }),
    connectDevelopment: () => Promise.reject(new Error("unused")),
  };

  function detachableRuntime(): ModuleProgramRuntimeAdapter {
    const handle = (
      runtimeInstanceId: ModuleProgramRuntimeHandle["runtimeInstanceId"]
    ): ModuleProgramRuntimeHandle => ({
      detach: () => Promise.resolve(),
      programOrigin: "http://program.test",
      runtimeInstanceId,
      stop: () => Promise.resolve(),
      transport: createIdleTransport().transport,
    });
    return {
      attach: ({ runtimeInstanceId }) =>
        Promise.resolve(handle(runtimeInstanceId)),
      start: () => {
        runtimes += 1;
        return Promise.resolve(
          handle(runtimeInstanceIdSchema.parse(`rt-ownership-${runtimes}`))
        );
      },
    };
  }

  function supervisorOver(
    host: Registered,
    input: {
      readonly gateway?: ModuleGateway;
      readonly now?: () => number;
      readonly ownership?: ModuleOwnershipPolicy;
      readonly runtime?: ModuleProgramRuntimeAdapter;
      readonly waitUntil?: WaitUntil;
    } = {}
  ) {
    return createModuleProgramSupervisor({
      files: createStubFiles(),
      gateway: input.gateway ?? idleGateway,
      removeContainer: () => Promise.resolve(),
      runtime: input.runtime ?? detachableRuntime(),
      stopRetainedContainer: () => Promise.resolve(),
      store: host.store,
      versions: host.versions,
      ...(input.now === undefined ? {} : { now: input.now }),
      ...(input.ownership === undefined ? {} : { ownership: input.ownership }),
      ...(input.waitUntil === undefined ? {} : { waitUntil: input.waitUntil }),
    });
  }

  function recoveryFor(
    host: Registered,
    supervisor: ReturnType<typeof supervisorOver>,
    now?: () => number
  ) {
    return createModuleRuntimeRecovery({
      store: host.store,
      supervisor,
      ...(now === undefined ? {} : { now }),
    });
  }

  async function leftActive(
    host: Registered,
    id: InstallationId,
    holder: string,
    leaseExpiresAt: number,
    runtime: string
  ) {
    const held = { holder, installationId: id, leaseExpiresAt, now: T0 };
    const started = await host.registry.startInstallation({
      ...held,
      by: "user",
      expectedGeneration: 0,
    });
    return await host.registry.settleInstallation({
      ...held,
      expectedGeneration: started.generation,
      runtimeInstanceId: runtimeInstanceIdSchema.parse(runtime),
      to: "active",
    });
  }

  async function replicas(
    name: string,
    ownershipA: ModuleOwnershipPolicy,
    ownershipB: ModuleOwnershipPolicy,
    renewal: { readonly realClock?: boolean } = {}
  ) {
    const host = await registered(`${name}-installation`);
    const [id] = host.ids;
    if (id === undefined) {
      throw new Error("Expected an Installation");
    }
    const driver = createCloudFakeDriver();
    const containerStore = new MemoryContainerStore();
    const { startService, stopService } = createServiceSpies();
    let clock = T0;
    const platformFor = (holder: string, ownership: ModuleOwnershipPolicy) =>
      createModulePlatform({
        artifacts: host.artifacts,
        containers: wrapContainerServices(
          createContainers({
            driver,
            holder,
            instanceLabel: `${name}-test`,
            mountTargetRoot: "/foundry",
            store: containerStore,
          }),
          startService,
          stopService
        ),
        fetch: () => Promise.resolve(new Response("ok")),
        files: createStubFiles(),
        lifetime: { ttlMs: 300_000, whenReleased: "keep" },
        ownership,
        providers: [],
        store: host.store,
        transport: {
          connect: () => Promise.resolve(createIdleTransport().transport),
        },
        ...(renewal.realClock === true ? {} : { now: () => clock }),
      });
    return {
      advance: (ms: number) => {
        clock += ms;
      },
      containerStopped: () => driver.handles[0]?.stopped,
      host,
      id,
      platformA: platformFor(`${name}-a`, ownershipA),
      platformB: platformFor(`${name}-b`, ownershipB),
      row: () => rowOf(host.registry, id),
    };
  }

  it("keeps renewing a live lease past its first expiry, even through a stop that could not be recorded, so another replica's recovery leaves it alone", async () => {
    const { host, id, platformA, row } = await replicas(
      "renewing",
      { holder: "replica-a", kind: "lease", renewIntervalMs: 10, ttlMs: 100 },
      { holder: "unused", kind: "lease", ttlMs: 100 },
      { realClock: true }
    );
    const started = await platformA.programs.start({
      expectedGeneration: 0,
      installationId: id,
      launch: programLaunch,
    });
    const firstLease = (await row())?.leaseExpiresAt ?? 0;
    expect(firstLease, "leased on start").toBeGreaterThan(0);

    host.faults.once("stopInstallation", () =>
      Promise.reject(new Error("store unavailable"))
    );
    await expect(
      platformA.programs.stop({ installationId: id, reason: "User stopped" }),
      "a stop whose claim cannot be recorded"
    ).rejects.toThrow("store unavailable");

    await vi.waitFor(
      async () => {
        expect(Date.now(), "past the first lease").toBeGreaterThan(firstLease);
        expect((await row())?.leaseExpiresAt, "renewed").toBeGreaterThan(
          firstLease
        );
      },
      { interval: 10, timeout: 5000 }
    );
    expect(
      await platformA.programs.active(id),
      "still running after the failed stop"
    ).not.toBeNull();

    const replicaB = supervisorOver(host, {
      ownership: { holder: "replica-b", kind: "lease", ttlMs: 100 },
    });
    expect(
      await recoveryFor(host, replicaB).recover(),
      "another replica's recovery"
    ).toEqual([]);
    expect(await row(), "left to its holder").toMatchObject({
      generation: started.generation,
      holder: "replica-a",
      status: "active",
    });

    await platformA.programs.stop({ installationId: id, reason: "done" });
    expect(await row(), "stopped once the store is back").toMatchObject({
      enabled: false,
      holder: null,
      status: "idle",
    });
    await replicaB.shutdown("done");
  });

  it("hands a lease-held Program between replicas only once its holder lets go or its lease runs out", async () => {
    const lease = {
      kind: "lease",
      renewIntervalMs: 30_000,
      ttlMs: 60_000,
    } as const;
    const handoff = await replicas(
      "handoff",
      { ...lease, holder: "iso-a" },
      { ...lease, holder: "iso-b" }
    );
    const { id, platformA, platformB, row } = handoff;

    const started = await platformA.programs.start({
      expectedGeneration: 0,
      installationId: id,
      launch: programLaunch,
    });
    await expect(
      platformB.programs.attach({ installationId: id }),
      "B attaching over A's live lease"
    ).rejects.toMatchObject({ code: "attach-failed" });
    expect(await row(), "still A's").toMatchObject({
      holder: "iso-a",
      status: "active",
    });

    await platformA.programs.detach({ installationId: id, reason: "turn-end" });
    await platformB.recovery.recover();
    expect(await row(), "detached, untouched by B's recovery").toMatchObject({
      generation: started.generation,
      holder: null,
      leaseExpiresAt: null,
      status: "detached",
    });

    expect(
      await platformB.programs.attach({ installationId: id }),
      "B attaches the same Program"
    ).toEqual(started);
    expect(await row(), "B's").toMatchObject({
      generation: started.generation,
      holder: "iso-b",
      status: "active",
    });
    await expect(
      platformA.programs.attach({ installationId: id }),
      "A attaching over B's live lease"
    ).rejects.toMatchObject({ code: "attach-failed" });

    handoff.advance(65_000);
    expect(
      await platformA.programs.attach({ installationId: id }),
      "A attaches once B's lease runs out"
    ).toEqual(started);
    expect(await row(), "A's again").toMatchObject({
      generation: started.generation,
      holder: "iso-a",
      status: "active",
    });

    await platformB.programs.shutdown("done-b");
    expect(await row(), "B's shutdown leaves A's Program").toMatchObject({
      holder: "iso-a",
      status: "active",
    });
    await platformA.programs.stop({ installationId: id, reason: "done-a" });
  });

  it.each([
    {
      a: { holder: "iso-a", kind: "lease", ttlMs: 60_000 },
      b: { holder: "iso-b", kind: "lease", ttlMs: 60_000 },
      kind: "lease",
    },
    {
      a: {
        kind: "process",
        liveness: { identity: () => liveA, isGone: () => false },
      },
      b: {
        kind: "process",
        liveness: { identity: () => liveB, isGone: () => false },
      },
      kind: "process",
    },
    { a: { kind: "single-host" }, b: { kind: "single-host" }, kind: "single" },
    {
      a: { holder: "custom-a", isOwnerDead: () => false, kind: "custom" },
      b: { holder: "custom-b", isOwnerDead: () => false, kind: "custom" },
      kind: "custom",
    },
  ] satisfies readonly {
    readonly a: ModuleOwnershipPolicy;
    readonly b: ModuleOwnershipPolicy;
    readonly kind: string;
  }[])(
    "leaves a detached Program running for another replica to attach or stop under $kind ownership",
    async ({ a, b, kind }) => {
      const handoff = await replicas(`detached-${kind}`, a, b);
      const { id, platformA, platformB, row } = handoff;
      const holderB = platformB.programs.ownership.holder;
      expect(holderB, "distinct holders").not.toBe(
        platformA.programs.ownership.holder
      );
      const recoverWithLaunch = () =>
        platformB.recovery.recover({
          launch: () => Promise.resolve(programLaunch),
        });

      const started = await platformA.programs.start({
        expectedGeneration: 0,
        installationId: id,
        launch: programLaunch,
      });
      await platformA.programs.detach({
        installationId: id,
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
      expect(await row(), "detached").toMatchObject(detached);

      expect(await recoverWithLaunch(), "recovery right away").toEqual([]);
      handoff.advance(65_000);
      expect(await recoverWithLaunch(), "recovery after a lease").toEqual([]);
      expect(
        await platformB.recovery.recover(),
        "recovery with no launch"
      ).toEqual([]);
      expect(await row(), "still detached").toMatchObject(detached);
      expect(handoff.containerStopped(), "still running").toBe(false);

      expect(
        await platformB.programs.attach({ installationId: id }),
        "attached by B"
      ).toEqual(started);
      expect(await row(), "B's").toMatchObject({
        generation: started.generation,
        holder: holderB,
        runtimeInstanceId: started.runtimeInstanceId,
        status: "active",
      });

      await platformB.programs.detach({
        installationId: id,
        reason: "turn-end",
      });
      await platformA.programs.stop({
        installationId: id,
        reason: "operator disabled",
      });
      expect(await row(), "stopped by A without attaching").toMatchObject({
        enabled: false,
        holder: null,
        runtimeInstanceId: null,
        status: "idle",
      });
      expect(handoff.containerStopped(), "container stopped").toBe(true);
      await platformA.programs.shutdown("done-a");
      await platformB.programs.shutdown("done-b");
    }
  );

  it("loses a recovery take-over to a holder that renews its lease between the read and the take-over", async () => {
    const host = await registered("renewed-installation");
    const [id] = host.ids;
    if (id === undefined) {
      throw new Error("Expected an Installation");
    }
    await leftActive(host, id, "replica-a", T0 - 1000, "rt-race");
    let renewed = false;
    host.faults.once("stopInstallation", async (input) => {
      await host.registry.renewInstallationLease({
        expectedGeneration: 1,
        holder: "replica-a",
        installationId: id,
        leaseExpiresAt: T0 + 60_000,
        now: T0,
      });
      renewed = input.by === "takeover";
      return host.registry.stopInstallation(input);
    });
    const replicaB = supervisorOver(host, {
      now: () => T0,
      ownership: { holder: "replica-b", kind: "lease", ttlMs: 60_000 },
    });

    expect(
      await recoveryFor(host, replicaB, () => T0).recover(),
      "recovery over the lapsed lease"
    ).toEqual([]);

    expect(renewed, "renewed during the take-over").toBe(true);
    expect(await rowOf(host.registry, id), "kept by its holder").toMatchObject({
      generation: 1,
      holder: "replica-a",
      leaseExpiresAt: T0 + 60_000,
      runtimeInstanceId: "rt-race",
      status: "active",
    });
    await replicaB.shutdown("done");
  });

  it("takes over only a holder whose process is known to be gone, treating unknown liveness and a holder without a lease as alive", async () => {
    const host = await registered("portable", "lease-less", "dead");
    const [portableId, leaseLessId, deadId] = host.ids;
    if (
      portableId === undefined ||
      leaseLessId === undefined ||
      deadId === undefined
    ) {
      throw new Error("Expected three Installations");
    }
    const startedBy = (id: InstallationId, holder: string) =>
      host.registry.startInstallation({
        by: "user",
        expectedGeneration: 0,
        holder,
        installationId: id,
        leaseExpiresAt: null,
        now: T0,
      });
    const recoverWith = async (ownership: ModuleOwnershipPolicy) => {
      const supervisor = supervisorOver(host, { now: () => T0, ownership });
      await recoveryFor(host, supervisor, () => T0).recover();
      await supervisor.shutdown("done");
      return supervisor.ownership.holder;
    };
    const portableOwner = createPortableProcess({
      id: () => "portable-alive",
      now: () => 1,
    });
    const portableHolder = encodeProcessHolder(portableOwner);
    expect(decodeProcessHolder(portableHolder), "holder round trip").toEqual(
      portableOwner
    );
    await startedBy(portableId, portableHolder);
    await startedBy(leaseLessId, "replica-without-lease");
    const stillStarting = async (stage: string) => {
      expect(await rowOf(host.registry, portableId), stage).toMatchObject({
        generation: 1,
        holder: portableHolder,
        status: "starting",
      });
      expect(await rowOf(host.registry, leaseLessId), stage).toMatchObject({
        generation: 1,
        holder: "replica-without-lease",
        status: "starting",
      });
    };

    expect(
      await recoverWith({ kind: "process", liveness: PORTABLE_OWNER_LIVENESS }),
      "a portable recoverer's own holder"
    ).not.toBe(portableHolder);
    await stillStarting("after a recovery that cannot tell liveness");

    expect(
      await recoverWith({ holder: "replica-b", kind: "lease", ttlMs: 60_000 }),
      "a lease recoverer's holder"
    ).toBe("replica-b");
    await stillStarting("after a lease recovery");

    const deadOwner = createPortableProcess({ id: () => "dead", now: () => 2 });
    await startedBy(deadId, encodeProcessHolder(deadOwner));
    const liveness: OwnerLiveness = {
      identity: () => liveA,
      isGone: (owner) => owner.started === deadOwner.started,
    };
    await recoverWith({ kind: "process", liveness });

    expect(
      await rowOf(host.registry, deadId),
      "a gone process taken over"
    ).toMatchObject({
      enabled: true,
      generation: 2,
      holder: null,
      startAttempts: 1,
      status: "idle",
    });
    await stillStarting("after a recovery that knows one process is gone");
  });

  it("lets a detach finish while another Program's unexpected close is still tearing down, and settles that one idle with one attempt spent", async () => {
    const host = await registered("dropped", "detaching");
    const [droppedId, detachingId] = host.ids;
    if (droppedId === undefined || detachingId === undefined) {
      throw new Error("Expected two Installations");
    }
    const droppedClosed = Promise.withResolvers<ModuleGatewayClose>();
    const detachingClosed = Promise.withResolvers<ModuleGatewayClose>();
    const droppedStop = Promise.withResolvers<void>();
    const tracked: Promise<unknown>[] = [];
    const supervisor = supervisorOver(host, {
      gateway: {
        connect: ({ runtime }) =>
          Promise.resolve({
            close: () => {
              if (runtime.installationId === detachingId) {
                detachingClosed.resolve({
                  code: "transport-closed",
                  reason: "detached",
                });
              }
              return Promise.resolve();
            },
            closed:
              runtime.installationId === droppedId
                ? droppedClosed.promise
                : detachingClosed.promise,
            mode: "runtime" as const,
            publishCatalogChange: () => Promise.resolve(),
          }),
        connectDevelopment: () => Promise.reject(new Error("unused")),
      },
      ownership: { holder: "iso-race", kind: "lease", ttlMs: 60_000 },
      runtime: {
        start: ({ installationId: id }) => {
          runtimes += 1;
          return Promise.resolve({
            detach: () => Promise.resolve(),
            programOrigin: "http://127.0.0.1:3000",
            runtimeInstanceId: runtimeInstanceIdSchema.parse(
              `rt-race-${runtimes}`
            ),
            stop: () =>
              id === droppedId ? droppedStop.promise : Promise.resolve(),
            transport: createIdleTransport().transport,
          });
        },
      },
      waitUntil: (promise) => {
        tracked.push(promise);
      },
    });
    for (const id of [droppedId, detachingId]) {
      await supervisor.start({
        expectedGeneration: 0,
        installationId: id,
        launch: filelessLaunch,
      });
    }

    droppedClosed.resolve({
      code: "transport-closed",
      reason: "Socket dropped",
    });
    await vi.waitFor(() => {
      expect(tracked.length, "teardown tracked").toBeGreaterThan(0);
    });
    await expect(
      Promise.race([
        supervisor.detach({ installationId: detachingId, reason: "turn-end" }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("detach deadlocked")), 500)
        ),
      ]),
      "a detach during the teardown"
    ).resolves.toBeUndefined();
    expect(await rowOf(host.registry, detachingId), "detached").toMatchObject({
      holder: null,
      status: "detached",
    });

    droppedStop.resolve();
    await Promise.all(tracked);
    await supervisor.shutdown("done");
    expect(
      await rowOf(host.registry, droppedId),
      "the dropped Program settled"
    ).toMatchObject({
      enabled: true,
      holder: null,
      startAttempts: 1,
      status: "idle",
    });
  });

  it("gives each single-host boot its own holder, so recovery takes over only the other boot's rows and the stale boot's shutdown leaves them alone", async () => {
    const host = await registered("first-boot", "second-boot");
    const [firstId, secondId] = host.ids;
    if (firstId === undefined || secondId === undefined) {
      throw new Error("Expected two Installations");
    }
    const first = supervisorOver(host);
    const second = supervisorOver(host);
    const secondHolder = second.ownership.holder;
    expect(first.ownership.holder, "distinct holders").not.toBe(secondHolder);
    await first.start({
      expectedGeneration: 0,
      installationId: firstId,
      launch: filelessLaunch,
    });
    await second.start({
      expectedGeneration: 0,
      installationId: secondId,
      launch: filelessLaunch,
    });
    const secondRow = await rowOf(host.registry, secondId);
    expect(secondRow, "second boot's own").toMatchObject({
      holder: secondHolder,
      status: "active",
    });
    const recovery = recoveryFor(host, second);

    await recovery.recover();
    expect(
      await rowOf(host.registry, firstId),
      "first boot's taken over"
    ).toMatchObject({
      enabled: true,
      generation: 2,
      holder: null,
      runtimeInstanceId: null,
      startAttempts: 0,
      status: "idle",
    });
    expect(
      await rowOf(host.registry, secondId),
      "own row untouched by recovery"
    ).toEqual(secondRow);

    expect(
      await recovery.recover({ launch: () => Promise.resolve(filelessLaunch) }),
      "a recovery that relaunches"
    ).toEqual([{ installationId: firstId, kind: "started" }]);
    const relaunched = {
      generation: 3,
      holder: secondHolder,
      status: "active",
    };
    expect(
      await rowOf(host.registry, firstId),
      "relaunched by the second boot"
    ).toMatchObject(relaunched);
    expect(
      await rowOf(host.registry, secondId),
      "own row untouched by a relaunch"
    ).toEqual(secondRow);

    await first.shutdown("stale boot");
    expect(
      await rowOf(host.registry, firstId),
      "after the stale boot's shutdown"
    ).toMatchObject(relaunched);
    await second.shutdown("done");
  });

  it("makes a restarted lease replica with the same holder name wait out its old lease before taking the row over", async () => {
    const host = await registered("same-holder");
    const [id] = host.ids;
    if (id === undefined) {
      throw new Error("Expected an Installation");
    }
    let clock = T0;
    const oldLease = T0 + 60_000;
    await leftActive(host, id, "replica-a", oldLease, "rt-old-boot");
    const restarted = supervisorOver(host, {
      now: () => clock,
      ownership: {
        holder: "replica-a",
        kind: "lease",
        renewIntervalMs: 30_000,
        ttlMs: 60_000,
      },
    });
    expect(restarted.ownership.holder, "same holder name").toBe("replica-a");
    const recovery = recoveryFor(host, restarted, () => clock);

    clock += 30_000;
    await recovery.recover();
    expect(
      await rowOf(host.registry, id),
      "inside the old lease"
    ).toMatchObject({
      generation: 1,
      holder: "replica-a",
      leaseExpiresAt: oldLease,
      runtimeInstanceId: "rt-old-boot",
      status: "active",
    });

    clock += 31_000;
    await recovery.recover();
    expect(await rowOf(host.registry, id), "after the old lease").toMatchObject(
      {
        enabled: true,
        generation: 2,
        holder: null,
        leaseExpiresAt: null,
        runtimeInstanceId: null,
        status: "idle",
      }
    );
    await restarted.shutdown("done");
  });
});

describe("cloud runtime", () => {
  const memoryDb = libsqlDatabases("memory");
  const hosts: PlatformHost[] = [];
  const platforms: ReturnType<typeof createModulePlatform>[] = [];
  const kept: ModuleProgramLaunch = {
    ...launch,
    lifetime: { whenReleased: "keep" },
  };
  const HOUR = 3_600_000;

  async function host() {
    const created = await platformHost();
    hosts.push(created);
    return created;
  }

  function replica(
    h: PlatformHost,
    ownership: NonNullable<
      Parameters<typeof createModulePlatform>[0]["ownership"]
    >
  ) {
    const platform = createModulePlatform({
      artifacts: h.artifacts,
      checkouts: h.checkouts,
      containers: h.containers.value,
      fetch: h.fetch,
      files: h.files.value,
      ownership,
      providers: [weatherProvider],
      store: h.store.value,
      transport: h.transport.value,
    });
    platforms.push(platform);
    return platform;
  }

  afterEach(async () => {
    await Promise.all(
      platforms
        .splice(0)
        .map((platform) => platform.programs.shutdown("test complete"))
    );
    await Promise.all(hosts.splice(0).map((created) => created.dispose()));
  });

  it("detaches to a row nobody holds while a committed lease renewal is still answering", async () => {
    const h = await host();
    const { programs } = replica(h, {
      holder: "replica-a",
      kind: "lease",
      renewIntervalMs: 5,
      ttlMs: HOUR,
    });
    const runtime = await programs.start({
      expectedGeneration: h.installation.generation,
      installationId: forecastInstallationId,
      launch: kept,
    });
    const committed = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    h.store.once("renewInstallationLease", async (input) => {
      const renewed = await h.registry.renewInstallationLease(input);
      committed.resolve();
      await answer.promise;
      return renewed;
    });
    await committed.promise;

    try {
      await programs.detach({
        installationId: forecastInstallationId,
        reason: "handoff",
      });
      const detached = {
        enabled: true,
        holder: null,
        leaseExpiresAt: null,
        runtimeInstanceId: runtime.runtimeInstanceId,
        status: "detached",
      };
      expect(await h.row(), "after detach").toMatchObject(detached);
      answer.resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await h.row(), "after the late renewal answer").toMatchObject(
        detached
      );
    } finally {
      answer.resolve();
    }
  });

  it("refuses to start over another replica's live Program without stopping its container", async () => {
    const h = await host();
    const now = Date.now();
    const held = {
      holder: "replica-a",
      installationId: forecastInstallationId,
      now,
    } as const;
    const starting = await h.registry.startInstallation({
      ...held,
      by: "user",
      expectedGeneration: h.installation.generation,
      leaseExpiresAt: now + HOUR,
    });
    const container = await h.sandbox.start({});
    await h.registry.setInstallationContainerId({
      containerId: container.id,
      expectedGeneration: starting.generation,
      installationId: forecastInstallationId,
      now,
    });
    const active = await h.registry.settleInstallation({
      ...held,
      expectedGeneration: starting.generation,
      leaseExpiresAt: now + HOUR,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("replica-a-runtime"),
      to: "active",
    });
    const replicaB = replica(h, {
      holder: "replica-b",
      kind: "lease",
      ttlMs: 60_000,
    });

    await expect(
      replicaB.programs.start({
        expectedGeneration: active.generation,
        installationId: forecastInstallationId,
        launch: kept,
      })
    ).rejects.toMatchObject({ code: "already-active" });

    expect(h.events, "container stops").toEqual([]);
    expect(h.liveHandles(), "containers").toHaveLength(1);
    expect(h.services, "Program services").toEqual([]);
    expect(await h.row(), "replica A's row").toEqual(active);
  });

  it.each([
    ["the store is down", "outage"],
    ["renewals hang", "hang"],
  ] as const)(
    "fences its own Program once its lease runs out while %s",
    async (_story, fault) => {
      const h = await host();
      if (fault === "outage") {
        const outage = () => {
          h.store.once("renewInstallationLease", outage);
          return Promise.reject(new Error("database unavailable"));
        };
        h.store.once("renewInstallationLease", outage);
      } else {
        h.store.once(
          "renewInstallationLease",
          () => new Promise(() => undefined)
        );
      }
      const { programs } = replica(h, {
        holder: "replica-a",
        kind: "lease",
        renewIntervalMs: 30,
        ttlMs: 200,
      });

      await programs.start({
        expectedGeneration: h.installation.generation,
        installationId: forecastInstallationId,
        launch: kept,
      });
      expect(
        await programs.active(forecastInstallationId),
        "while leased"
      ).not.toBe(null);

      await expect
        .poll(() => programs.active(forecastInstallationId), {
          interval: 20,
          timeout: 2000,
        })
        .toBeNull();
    }
  );

  it("keeps Installation ids that differ only in case and punctuation on separate volumes", async () => {
    const h = await host();
    const driver = createCloudFakeDriver();
    const { startService, stopService } = createServiceSpies();
    const containers = wrapContainerServices(
      createContainers({
        driver,
        instanceLabel: "volume-names",
        mountTargetRoot: "/foundry",
        store: new MemoryContainerStore(),
      }),
      startService,
      stopService
    );
    const runtime = createContainerModuleProgramRuntime({
      artifacts: h.artifacts,
      containers,
      fetch: h.fetch,
      store: h.store.value,
      transport: h.transport.value,
    });

    try {
      for (const name of ["Tenant/A", "tenant-a"]) {
        const id = installationIdSchema.parse(name);
        const installation = await ensureInstallation({
          installationId: id,
          now: 0,
          store: h.registry,
          version: h.v1,
        });
        await runtime.start({
          files: { installationId: id },
          generation: installation.generation,
          installationId: id,
          launch,
          version: h.v1,
        });
      }
      const volumes = driver.handles.map(
        (handle) =>
          handle.spec.mounts.find((mount) => mount.target === "/foundry/files")
            ?.source
      );

      expect(volumes, "both mounted on volumes").toEqual([
        expect.objectContaining({ kind: "volume" }),
        expect.objectContaining({ kind: "volume" }),
      ]);
      expect(volumes[0], "distinct volumes").not.toEqual(volumes[1]);
    } finally {
      await containers.shutdown();
    }
  });

  it("closes a session whose Program stream only ends once its transport closes", async () => {
    const running = await runningInstallation([]);
    const transportClosed = Promise.withResolvers<void>();
    let closeCalls = 0;
    async function* frames() {
      yield { kind: "ready", mode: "runtime", protocol: 1 } as const;
      await transportClosed.promise;
    }
    const transport: ModuleTransport = {
      close: () => {
        closeCalls += 1;
        transportClosed.resolve();
        return Promise.resolve();
      },
      closed: transportClosed.promise,
      incoming: frames(),
      send: () => Promise.resolve(),
    };
    const session = await createModuleGateway({
      handshakeTimeoutMs: 500,
      heartbeatIntervalMs: 500,
      store: running.store,
    }).connect({ capabilities: [], runtime: running.runtime, transport });

    await session.close("shutdown");

    expect(closeCalls, "transport closes").toBe(1);
    expect(await session.closed, "session closed").toEqual({
      code: "requested",
      reason: "shutdown",
    });
  });

  it("refuses a guarded write that a store without transactions cannot make atomic, writing nothing", async () => {
    const database = await memoryDb.open();
    const withoutTransactions = new Proxy(database, {
      get(target, property, receiver) {
        if (property === "transaction") {
          return () => Promise.reject(new Error("no interactive transactions"));
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ModuleDatabase;
    const store = new SqliteModuleStore({
      database: withoutTransactions,
      maintainPositions: false,
      maxParameters: 99,
      scope: "without-transactions",
      transactions: false,
    });
    const a = {
      artifactId: "a-1" as ArtifactId,
      id: moduleIdSchema.parse("a"),
    };
    const b = {
      artifactId: "b-1" as ArtifactId,
      id: moduleIdSchema.parse("b"),
    };
    await store.commit({ putModules: [a, b] });

    await expect(
      store.commit({
        preconditions: { moduleArtifactIds: { [a.id]: a.artifactId } },
        putModules: [{ ...b, artifactId: "b-2" as ArtifactId }],
      }),
      "guard on another row"
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    await expect(
      store.commit({
        preconditions: {
          moduleArtifactIds: { [a.id]: a.artifactId, [b.id]: b.artifactId },
        },
        putModules: [
          { ...a, artifactId: "a-2" as ArtifactId },
          { ...b, artifactId: "b-2" as ArtifactId },
        ],
      }),
      "guards on two rows"
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    expect(
      [await store.getModule(a.id), await store.getModule(b.id)],
      "after the refusals"
    ).toEqual([a, b]);

    await store.commit({
      preconditions: { moduleArtifactIds: { [a.id]: a.artifactId } },
      putModules: [{ ...a, artifactId: "a-2" as ArtifactId }],
    });
    expect(await store.getModule(a.id), "guard on its own row").toEqual({
      ...a,
      artifactId: "a-2",
    });
  });
});

const CONTAINER_EGRESS_CUT = /egress has been cut/;
const CONTAINER_CONTAINMENT_FAILED = /containment failed/;

describe("containers", () => {
  const hosts: PlatformHost[] = [];

  const BOUNDED_KEEP = { ttlMs: 120_000, whenReleased: "keep" } as const;

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(hosts.splice(0).map((created) => created.dispose()));
  });

  async function networkedHost() {
    const h = await platformHost({ capabilities: [], extra: NETWORKED });
    hosts.push(h);
    await h.grantNetwork(API_DESTINATIONS);
    return h;
  }

  function recordingPermits(h: PlatformHost) {
    const { authorization } = h.registry;
    const signals: AbortSignal[] = [];
    const recording = Object.create(authorization, {
      authorize: {
        value: async (...args: Parameters<typeof authorization.authorize>) => {
          const outcome = await authorization.authorize(...args);
          if (outcome.kind === "permitted") {
            signals.push(outcome.permit.signal);
          }
          return outcome;
        },
      },
    }) as typeof authorization;
    return { authorization: recording, signals };
  }

  function withoutStop(h: PlatformHost) {
    const { stop: _stop, ...rest } = h.containers.value;
    return rest;
  }

  function closeFails(container: Container, error: Error): Container {
    return Object.create(container, {
      close: {
        configurable: true,
        value: async () => {
          await container.close();
          throw error;
        },
      },
    }) as Container;
  }

  function stopEvents(h: PlatformHost) {
    return h.events.filter((event) => event.startsWith("stop "));
  }

  async function released(
    h: PlatformHost,
    runtime: ReturnType<PlatformHost["runtime"]>,
    lifetime: typeof BOUNDED_KEEP | undefined
  ) {
    const handle = await runtime.start({
      ...h.runtimeInput(h.v1, 0),
      launch: {
        ...h.runtimeInput(h.v1, 0).launch,
        ...(lifetime === undefined ? {} : { lifetime }),
      },
    });
    if (lifetime === undefined) {
      await handle.stop("stopped");
    } else {
      await handle.detach?.("handoff");
    }
    const row = await h.row();
    const { attach } = runtime;
    if (attach === undefined || row === undefined) {
      throw new Error("Expected an attachable container runtime and a row");
    }
    return {
      attach: () =>
        attach({
          containerId: handle.runtimeInstanceId,
          generation: row.generation,
          installationId: forecastInstallationId,
          runtimeInstanceId: handle.runtimeInstanceId,
          version: h.v1,
        }),
      containerId: handle.runtimeInstanceId,
    };
  }

  it("releases a reattached container without stopping it when its Gateway connection fails, and gives back its network permit", async () => {
    for (const [name, lifetime, status] of [
      ["stops on release", undefined, "stopped"],
      ["kept on release", BOUNDED_KEEP, "running"],
    ] as const) {
      const h = await networkedHost();
      const permits = recordingPermits(h);
      const runtime = h.runtime({ authorization: permits.authorization });
      const subject = await released(h, runtime, lifetime);
      const connectError = new Error("gateway refused");
      h.transport.once("connect", () => Promise.reject(connectError));

      await expect(subject.attach(), `${name}: attach`).rejects.toBe(
        connectError
      );

      expect(stopEvents(h), `${name}: never stopped`).toEqual([]);
      expect(h.liveHandles(), `${name}: driver`).toHaveLength(
        status === "running" ? 1 : 0
      );
      expect(
        (await h.sandbox.get(subject.containerId))?.status,
        `${name}: container`
      ).toBe(status);
      await h.revokeAll("revoked after the failed attach");
      expect(
        permits.signals.at(-1)?.aborted,
        `${name}: permit already given back`
      ).toBe(false);
    }

    const h = await networkedHost();
    const runtime = h.runtime();
    const subject = await released(h, runtime, undefined);
    const connectError = new Error("gateway refused");
    const closeError = new Error("close failed");
    h.transport.once("connect", () => Promise.reject(connectError));
    h.containers.once("open", async (id, signal) =>
      closeFails(await h.containers.value.open(id, signal), closeError)
    );

    const failure: unknown = await subject
      .attach()
      .catch((error: unknown) => error);

    expect(failure, "failed release").toBeInstanceOf(ModuleRuntimeCleanupError);
    expect(failure, "both failures").toMatchObject({
      cause: { errors: [connectError, closeError] },
    });
  });

  it("turns down a detach it cannot honor with a rejection, never a throw", async () => {
    const h = await networkedHost();
    const handle = await h.runtime().start(h.runtimeInput(h.v1, 0));

    let pending: Promise<void> | undefined;
    expect(() => {
      pending = handle.detach?.("handoff");
    }, "call").not.toThrow();
    await expect(pending, "outcome").rejects.toMatchObject({
      code: "detach-unsupported",
    });

    await handle.stop("stopped");
    expect(h.liveHandles(), "after stop").toEqual([]);
  });

  it("stops a kept container on stop even when closing it fails, and only closes one that stops on release", async () => {
    const closeError = new Error("close failed");
    const stopError = new Error("stop failed");

    const closing = await networkedHost();
    closing.containers.once("start", async (spec, signal) =>
      closeFails(await closing.containers.value.start(spec, signal), closeError)
    );
    const kept = await closing
      .runtime({ lifetime: BOUNDED_KEEP })
      .start(closing.runtimeInput(closing.v1, 0));
    await expect(kept.stop("stopped"), "close fails").rejects.toMatchObject({
      cause: closeError,
    });
    expect(stopEvents(closing), "still stopped").toEqual([
      `stop ${kept.runtimeInstanceId}`,
    ]);
    expect(
      (await closing.sandbox.get(kept.runtimeInstanceId))?.status,
      "kept container after stop"
    ).toBe("stopped");

    const both = await networkedHost();
    both.containers.once("start", async (spec, signal) =>
      closeFails(await both.containers.value.start(spec, signal), closeError)
    );
    both.containers.once("stop", () => Promise.reject(stopError));
    const failing = await both
      .runtime({ lifetime: BOUNDED_KEEP })
      .start(both.runtimeInput(both.v1, 0));
    const failure: unknown = await failing
      .stop("stopped")
      .catch((error: unknown) => error);
    expect(failure, "close and stop fail").toBeInstanceOf(AggregateError);
    const { cause } = failure as AggregateError;
    expect(cause, "cause").toBeInstanceOf(AggregateError);
    expect((cause as AggregateError).errors, "both failures").toEqual([
      closeError,
      stopError,
    ]);

    const plain = await networkedHost();
    const handle = await plain.runtime().start(plain.runtimeInput(plain.v1, 0));
    await handle.stop("stopped");
    expect(stopEvents(plain), "stops on release").toEqual([]);
    expect(plain.liveHandles(), "closed").toEqual([]);
  });

  it("refuses to reattach a kept container whose network Grant was revoked, and says whether its egress was cut", async () => {
    const stopError = new Error("stop failed");
    const cases = [
      [
        "stopped",
        (_h: PlatformHost) => undefined,
        CONTAINER_EGRESS_CUT,
        undefined,
      ],
      [
        "stop fails",
        (h: PlatformHost) =>
          h.containers.once("stop", () => Promise.reject(stopError)),
        CONTAINER_CONTAINMENT_FAILED,
        stopError,
      ],
      [
        "driver cannot stop",
        undefined,
        CONTAINER_CONTAINMENT_FAILED,
        undefined,
      ],
    ] as const;
    for (const [name, arrange, message, cause] of cases) {
      const h = await networkedHost();
      const runtime = h.runtime({
        lifetime: BOUNDED_KEEP,
        ...(arrange === undefined ? { containers: withoutStop(h) } : {}),
      });
      const subject = await released(h, runtime, BOUNDED_KEEP);
      await h.revokeAll("revoked while detached");
      arrange?.(h);
      const opened = vi.fn();
      h.containers.once("open", (id, signal) => {
        opened(id);
        return h.containers.value.open(id, signal);
      });

      const failure: unknown = await subject
        .attach()
        .catch((error: unknown) => error);

      expect(failure, `${name}: error`).toBeInstanceOf(
        ModuleProgramRuntimeError
      );
      expect(failure, `${name}: reason`).toMatchObject({
        code: "network-unauthorized",
        message: expect.stringMatching(message) as unknown,
      });
      expect((failure as Error).cause, `${name}: cause`).toBe(cause);
      expect(opened, `${name}: never reopened`).not.toHaveBeenCalled();
      expect(
        (await h.sandbox.get(subject.containerId))?.status,
        `${name}: container`
      ).toBe(
        arrange === undefined || cause !== undefined ? "running" : "stopped"
      );
    }
  });

  it("warns when the egress cut after a revoke cannot stop a reattached kept container", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const stopError = new Error("stop failed");
    for (const [name, driverStops] of [
      ["stop fails", true],
      ["driver cannot stop", false],
    ] as const) {
      const h = await networkedHost();
      const runtime = h.runtime({
        lifetime: BOUNDED_KEEP,
        ...(driverStops ? {} : { containers: withoutStop(h) }),
      });
      const subject = await released(h, runtime, BOUNDED_KEEP);
      await subject.attach();
      if (driverStops) {
        h.containers.once("stop", () => Promise.reject(stopError));
      }

      await h.revokeAll("network revoked while attached");

      await vi.waitFor(() => {
        expect(warn, `${name}: warned`).toHaveBeenCalledWith(
          expect.stringContaining(subject.containerId),
          driverStops ? stopError : expect.any(Error)
        );
      });
      expect(
        (await h.sandbox.get(subject.containerId))?.status,
        `${name}: still running`
      ).toBe("running");
    }
  });
});

describe("store races and limits", () => {
  const memory = libsqlDatabases("memory");
  const INSTALLATION = "inst" as InstallationId;
  const RUNTIME = "runtime" as RuntimeInstanceId;
  const PROTO = "__proto__";

  function module(id: string): Module {
    return { artifactId: `artifact-${id}` as ArtifactId, id: id as ModuleId };
  }

  function installation(id: string, owner: Module): StoredInstallation {
    return {
      installation: {
        containerId: null,
        contentId: "content" as ContentId,
        createdAt: 0,
        enabled: false,
        generation: 0,
        holder: null,
        id: id as InstallationId,
        leaseExpiresAt: null,
        moduleId: owner.id,
        runtimeInstanceId: null,
        startAttempts: 0,
        status: "idle",
        updatedAt: 0,
      },
    };
  }

  function keyed<T>(id: string, value: T): Record<string, T> {
    return Object.fromEntries([[id, value]]);
  }

  function withoutTransaction(
    store: ModuleStore,
    getInstallation: ModuleStore["getInstallation"] = (id) =>
      store.getInstallation(id)
  ): ModuleStore {
    return {
      commit: (write) => store.commit(write),
      getInstallation,
      getManifest: (contentId) => store.getManifest(contentId),
      getModule: (id) => store.getModule(id),
      listInstallations: (query) => store.listInstallations(query),
      listManifests: (query) => store.listManifests(query),
      listModules: (query) => store.listModules(query),
    };
  }

  function pausedAfterRead(store: ModuleStore) {
    const read = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const registry = new Modules({
      store: withoutTransaction(store, async (id) => {
        const row = await store.getInstallation(id);
        read.resolve();
        await gate.promise;
        return row;
      }),
    });
    return { read: read.promise, registry, release: () => gate.resolve() };
  }

  async function seeded(store: ModuleStore): Promise<Modules> {
    const owner = module("owner");
    const registered = new Modules({ store: withoutTransaction(store) });
    await registered.registerModule({ module: owner });
    await registered.createInstallation({
      id: INSTALLATION,
      now: 0,
      version: {
        artifactId: owner.artifactId,
        contentId: "content" as ContentId,
        moduleId: owner.id,
      },
    });
    return registered;
  }

  async function started(store: ModuleStore): Promise<Modules> {
    const registered = await seeded(store);
    await registered.startInstallation({
      by: "user",
      expectedGeneration: 0,
      holder: "a",
      installationId: INSTALLATION,
      leaseExpiresAt: 1000,
      now: 1,
    });
    return registered;
  }

  async function stored(store: ModuleStore) {
    return (await store.getInstallation(INSTALLATION))?.installation;
  }

  const STORES: [string, () => Promise<ModuleStore>][] = [
    ["MemoryModuleStore", () => Promise.resolve(new MemoryModuleStore())],
    [
      "SqliteModuleStore without transactions",
      async () =>
        new SqliteModuleStore({
          database: await memory.open(),
          scope: "d1",
          transactions: false,
        }),
    ],
  ];

  describe.each(STORES)(
    "over %s, with no transaction around a command",
    (_, open) => {
      it("refuses a container link read before a lease renewal or a take-over, and lands one read after them", async () => {
        const store = await open();
        const owner = await started(store);

        const beforeRenewal = pausedAfterRead(store);
        const linkBeforeRenewal =
          beforeRenewal.registry.setInstallationContainerId({
            containerId: "container",
            expectedGeneration: 1,
            installationId: INSTALLATION,
            now: 3,
          });
        await beforeRenewal.read;
        await owner.renewInstallationLease({
          expectedGeneration: 1,
          holder: "a",
          installationId: INSTALLATION,
          leaseExpiresAt: 5000,
          now: 2,
        });
        beforeRenewal.release();
        await expect(
          linkBeforeRenewal,
          "a link read before the renewal"
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
        expect(await stored(store), "after the renewal").toMatchObject({
          containerId: null,
          leaseExpiresAt: 5000,
        });

        await owner.settleInstallation({
          expectedGeneration: 1,
          holder: "a",
          installationId: INSTALLATION,
          leaseExpiresAt: 1000,
          now: 4,
          runtimeInstanceId: RUNTIME,
          to: "active",
        });
        const beforeTakeOver = pausedAfterRead(store);
        const linkBeforeTakeOver =
          beforeTakeOver.registry.setInstallationContainerId({
            containerId: "container",
            expectedGeneration: 1,
            installationId: INSTALLATION,
            now: 6,
          });
        await beforeTakeOver.read;
        await owner.attachInstallation({
          expectedGeneration: 1,
          expectedHolder: "a",
          expectedLeaseExpiresAt: 1000,
          holder: "b",
          installationId: INSTALLATION,
          leaseExpiresAt: 2000,
          now: 5,
          runtimeInstanceId: RUNTIME,
        });
        beforeTakeOver.release();
        await expect(
          linkBeforeTakeOver,
          "a link read before the take-over"
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
        expect(await stored(store), "after the take-over").toMatchObject({
          containerId: null,
          holder: "b",
        });

        expect(
          await owner.setInstallationContainerId({
            containerId: "container",
            expectedGeneration: 1,
            installationId: INSTALLATION,
            now: 7,
          }),
          "an uncontended link"
        ).toMatchObject({
          containerId: "container",
          holder: "b",
          leaseExpiresAt: 2000,
        });
      });

      it("keeps the user's stop when the holder settles from an earlier read", async () => {
        const store = await open();
        const owner = await started(store);
        await owner.settleInstallation({
          expectedGeneration: 1,
          holder: "a",
          installationId: INSTALLATION,
          leaseExpiresAt: 1000,
          now: 2,
          runtimeInstanceId: RUNTIME,
          to: "active",
        });
        const stopping = await owner.stopInstallation({
          by: "release",
          expectedGeneration: 1,
          holder: "a",
          installationId: INSTALLATION,
          leaseExpiresAt: 1000,
          now: 3,
        });

        const holder = pausedAfterRead(store);
        const settle = holder.registry.settleInstallation({
          expectedGeneration: stopping.generation,
          holder: "a",
          installationId: INSTALLATION,
          now: 5,
          to: "stopped",
        });
        await holder.read;
        await owner.stopInstallation({
          by: "user",
          expectedGeneration: stopping.generation,
          holder: "b",
          installationId: INSTALLATION,
          leaseExpiresAt: null,
          now: 4,
        });
        holder.release();

        await expect(
          settle,
          "the holder's settle from before the stop"
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
        expect(await stored(store), "after the user's stop").toMatchObject({
          enabled: false,
          holder: "a",
          status: "stopping",
        });
      });

      it("lets one of two registries starting the same Installation at once claim it", async () => {
        const store = await open();
        await seeded(store);
        const start = (holder: string, now: number) =>
          new Modules({ store: withoutTransaction(store) }).startInstallation({
            by: "user",
            expectedGeneration: 0,
            holder,
            installationId: INSTALLATION,
            leaseExpiresAt: null,
            now,
          });

        const outcomes = await Promise.allSettled([
          start("replica-a", 1),
          start("replica-b", 2),
        ]);

        expect(
          outcomes.map((outcome) => outcome.status).sort(),
          "outcomes"
        ).toEqual(["fulfilled", "rejected"]);
        expect(
          outcomes.flatMap((outcome) =>
            outcome.status === "rejected" ? [outcome.reason] : []
          )[0],
          "the loser"
        ).toBeInstanceOf(ModuleStoreConflictError);
        expect(await stored(store), "after the race").toMatchObject({
          generation: 1,
          status: "starting",
        });
      });
    }
  );

  it("checks memory store preconditions keyed by __proto__ against the rows they name", async () => {
    const store = new MemoryModuleStore();
    const owner = module("owner");
    await store.commit({
      putInstallations: [installation(PROTO, owner)],
      putModules: [owner, module(PROTO)],
    });
    const other = { putModules: [module("other")] };

    await expect(
      store.commit({
        ...other,
        preconditions: { installationGenerations: keyed(PROTO, null) },
      }),
      "an absent-generation precondition over an existing Installation"
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    await expect(
      store.commit({
        ...other,
        preconditions: { moduleArtifactIds: keyed(PROTO, null) },
      }),
      "an absent-artifact precondition over an existing Module"
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    await expect(
      new MemoryModuleStore().commit({
        ...other,
        preconditions: { installationLeases: keyed(PROTO, { generation: 0 }) },
      }),
      "a lease precondition over a missing Installation"
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    expect(await store.getModule("other" as ModuleId), "after them").toBeNull();
  });
});
