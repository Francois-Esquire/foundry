import { type ArtifactId, Artifacts, type ContentId } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { interceptCommits } from "@foundry/artifacts/testing";
import type { AuthorizationStore } from "@foundry/authorization/store";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import { StorageApplicationError } from "@foundry/core/storage";
import {
  type AccessRegistry,
  createModuleAccess,
  createModuleManagement,
  createModuleProjects,
  defineModule,
  defineModuleVersion,
  ensureInstallation,
  type Installation,
  type InstallationId,
  installationIdSchema,
  installationSchema,
  type Module,
  type ModuleId,
  ModuleStoreConflictError,
  Modules,
  moduleIdSchema,
  PORTABLE_SCHEMA_DIALECT,
  type RuntimeInstanceId,
} from "@foundry/modules";
import {
  createModuleCapabilityCatalog,
  type ModuleCapabilityProvider,
} from "@foundry/modules/gateway";
import type {
  ModuleStore,
  ModuleStoreWrite,
  StoredInstallation,
} from "@foundry/modules/store";
import { MemoryModuleStore } from "@foundry/modules/store/memory";
import { SqliteModuleStore } from "@foundry/modules/store/sqlite";
import { modules } from "@foundry/modules/store/tables";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { moduleFixture, VALID_MANIFEST } from "../helpers/module-fixture";
import { libsqlDatabases } from "../helpers/sqlite";

const HOLDER_ISSUE = /holder/;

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
      const cancelError = await access
        .carryOver({
          expectedGeneration: installation.generation,
          installationId: installation.id,
          requests: [],
        })
        .catch((error: unknown) => error);
      expect(cancelError).toBeInstanceOf(StorageApplicationError);
      expect((cancelError as Error).cause).toEqual(
        expect.objectContaining({ message: "cancellation failed" })
      );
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

    it("rolls back a separate authorization transaction when a non-SQLite store transaction fails at commit", async () => {
      const memory = new MemoryModuleStore();
      const control: { failCommit: boolean } = { failCommit: false };
      const failingCommit: ModuleStore = {
        commit: (write) => memory.commit(write),
        getInstallation: (id) => memory.getInstallation(id),
        getManifest: (contentId) => memory.getManifest(contentId),
        getModule: (id) => memory.getModule(id),
        listInstallations: (query) => memory.listInstallations(query),
        listManifests: (query) => memory.listManifests(query),
        listModules: (query) => memory.listModules(query),
        transaction: (work) =>
          memory.transaction(async (view) => {
            const result = await work(view);
            if (control.failCommit) {
              throw new Error("store commit failed");
            }
            return result;
          }),
      };
      const { installation, registry } = await granted(failingCommit);
      control.failCommit = true;

      await expect(
        registry.deleteInstallation({
          expectedGeneration: installation.generation,
          installationId: installation.id,
        }),
        "commit failure"
      ).rejects.toThrow("store commit failed");

      const context = await registry.getGatewayContext(installation.id);
      expect(context?.installation.id, "installation kept").toBe(
        installation.id
      );
      expect(
        context?.grants.map((grant) => grant.capability).sort(),
        "grants rolled back with store"
      ).toEqual([NEWS_READ, WEATHER_READ]);
    });

    it("rolls back MemoryModuleStore when a separate authorization store fails at commit, and refuses two non-memory separate stores", async () => {
      const authInner = new MemoryAuthorizationStore();
      const authControl: { failCommit: boolean } = { failCommit: false };
      const failingAuthStore: AuthorizationStore = {
        commit: (write) => authInner.commit(write),
        getClaim: (id) => authInner.getClaim(id),
        getGrant: (id) => authInner.getGrant(id),
        getRestriction: (id) => authInner.getRestriction(id),
        listGrants: (query) => authInner.listGrants(query),
        listRestrictions: (query) => authInner.listRestrictions(query),
        transaction: (work) =>
          authInner.transaction(async (view) => {
            const result = await work(view);
            if (authControl.failCommit) {
              throw new Error("auth commit failed");
            }
            return result;
          }),
      };
      const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
      const registry = new Modules({
        authorizationStore: failingAuthStore,
        store: new MemoryModuleStore(),
      });
      const { version } = await project(artifacts, registry);
      const installation = await ensureInstallation({
        installationId: installationIdSchema.parse("auth-fail-inst"),
        now: 0,
        store: registry,
        version,
      });
      const access = createModuleAccess({ providers, store: registry });
      await access.approve({ capability: WEATHER_READ, installation, version });

      authControl.failCommit = true;
      await expect(
        registry.deleteInstallation({
          expectedGeneration: installation.generation,
          installationId: installation.id,
        }),
        "auth commit failure rolls back MemoryModuleStore"
      ).rejects.toThrow("auth commit failed");

      authControl.failCommit = false;
      const context = await registry.getGatewayContext(installation.id);
      expect(context?.installation.id, "installation rolled back").toBe(
        installation.id
      );
      expect(
        context?.grants.map((grant) => grant.capability),
        "grants rolled back"
      ).toEqual([WEATHER_READ]);

      const customModuleInner = new MemoryModuleStore();
      const customModuleStore: ModuleStore = {
        commit: (write) => customModuleInner.commit(write),
        getInstallation: (id) => customModuleInner.getInstallation(id),
        getManifest: (contentId) => customModuleInner.getManifest(contentId),
        getModule: (id) => customModuleInner.getModule(id),
        listInstallations: (query) =>
          customModuleInner.listInstallations(query),
        listManifests: (query) => customModuleInner.listManifests(query),
        listModules: (query) => customModuleInner.listModules(query),
        transaction: (work) => customModuleInner.transaction(work),
      };
      const splitRegistry = new Modules({
        authorizationStore: failingAuthStore,
        store: customModuleStore,
      });
      await expect(
        splitRegistry.transaction(() => Promise.resolve()),
        "refuses two separate non-memory transactional stores"
      ).rejects.toThrow("openAuthorizationStore");
    });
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

describe("stores", () => {
  const memory = libsqlDatabases("memory");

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
