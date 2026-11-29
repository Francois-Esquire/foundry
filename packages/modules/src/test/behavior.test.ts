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
import type {
  ArtifactId,
  Content,
  ContentId,
  EntryInputs,
  FileInputs,
} from "@foundry/artifacts";
import { Artifacts, artifactIdSchema, digestTree } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { interceptCommits } from "@foundry/artifacts/testing";
import type { StorageNode } from "@foundry/core/storage";
import { digestJson } from "@foundry/lib/digest";
import type { Installation, InstallationId, Module } from "@foundry/modules";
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
  importModulePackage,
  installationIdSchema,
  installationSchema,
  isStrictModuleManifest,
  MODULE_CONTENT_MANIFEST_PATH,
  MODULE_MIME,
  MODULE_SETTING_HOST_POLICY,
  MODULE_SOURCE_LIMITS,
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
  requireModuleSettings,
  resolveModuleSettings,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import {
  createModuleCapabilityCatalog,
  createModuleGateway,
  createModuleGatewayRuntimeDispatcher,
  type ModuleCapabilityProvider,
  ModuleGatewayContractError,
  type ModuleGatewayDispatchResult,
  type ModuleGatewayInvocationFrame,
} from "@foundry/modules/gateway";
import {
  createModuleCheckouts,
  createModuleSelectedCheckouts,
  ModuleInstallationFilesError,
} from "@foundry/modules/node";
import { buildModuleSdkPack } from "@foundry/modules/sdk";
import type {
  ModuleStore,
  ModuleStoreWrite,
  StoredInstallation,
} from "@foundry/modules/store";
import { MemoryModuleStore } from "@foundry/modules/store/memory";
import { SqliteModuleStore } from "@foundry/modules/store/sqlite";
import { modules } from "@foundry/modules/store/tables";
import { upgradeModuleWorkspaceSource } from "@foundry/modules/template";
import { containerSpecSchema } from "@foundry/sandbox";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  gatedProvider,
  installationId,
  interruptInstallation,
  launch,
  type PlatformHost,
  platformHost,
  settings,
  WEATHER,
  weatherProvider,
  weatherRequest,
} from "./helpers/platform-host";
import { publishedModule } from "./helpers/published-module";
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
        installationId,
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
      installationId,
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
    const stopped = h.installations.stop({ installationId, reason: "Closed" });

    await started;
    await expect(stopped).resolves.toBeUndefined();
    expect(await h.row()).toMatchObject({ enabled: false, status: "idle" });
    expect(await h.platform.programs.active(installationId)).toBeNull();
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
      installationId,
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
        installationId,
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
        installationId,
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
        installationId,
        launch,
      }),
      "a retry"
    ).resolves.toMatchObject({ installationId });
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
      installationId,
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
      installationId,
      launch,
    });
    h.store.once("settleInstallation", () =>
      Promise.reject(new Error("store unavailable"))
    );

    await expect(
      h.platform.programs.release({
        expectedGeneration: runtime.generation,
        installationId,
        reason: "Host draining",
      })
    ).rejects.toThrow("store unavailable");
    expect(await h.row(), "left stopping").toMatchObject({
      status: "stopping",
    });
    await expect(
      h.platform.programs.start({
        expectedGeneration: (await h.row())?.generation ?? -1,
        installationId,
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
    ).toEqual([{ installationId, kind: "started" }]);
    const running = await programs.active(installationId);
    const owned = await h.row();

    expect(
      await recovery.recover({
        launch: () => Promise.reject(new Error("no launch")),
      })
    ).toEqual([]);

    expect(await programs.active(installationId)).toEqual(running);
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
    ).toMatchObject([{ installationId, kind: "failed" }]);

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
