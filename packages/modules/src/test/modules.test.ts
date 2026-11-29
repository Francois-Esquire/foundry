import {
  copyFile,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path, { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Content, FileInputs } from "@foundry/artifacts";
import {
  Artifacts,
  artifactIdSchema,
  contentIdSchema,
} from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import { digestJson } from "@foundry/lib/digest";
import {
  admitModuleSource,
  applyModuleSourceChanges,
  approvedNetworkDestinations,
  auditModuleBuildWorkspace,
  captureModuleWorkspaceSource,
  carriedGrants,
  createDisabledInstallation,
  createModuleAccess,
  createModuleManagement,
  createModuleProjects,
  createModuleVersions,
  defineModule,
  defineModuleVersion,
  encodeModulePackage,
  ensureInstallation,
  type Installation,
  importModulePackage,
  installationIdSchema,
  installationPrincipal,
  isDerivedBuildPath,
  isGranted,
  isModuleBuildOutputPath,
  isStrictModuleManifest,
  MAX_START_ATTEMPTS,
  MODULE_CAPABILITY_ACTION,
  MODULE_CONTENT_MANIFEST_PATH,
  MODULE_HOST_PRINCIPAL,
  MODULE_MANIFEST_SCHEMA_FILE_MATCH,
  MODULE_MANIFEST_SCHEMA_PATH,
  MODULE_MIME,
  MODULE_SETTING_HOST_POLICY,
  MODULE_SOURCE_LIMITS,
  type ModuleBuildWorkspace,
  ModuleCrossStoreError,
  type ModuleId,
  type ModuleManifest,
  ModuleManifestValidationError,
  ModuleProjectError,
  ModuleSettingsError,
  type ModuleSettingsHostPolicy,
  type ModuleSettingValues,
  ModuleSourceAdmissionError,
  ModuleStoreConflictError,
  Modules,
  moduleAccessRequests,
  moduleIdSchema,
  moduleInstallationPrincipal,
  moduleManifestJsonSchema,
  moduleSettingRequests,
  moduleSourceAdmissionProblem,
  moduleSourceChanges,
  NETWORK_GRANT,
  PORTABLE_SCHEMA_DIALECT,
  parseModuleManifest,
  parseModuleManifestSourceText,
  parseModuleSettingValues,
  parseModuleVersionContent,
  parsePortableSchema,
  preflightModuleActivation,
  pruneRetainedManifests,
  requireModuleSettings,
  resolveModuleSettings,
  runtimeInstanceIdSchema,
  type StopInstallationCause,
  validateModuleManifestBuild,
  validateModuleSourceProposal,
  withModuleSettingDefaults,
} from "@foundry/modules";
import {
  createModuleCapabilityCatalog,
  type ModuleCapabilityProvider,
} from "@foundry/modules/gateway";
import {
  captureModuleWorkspaceSource as captureNodeSource,
  createModuleSelectedCheckouts,
  createNodeModulePlatform,
} from "@foundry/modules/node";
import { createModuleInstallations } from "@foundry/modules/platform";
import type { ModuleStore } from "@foundry/modules/store";
import { MemoryModuleStore } from "@foundry/modules/store/memory";
import { SqliteModuleStore } from "@foundry/modules/store/sqlite";
import { describeModuleStore } from "@foundry/modules/testing/store";
import { describe, expect, it } from "vitest";
import { failingArtifacts } from "./helpers/failing-artifacts";
import {
  moduleFixture,
  PROGRAM_FILES,
  STRICT_MANIFEST,
  VALID_MANIFEST,
} from "./helpers/module-fixture";
import { programHost } from "./helpers/program-host";
import { builtManifest, weatherRequest } from "./helpers/published-module";
import { faultySourceRegistry } from "./helpers/source-faulty-registry";
import {
  addBlob,
  alteredPackage,
  embeddingManifest,
  encodeVersion,
  packagedFixture,
  withTempDirectory,
} from "./helpers/source-fixtures";
import { libsqlDatabases } from "./helpers/sqlite";

const WEATHER = "host.weather.read";
const OBJECT = { $schema: PORTABLE_SCHEMA_DIALECT, type: "object" } as const;
const passThrough = { description: OBJECT, parse: (value: unknown) => value };

const weather: ModuleCapabilityProvider = {
  registration: {
    descriptor: {
      capability: WEATHER,
      documentation: "Reads the forecast.",
      input: OBJECT,
      output: OBJECT,
      version: 1,
    },
    input: passThrough,
    invoke: (input, context) =>
      Promise.resolve({
        allowed: context.constraints,
        city: (input as { city: string }).city,
        installation: context.principal.installationId,
      }),
    mode: "unary",
    output: passThrough,
  },
  resolveConstraints: ({ releaseConstraints }) =>
    Promise.resolve({
      constraintsDigest: `cities:${JSON.stringify(releaseConstraints)}`,
    }),
};

const catalog = createModuleCapabilityCatalog({
  generation: 1,
  registrations: [weather.registration],
});

function forecastManifest(cities: readonly string[], title = "Forecast") {
  return JSON.stringify({
    capabilities: [
      {
        alias: "weather",
        capability: WEATHER,
        constraints: { cities },
        reason: "Shows the forecast",
        required: true,
        version: 1,
      },
    ],
    compatibility: { gateway: "1", runtime: "bun@1" },
    format: "foundry.module-manifest/1",
    persistence: { files: "installation" },
    program: { entry: "outputs/packages/server/dist/index.js" },
    views: { home: { path: "/", title }, settings: { path: "/settings" } },
  });
}

const launch = {
  files: "installation",
  resources: { cpus: 1, memoryBytes: 268_435_456 },
} as const;
const hostSettings = { policy: MODULE_SETTING_HOST_POLICY, user: {} };

interface StoreKind {
  readonly name: string;
  open(): Promise<{
    readonly authorizationStore?: MemoryAuthorizationStore;
    readonly store: ModuleStore;
    reopen(): Promise<ModuleStore>;
  }>;
}

const sqliteMemory = libsqlDatabases("memory");
const sqliteFile = libsqlDatabases("file");

const STORES: readonly StoreKind[] = [
  {
    name: "memory",
    open() {
      const store = new MemoryModuleStore();
      return Promise.resolve({
        authorizationStore: new MemoryAuthorizationStore(),
        reopen: () => Promise.resolve(store),
        store,
      });
    },
  },
  {
    name: "SQLite in memory",
    async open() {
      const store = new SqliteModuleStore({
        database: await sqliteMemory.open(),
        scope: "workspace",
      });
      return { reopen: () => Promise.resolve(store), store };
    },
  },
  {
    name: "SQLite file",
    async open() {
      let database = await sqliteFile.open();
      return {
        async reopen() {
          database = await sqliteFile.reopen(database);
          return new SqliteModuleStore({ database, scope: "workspace" });
        },
        store: new SqliteModuleStore({ database, scope: "workspace" }),
      };
    },
  },
];

function registryOver(
  store: ModuleStore,
  artifacts: Artifacts,
  authorizationStore?: MemoryAuthorizationStore
) {
  return new Modules({
    artifactOfContent: async (contentId) =>
      (await artifacts.getContent(contentId))?.artifactId ?? null,
    ...(authorizationStore === undefined ? {} : { authorizationStore }),
    store,
  });
}

async function contentFiles(artifacts: Artifacts, contentId: string) {
  const content = await artifacts.getContent(contentId as never);
  if (content === null) {
    throw new Error(`Content ${contentId} is missing`);
  }
  const files: Record<string, Uint8Array> = {};
  for (const [filePath, entry] of Object.entries(content.tree)) {
    if (entry.type === "file") {
      const file = await artifacts.readFile(content.id, filePath);
      if (file !== null) {
        files[filePath] = file.blob;
      }
    }
  }
  return { content, files };
}

describe.each(STORES)(
  "a Module's life on a host over the $name store",
  (kind) => {
    it("creates, builds, installs, grants, runs, invokes, upgrades, exports, restarts and retires", async () => {
      const machine = await programHost();
      try {
        const opened = await kind.open();
        const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
        const registry = registryOver(
          opened.store,
          artifacts,
          opened.authorizationStore
        );
        const filesRoot = join(machine.root, "files");
        const checkoutsRoot = join(machine.root, "checkouts");
        await mkdir(filesRoot);
        await mkdir(checkoutsRoot);
        const snapshots: string[] = [];
        const platformOver = (modules: Modules) =>
          createNodeModulePlatform({
            artifacts,
            checkoutsRoot,
            containers: machine.containers,
            fetch: machine.fetch,
            files: {
              root: filesRoot,
              snapshotDatabase: async (database, destination) => {
                snapshots.push(database);
                await copyFile(database, destination);
              },
            },
            providers: [weather],
            store: modules,
            transport: machine.transport,
          });
        const platform = platformOver(registry);
        let sequence = 0;
        const management = createModuleManagement({
          artifacts,
          createInstallationId: () => {
            sequence += 1;
            return installationIdSchema.parse(`forecast-${sequence}`);
          },
          now: () => 1000,
          programs: platform.programs,
          providers: [weather],
          store: registry,
        });
        const installations = createModuleInstallations({
          checkouts: createModuleSelectedCheckouts({
            artifacts,
            checkoutPath: (selected) =>
              join(machine.root, "selected", selected),
          }),
          invocations: platform.invocations,
          programs: platform.programs,
          providers: [weather],
          store: registry,
        });
        const access = createModuleAccess({
          invocations: platform.invocations,
          providers: [weather],
          store: registry,
        });
        const moduleId: ModuleId = moduleIdSchema.parse("forecast");

        const project = await management.create({
          id: moduleId,
          name: "Forecast",
          source: {
            "foundry.module.json": forecastManifest(["Oslo"], "Draft"),
          },
        });
        expect(project.module, "created").toMatchObject({ id: moduleId });
        expect(
          (await management.listModules()).items.map((module) => module.id),
          "listed after create"
        ).toEqual([moduleId]);
        expect(
          (await management.listVersions({ moduleId })).items,
          "no version before a build"
        ).toEqual([]);

        const draft = await management.workspaceSource({ moduleId });
        const source = {
          ...draft.source,
          "foundry.module.json": forecastManifest(["Oslo"]),
          "packages/server/src/index.ts": "export const forecast = true;\n",
        };
        const saved = await management.saveWorkspaceSource({
          expected: draft.binding,
          moduleId,
          source,
        });
        await expect(
          management.saveWorkspaceSource({
            expected: draft.binding,
            moduleId,
            source,
          }),
          "a stale editor"
        ).rejects.toThrow();
        expect(
          (await management.workspaceSource({ moduleId })).source,
          "saved source"
        ).toEqual(source);

        const build = (tag: string) =>
          new TextEncoder().encode(`export const tag = "${tag}";`);
        const first = await management.publish({
          catalog,
          expected: saved,
          moduleId,
          outputs: { "packages/server/dist/index.js": build("1.0.0") },
          source,
          tag: "1.0.0",
        });
        const v1 = first.version;
        expect(v1, "first version").toMatchObject({ moduleId, tag: "1.0.0" });
        expect(
          (await management.listVersions({ moduleId })).items.map(
            (version) => version.tag
          ),
          "versions after the first build"
        ).toEqual(["1.0.0"]);

        const installation = await management.createInstallation({
          contentId: v1.contentId,
          moduleId,
        });
        expect(installation, "installed").toMatchObject({
          containerId: null,
          contentId: v1.contentId,
          createdAt: 1000,
          enabled: false,
          generation: 0,
          id: "forecast-1",
          startAttempts: 0,
          status: "idle",
        });
        expect(
          await management.views({ installationId: installation.id }),
          "declared views"
        ).toEqual([
          { id: "home", path: "/", title: "Forecast" },
          { id: "settings", path: "/settings" },
        ]);

        const principal = installationPrincipal(installation, v1);
        const before = await preflightModuleActivation({
          authorization: registry.authorization,
          principal,
          providers: [weather],
          version: v1,
        });
        expect(before, "preflight before approval").toMatchObject({
          additions: [{ alias: "weather", required: true }],
          compatible: false,
          facts: [{ blocking: true, kind: "ungranted-capability" }],
        });
        await expect(
          installations.start({
            installation,
            launch,
            settings: hostSettings,
            version: v1,
          }),
          "start refused before approval"
        ).rejects.toMatchObject({ name: "ModuleActivationRefusedError" });

        const approved = await access.approve({
          capability: WEATHER,
          installation,
          version: v1,
        });
        expect(approved.grants, "approved").toMatchObject([
          {
            capability: WEATHER,
            constraintsDigest: 'cities:{"cities":["Oslo"]}',
          },
        ]);
        expect(
          await preflightModuleActivation({
            authorization: registry.authorization,
            principal,
            providers: [weather],
            version: v1,
          }),
          "preflight after approval"
        ).toEqual({ additions: [], compatible: true, facts: [] });

        const started = await installations.start({
          installation,
          launch,
          settings: hostSettings,
          version: v1,
        });
        expect(started.runtime, "runtime").toMatchObject({
          contentId: v1.contentId,
          generation: 1,
          installationId: installation.id,
        });
        expect(
          (
            await management.getInstallation({
              installationId: installation.id,
            })
          )?.installation,
          "active"
        ).toMatchObject({
          containerId: started.runtime.runtimeInstanceId,
          generation: 1,
          status: "active",
        });
        expect(machine.driver.handles[0]?.spec, "container spec").toMatchObject(
          {
            cpus: 1,
            memoryMib: 256,
            mounts: [
              {
                access: "read-only",
                source: { path: join(checkoutsRoot, v1.digest) },
                target: "/foundry/program",
              },
              {
                access: "read-write",
                source: { path: join(filesRoot, installation.id) },
                target: "/foundry/files",
              },
            ],
            network: "none",
          }
        );
        expect(machine.services[0]?.argv, "program command").toEqual([
          "bun",
          "outputs/packages/server/dist/index.js",
        ]);
        const endpoint = await platform.programs.viewEndpoint({
          installationId: installation.id,
        });
        expect(endpoint?.generation, "view endpoint").toBe(1);
        expect(machine.health, "health probed").toEqual([
          String(new URL("/_foundry/health", endpoint?.origin)),
        ]);

        const [program] = machine.connections;
        expect(
          program?.sent[0],
          "the host says hello with the runtime binding"
        ).toMatchObject({
          binding: {
            generation: 1,
            installationId: installation.id,
            releaseId: v1.contentId,
          },
          kind: "hello",
          mode: "runtime",
        });
        expect(
          await program?.invoke({
            alias: "weather",
            id: "forecast-oslo",
            input: { city: "Oslo" },
            kind: "invoke",
            mode: "unary",
          }),
          "a granted invocation"
        ).toEqual({
          id: "forecast-oslo",
          kind: "result",
          output: {
            allowed: { cities: ["Oslo"] },
            city: "Oslo",
            installation: installation.id,
          },
        });
        expect(
          await program?.invoke({
            alias: "radar",
            id: "radar",
            input: {},
            kind: "invoke",
            mode: "unary",
          }),
          "an undeclared alias"
        ).toMatchObject({
          code: "unknown-alias",
          id: "radar",
          kind: "failure",
        });

        await writeFile(
          join(filesRoot, installation.id, "data.sqlite"),
          "v1 db"
        );
        const running = (
          await management.getInstallation({ installationId: installation.id })
        )?.installation;
        await expect(
          management.selectVersion({
            contentId: v1.contentId,
            expectedGeneration: running?.generation ?? -1,
            installationId: installation.id,
          }),
          "select while running"
        ).rejects.toMatchObject({ code: "already-active" });

        await installations.stop({
          installationId: installation.id,
          reason: "User stopped it",
        });
        const stopped = (
          await management.getInstallation({ installationId: installation.id })
        )?.installation;
        expect(stopped, "stopped").toMatchObject({
          enabled: false,
          generation: 2,
          status: "idle",
        });
        expect(machine.services[0]?.stopped, "program stopped").toBe(true);
        await expect(
          program?.closed,
          "session closed"
        ).resolves.toBeUndefined();

        const latest = await management.workspaceSource({ moduleId });
        const wider = {
          ...latest.source,
          "foundry.module.json": forecastManifest(["Oslo", "Rome"]),
        };
        const second = await management.publish({
          catalog,
          expected: await management.saveWorkspaceSource({
            expected: latest.binding,
            moduleId,
            source: wider,
          }),
          moduleId,
          outputs: { "packages/server/dist/index.js": build("1.1.0") },
          source: wider,
          tag: "1.1.0",
        });
        const v2 = second.version;
        expect(
          (await management.listVersions({ moduleId })).items
            .map((version) => version.tag)
            .toSorted(),
          "versions after the second build"
        ).toEqual(["1.0.0", "1.1.0"]);

        const upgraded = await management.selectVersion({
          contentId: v2.contentId,
          expectedGeneration: stopped?.generation ?? -1,
          installationId: installation.id,
        });
        expect(upgraded, "upgraded").toMatchObject({
          contentId: v2.contentId,
          enabled: false,
          generation: 3,
          status: "idle",
        });
        expect(snapshots, "database backed up before the upgrade").toEqual([
          join(filesRoot, installation.id, "data.sqlite"),
        ]);
        expect(
          (
            await management.getInstallation({
              installationId: installation.id,
            })
          )?.grants,
          "a widened request drops its Grant"
        ).toEqual([]);
        await access.approve({
          capability: WEATHER,
          installation: upgraded,
          version: v2,
        });
        const restarted = await installations.start({
          installation: upgraded,
          launch,
          settings: hostSettings,
          version: v2,
        });
        expect(restarted.runtime, "restarted on the new version").toMatchObject(
          {
            contentId: v2.contentId,
            generation: 4,
          }
        );
        expect(
          machine.driver.handles.at(-1)?.spec.mounts[0]?.source,
          "the new checkout is mounted"
        ).toMatchObject({ path: join(checkoutsRoot, v2.digest) });
        expect(
          await machine.connections.at(-1)?.invoke({
            alias: "weather",
            id: "forecast-rome",
            input: { city: "Rome" },
            kind: "invoke",
            mode: "unary",
          }),
          "invoked on the new version"
        ).toMatchObject({
          kind: "result",
          output: { allowed: { cities: ["Oslo", "Rome"] }, city: "Rome" },
        });

        const exported = await contentFiles(artifacts, v2.contentId);
        const artifact = await artifacts.get(project.artifactId);
        if (artifact === null) {
          throw new Error("The Module Artifact is missing");
        }
        const encoded = await encodeModulePackage({
          artifact,
          content: exported.content,
          files: exported.files,
          module: project.module,
          version: v2,
        });
        const elsewhere = new Artifacts({ store: new MemoryArtifactStore() });
        const other = new Modules({ store: new MemoryModuleStore() });
        const imported = await importModulePackage({
          artifacts: elsewhere,
          encoded,
          modules: other,
        });
        expect(imported, "imported on another host").toMatchObject({
          artifactId: artifact.id,
          digest: v2.digest,
          manifest: v2.manifest,
          moduleId,
          tag: "1.1.0",
        });
        expect(
          await other.getModule(moduleId),
          "registered on another host"
        ).toEqual(project.module);

        await platform.programs.shutdown("Host shutting down");
        expect(
          (await registry.getGatewayContext(installation.id))?.installation,
          "released for the next boot"
        ).toMatchObject({ enabled: true, holder: null, status: "idle" });
        await expect(
          platform.programs.start({
            expectedGeneration: 4,
            installationId: installation.id,
            launch,
          }),
          "a released host takes no more work"
        ).rejects.toMatchObject({ code: "shutting-down" });

        const reopened = registryOver(
          await opened.reopen(),
          artifacts,
          opened.authorizationStore
        );
        const after = platformOver(reopened);
        const recovered = await after.recovery.recover({
          launch: () => Promise.resolve(launch),
        });
        expect(recovered, "recovered at boot").toEqual([
          { installationId: installation.id, kind: "started" },
        ]);
        const survived = await after.modules.getInstallation({
          installationId: installation.id,
        });
        expect(survived?.installation, "after a restart").toMatchObject({
          contentId: v2.contentId,
          generation: 6,
          status: "active",
        });
        expect(survived?.grants, "Grants after a restart").toMatchObject([
          {
            capability: WEATHER,
            constraintsDigest: 'cities:{"cities":["Oslo","Rome"]}',
          },
        ]);
        expect(
          await machine.connections.at(-1)?.invoke({
            alias: "weather",
            id: "after-restart",
            input: { city: "Oslo" },
            kind: "invoke",
            mode: "unary",
          }),
          "invoked after a restart"
        ).toMatchObject({ kind: "result" });

        await after.programs.stop({
          installationId: installation.id,
          reason: "Rolling back",
        });
        const rolledBack = await after.programs.selectVersion({
          contentId: v1.contentId,
          expectedGeneration: 7,
          installationId: installation.id,
        });
        expect(rolledBack, "rolled back without Grant review").toMatchObject({
          contentId: v1.contentId,
          enabled: false,
          generation: 8,
          status: "idle",
        });

        await after.modules.deleteModule({ moduleId });
        expect(
          await after.modules.getInstallation({
            installationId: installation.id,
          }),
          "installation deleted with its Module"
        ).toBeNull();
        expect(await reopened.getModule(moduleId), "retired").toBeNull();
        expect(
          (await artifacts.get(project.artifactId))?.status,
          "Artifact archived"
        ).toBe("archived");
        expect(
          (await reopened.listModules()).items,
          "nothing listed after retirement"
        ).toEqual([]);
      } finally {
        await machine.dispose();
      }
    });
  }
);

describeModuleStore("MemoryModuleStore", () => {
  const stores = new Map<string, ModuleStore>();
  return (scope) => {
    const store = stores.get(scope) ?? new MemoryModuleStore();
    stores.set(scope, store);
    return store;
  };
});

for (const location of ["memory", "file"] as const) {
  const databases = libsqlDatabases(location);
  describeModuleStore(`SqliteModuleStore on libSQL (${location})`, async () => {
    const database = await databases.open();
    return (scope) => new SqliteModuleStore({ database, scope });
  });
}

const T = (minute: number) =>
  Date.parse(`2026-08-09T00:${String(minute).padStart(2, "0")}:00.000Z`);
const LEASE = T(50);
const RUNTIME = runtimeInstanceIdSchema.parse("runtime-1");

async function registered(kind: StoreKind) {
  const opened = await kind.open();
  const { artifact, content } = await moduleFixture();
  const module = defineModule({ artifact, id: moduleIdSchema.parse("notes") });
  const version = defineModuleVersion({
    artifact,
    content,
    manifest: VALID_MANIFEST,
    module,
  });
  const alternate = await moduleFixture({
    artifactId: artifact.id,
    tag: "1.1.0",
  });
  const next = defineModuleVersion({
    artifact: alternate.artifact,
    content: alternate.content,
    manifest: VALID_MANIFEST,
    module,
  });
  const registry = registryOver(
    opened.store,
    new Artifacts({ store: new MemoryArtifactStore() }),
    opened.authorizationStore
  );
  const plain = new Modules({
    ...(opened.authorizationStore === undefined
      ? {}
      : { authorizationStore: opened.authorizationStore }),
    store: opened.store,
  });
  await plain.registerModule({ module });
  return {
    module,
    next,
    plain,
    registry,
    async reopen() {
      return new Modules({
        ...(opened.authorizationStore === undefined
          ? {}
          : { authorizationStore: opened.authorizationStore }),
        store: await opened.reopen(),
      });
    },
    version,
  };
}

function grantTo(registry: Modules, id: string, capability: string) {
  return registry.authorization.grant({
    holder: {
      kind: "exact",
      principal: moduleInstallationPrincipal(id as never),
    },
    requestedBy: MODULE_HOST_PRINCIPAL,
    scope: {
      action: MODULE_CAPABILITY_ACTION,
      constraintsDigest: `digest-${capability}`,
      target: { kind: "exact", value: `${capability}@1` },
    },
  });
}

describe.each(STORES)("the Module registry over the $name store", (kind) => {
  it("keeps Modules, retained manifests and Installations through their lifecycle and a reopen", async () => {
    const {
      module,
      next,
      plain: registry,
      reopen,
      version,
    } = await registered(kind);
    const id = installationIdSchema.parse("notes-1");
    expect(
      await registry.registerModule({ module }),
      "registered again"
    ).toEqual(module);
    const created = await registry.createInstallation({
      id,
      now: T(0),
      version,
    });
    expect(created, "created").toEqual({
      containerId: null,
      contentId: version.contentId,
      createdAt: T(0),
      enabled: false,
      generation: 0,
      holder: null,
      id,
      leaseExpiresAt: null,
      moduleId: module.id,
      runtimeInstanceId: null,
      startAttempts: 0,
      status: "idle",
      updatedAt: T(0),
    });
    let clock = 0;
    const held = (installation: Installation, holder = "replica-a") => {
      clock += 1;
      return {
        expectedGeneration: installation.generation,
        holder,
        installationId: id,
        now: T(clock),
      };
    };
    const start = (
      installation: Installation,
      by: "user" | "automatic",
      holder?: string
    ) =>
      registry.startInstallation({
        ...held(installation, holder),
        by,
        leaseExpiresAt: LEASE,
      });
    const activate = (installation: Installation, holder?: string) =>
      registry.settleInstallation({
        ...held(installation, holder),
        leaseExpiresAt: LEASE,
        runtimeInstanceId: RUNTIME,
        to: "active",
      });
    const stop = (
      installation: Installation,
      by: StopInstallationCause,
      holder?: string
    ) =>
      registry.stopInstallation({
        ...held(installation, holder),
        by,
        expectedHolder: installation.holder,
        expectedLeaseExpiresAt: installation.leaseExpiresAt,
        leaseExpiresAt: LEASE,
      });
    const settle = (
      installation: Installation,
      to: "detached" | "stopped",
      holder?: string
    ) => registry.settleInstallation({ ...held(installation, holder), to });

    const starting = await start(created, "automatic").catch(
      (error: unknown) => error
    );
    expect(starting, "an automatic start of a disabled one").toBeInstanceOf(
      ModuleStoreConflictError
    );
    const claimed = await start(created, "user");
    expect(claimed, "a user start").toMatchObject({
      enabled: true,
      generation: 1,
      holder: "replica-a",
      leaseExpiresAt: LEASE,
      runtimeInstanceId: null,
      status: "starting",
    });
    await expect(
      start(claimed, "user", "replica-b"),
      "a second claimant"
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    expect(
      await registry.setInstallationContainerId({
        containerId: "container-1",
        expectedGeneration: 1,
        installationId: id,
        now: T(2),
      }),
      "linked"
    ).toMatchObject({ containerId: "container-1", generation: 1 });
    await expect(
      activate(claimed, "replica-b"),
      "another holder's settle"
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    const active = await activate(claimed);
    expect(active, "active").toMatchObject({
      generation: 1,
      holder: "replica-a",
      runtimeInstanceId: RUNTIME,
      status: "active",
    });
    await expect(
      registry.deleteInstallation({
        expectedGeneration: 1,
        installationId: id,
      }),
      "a delete while running"
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    await expect(
      registry.selectInstallationVersion({
        expectedGeneration: 1,
        installationId: id,
        now: T(3),
        version: next,
      }),
      "a version selection while running"
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    expect(
      await registry.renewInstallationLease({
        ...held(active),
        leaseExpiresAt: LEASE + 1,
      }),
      "renewed"
    ).toMatchObject({ generation: 1, leaseExpiresAt: LEASE + 1 });
    const detached = await settle(active, "detached");
    expect(detached, "detached").toMatchObject({
      generation: 1,
      holder: null,
      leaseExpiresAt: null,
      runtimeInstanceId: RUNTIME,
      status: "detached",
    });
    const attach = (installation: Installation, holder: string) =>
      registry.attachInstallation({
        ...held(installation, holder),
        expectedHolder: installation.holder,
        expectedLeaseExpiresAt: installation.leaseExpiresAt,
        leaseExpiresAt: LEASE,
        runtimeInstanceId: RUNTIME,
      });
    const attached = await attach(detached, "replica-b");
    expect(attached, "attached by another host").toMatchObject({
      generation: 1,
      holder: "replica-b",
      status: "active",
    });
    const reclaimed = await attach(attached, "replica-a");
    expect(reclaimed, "attached over a dead holder").toMatchObject({
      generation: 1,
      holder: "replica-a",
      status: "active",
    });
    const abandoned = await stop(reclaimed, "takeover", "replica-b");
    expect(abandoned, "a dead holder's Program taken over").toMatchObject({
      enabled: true,
      generation: 2,
      holder: "replica-b",
      startAttempts: 0,
      status: "stopping",
    });
    const recovered = await settle(abandoned, "stopped", "replica-b");
    expect(recovered, "settled after a take-over").toMatchObject({
      enabled: true,
      holder: null,
      runtimeInstanceId: null,
      startAttempts: 0,
      status: "idle",
    });

    const releasing = await stop(
      await start(recovered, "automatic", "replica-b"),
      "release",
      "replica-b"
    );
    expect(releasing, "a released start").toMatchObject({
      enabled: true,
      startAttempts: 0,
      status: "stopping",
    });
    const released = await settle(await stop(releasing, "takeover"), "stopped");
    expect(released, "a dead holder's teardown taken over").toMatchObject({
      enabled: true,
      startAttempts: 0,
      status: "idle",
    });

    const failing = await stop(
      await start(released, "automatic", "replica-b"),
      "failure",
      "replica-b"
    );
    expect(failing, "a failed start").toMatchObject({
      startAttempts: 1,
      status: "stopping",
    });
    const retried = await start(
      await settle(failing, "stopped", "replica-b"),
      "automatic",
      "replica-b"
    );
    const takenOver = await stop(retried, "takeover");
    expect(takenOver, "a dead holder's start taken over").toMatchObject({
      holder: "replica-a",
      startAttempts: 2,
      status: "stopping",
    });
    const lastTry = await activate(
      await start(await settle(takenOver, "stopped"), "automatic")
    );
    const spent = await settle(await stop(lastTry, "failure"), "stopped");
    expect(spent, "budget spent").toMatchObject({
      enabled: true,
      holder: null,
      startAttempts: MAX_START_ATTEMPTS,
      status: "failed",
    });
    await expect(
      start(spent, "automatic"),
      "no automatic start once failed"
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    const restarted = await start(spent, "user");
    expect(restarted, "a user start resets the budget").toMatchObject({
      startAttempts: 0,
      status: "starting",
    });
    const failedAgain = await settle(
      await stop(restarted, "failure"),
      "stopped"
    );

    const selected = await registry.selectInstallationVersion({
      expectedGeneration: failedAgain.generation,
      installationId: id,
      now: T(30),
      version: next,
    });
    expect(selected, "selected").toMatchObject({
      contentId: next.contentId,
      generation: failedAgain.generation + 1,
      startAttempts: 0,
      status: "idle",
    });
    const userStopping = await stop(
      await start(selected, "user"),
      "user",
      "replica-b"
    );
    expect(userStopping, "a user stop pre-empts the holder").toMatchObject({
      enabled: false,
      holder: "replica-b",
      status: "stopping",
    });
    const stoppedAgain = await stop(userStopping, "user");
    expect(stoppedAgain, "a second user stop").toMatchObject({
      enabled: false,
      generation: userStopping.generation + 1,
      holder: "replica-b",
      status: "stopping",
    });
    const stopped = await settle(stoppedAgain, "stopped", "replica-b");
    expect(stopped, "stopped by the user").toMatchObject({
      enabled: false,
      holder: null,
      status: "idle",
    });
    await expect(
      registry.deleteInstallation({
        expectedGeneration: userStopping.generation,
        installationId: id,
      }),
      "a stale delete"
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    const quiet = await stop(stopped, "user");
    expect(quiet, "a user stop of a stopped one").toMatchObject({
      enabled: false,
      generation: stopped.generation + 1,
      holder: null,
      status: "idle",
    });
    const last = await registry.setInstallationContainerId({
      containerId: null,
      expectedGeneration: quiet.generation,
      installationId: id,
      now: T(40),
    });
    expect(last, "unlinked").toMatchObject({
      containerId: null,
      generation: quiet.generation,
    });

    await registry.retainManifest({
      contentId: version.contentId,
      manifest: version.manifest,
      module,
    });
    await registry.retainManifest({
      contentId: version.contentId,
      manifest: version.manifest,
      module,
    });
    await registry.retainManifest({
      contentId: next.contentId,
      manifest: version.manifest,
      module,
    });
    for (const name of ["b", "B", "a"]) {
      await registry.createInstallation({
        id: installationIdSchema.parse(name),
        now: T(11),
        version,
      });
    }
    await grantTo(registry, id, "host.files.read");
    await grantTo(registry, id, "host.agents.run");

    const again = await reopen();
    expect(
      await again.getGatewayContext(id),
      "context after a reopen"
    ).toMatchObject({
      grants: [
        {
          capability: "host.agents.run",
          constraintsDigest: "digest-host.agents.run",
          version: 1,
        },
        { capability: "host.files.read", version: 1 },
      ],
      installation: {
        contentId: next.contentId,
        enabled: false,
        generation: last.generation,
        status: "idle",
      },
    });
    expect(
      (await again.listInstallations()).items.map((item) => item.id),
      "code-unit order"
    ).toEqual(["B", "a", "b", "notes-1"]);
    const head = await again.listInstallations({
      limit: 2,
      moduleId: module.id,
    });
    const tail = await again.listInstallations({
      cursor: head.nextCursor,
      limit: 2,
      moduleId: module.id,
    });
    expect(
      [head.total, tail.total, tail.nextCursor],
      "paged by Module"
    ).toEqual([4, 4, undefined]);
    expect(
      [...head.items, ...tail.items].map((item) => item.id),
      "every page"
    ).toEqual(["B", "a", "b", "notes-1"]);
    expect(
      await again.listInstallations({
        moduleId: moduleIdSchema.parse("unregistered"),
      }),
      "another Module's Installations"
    ).toMatchObject({ items: [], total: 0 });
    expect(await again.listModules({ limit: 1 }), "Modules").toMatchObject({
      items: [module],
      total: 1,
    });
    expect(
      (await again.listRetainedManifests()).map((item) => item.contentId),
      "retained"
    ).toEqual([version.contentId, next.contentId].toSorted());
    await again.dropRetainedManifest(next.contentId);
    await again.dropRetainedManifest(next.contentId);
    expect(
      await again.getRetainedManifest(next.contentId),
      "dropped"
    ).toBeNull();
    expect(await again.getRetainedManifest(version.contentId), "kept").toEqual(
      version.manifest
    );

    for (const name of ["a", "b", "B"]) {
      await again.deleteInstallation({
        expectedGeneration: 0,
        installationId: installationIdSchema.parse(name),
      });
    }
    await again.deleteInstallation({
      expectedGeneration: last.generation,
      installationId: id,
    });
    expect(await again.getGatewayContext(id), "deleted").toBeNull();
    expect(
      await again.authorization.listGrants({
        principal: moduleInstallationPrincipal(id),
        state: "active",
      }),
      "its Grants revoked"
    ).toEqual([]);
    await again.deleteModule({ moduleId: module.id });
    expect(await again.getModule(module.id), "retired").toBeNull();
    expect(
      await again.getRetainedManifest(version.contentId),
      "retained manifests retired"
    ).toBeNull();
  });

  it("refuses every command whose rule does not hold, changing nothing", async () => {
    const { module, next, plain: registry, version } = await registered(kind);
    const other = await moduleFixture();
    const otherModule = defineModule({
      artifact: other.artifact,
      id: moduleIdSchema.parse("other"),
    });
    await registry.registerModule({ module: otherModule });
    const otherVersion = defineModuleVersion({
      artifact: other.artifact,
      content: other.content,
      manifest: VALID_MANIFEST,
      module: otherModule,
    });
    const id = installationIdSchema.parse("notes-1");
    const created = await registry.createInstallation({
      id,
      now: T(0),
      version,
    });
    const missing = installationIdSchema.parse("missing");
    const at = (expectedGeneration: number, installationId = id) => ({
      expectedGeneration,
      installationId,
      now: T(1),
    });
    const refusals: [string, () => Promise<unknown>, string][] = [
      [
        "a duplicate id",
        () => registry.createInstallation({ id, now: T(1), version }),
        "ModuleStoreConflictError",
      ],
      [
        "a foreign Artifact",
        () =>
          registry.createInstallation({
            id: missing,
            now: T(1),
            version: { ...version, artifactId: other.artifact.id },
          }),
        "ModuleStoreConflictError",
      ],
      [
        "an unregistered Module",
        () =>
          registry.createInstallation({
            id: missing,
            now: T(1),
            version: {
              ...version,
              moduleId: moduleIdSchema.parse("unregistered"),
            },
          }),
        "ModuleStoreConflictError",
      ],
      [
        "a Module moved to another Artifact",
        () =>
          registry.registerModule({
            module: { ...module, artifactId: other.artifact.id },
          }),
        "ModuleStoreConflictError",
      ],
      [
        "an Artifact claimed twice",
        () =>
          registry.registerModule({
            module: { ...module, id: moduleIdSchema.parse("claim") },
          }),
        "ModuleStoreConflictError",
      ],
      [
        "another Module's version",
        () =>
          registry.selectInstallationVersion({
            ...at(0),
            version: otherVersion,
          }),
        "ModuleStoreConflictError",
      ],
      [
        "a stale selection",
        () => registry.selectInstallationVersion({ ...at(1), version: next }),
        "ModuleStoreConflictError",
      ],
      [
        "a stale start",
        () =>
          registry.startInstallation({
            ...at(1),
            by: "user",
            holder: "host",
            leaseExpiresAt: null,
          }),
        "ModuleStoreConflictError",
      ],
      [
        "a stale stop",
        () =>
          registry.stopInstallation({
            ...at(1),
            by: "user",
            holder: "host",
            leaseExpiresAt: null,
          }),
        "ModuleStoreConflictError",
      ],
      [
        "a settle of an Installation nothing holds",
        () =>
          registry.settleInstallation({
            ...at(0),
            holder: "host",
            to: "stopped",
          }),
        "ModuleStoreConflictError",
      ],
      [
        "an attach with no running Program",
        () =>
          registry.attachInstallation({
            ...at(0),
            expectedHolder: null,
            expectedLeaseExpiresAt: null,
            holder: "host",
            leaseExpiresAt: null,
            runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-1"),
          }),
        "ModuleStoreConflictError",
      ],
      [
        "a lease renewal by no holder",
        () =>
          registry.renewInstallationLease({
            ...at(0),
            holder: "host",
            leaseExpiresAt: null,
          }),
        "ModuleStoreConflictError",
      ],
      [
        "a stale link",
        () =>
          registry.setInstallationContainerId({ ...at(1), containerId: "c" }),
        "ModuleStoreConflictError",
      ],
      [
        "a stale delete",
        () =>
          registry.deleteInstallation({
            expectedGeneration: 1,
            installationId: id,
          }),
        "ModuleStoreConflictError",
      ],
      [
        "a missing start",
        () =>
          registry.startInstallation({
            ...at(0, missing),
            by: "user",
            holder: "host",
            leaseExpiresAt: null,
          }),
        "ModuleStoreNotFoundError",
      ],
      [
        "a missing link",
        () =>
          registry.setInstallationContainerId({
            ...at(0, missing),
            containerId: "c",
          }),
        "ModuleStoreNotFoundError",
      ],
      [
        "a missing delete",
        () =>
          registry.deleteInstallation({
            expectedGeneration: 0,
            installationId: missing,
          }),
        "ModuleStoreNotFoundError",
      ],
      [
        "retiring an installed Module",
        () => registry.deleteModule({ moduleId: module.id }),
        "ModuleStoreConflictError",
      ],
      [
        "retiring a missing Module",
        () => registry.deleteModule({ moduleId: moduleIdSchema.parse("gone") }),
        "ModuleNotFoundError",
      ],
      [
        "a different retained manifest",
        async () => {
          await registry.retainManifest({
            contentId: version.contentId,
            manifest: version.manifest,
            module,
          });
          return registry.retainManifest({
            contentId: version.contentId,
            manifest: { ...version.manifest, views: { main: { path: "/" } } },
            module,
          });
        },
        "ModuleStoreConflictError",
      ],
      [
        "another Module's retained manifest",
        () =>
          registry.retainManifest({
            contentId: version.contentId,
            manifest: version.manifest,
            module: otherModule,
          }),
        "ModuleStoreConflictError",
      ],
      [
        "an unknown cursor",
        () => registry.listInstallations({ cursor: "missing" }),
        "ModuleStoreConflictError",
      ],
      [
        "input that is not an object",
        () => registry.createInstallation(null as never),
        "TypeError",
      ],
    ];
    for (const [name, command, error] of refusals) {
      await expect(command(), name).rejects.toMatchObject({ name: error });
    }
    expect(await registry.getGatewayContext(id), "unchanged").toEqual({
      grants: [],
      installation: created,
    });
    expect(await registry.getModule(module.id), "Module unchanged").toEqual(
      module
    );
  });

  it("checks Content ownership when the host says which Artifact a Content belongs to", async () => {
    const { module, registry, version } = await registered(kind);
    const other = await moduleFixture();
    const owners = new Map<string, string>([
      [version.contentId, version.artifactId],
      [other.content.id, other.artifact.id],
    ]);
    const owned = new Modules({
      artifactOfContent: (contentId) =>
        Promise.resolve((owners.get(contentId) ?? null) as never),
      store: (await kind.open()).store,
    });
    await owned.registerModule({ module });
    const madeUp = { ...version, contentId: "made-up" as never };
    const foreign = { ...version, contentId: other.content.id };
    await expect(
      owned.createInstallation({
        id: installationIdSchema.parse("x"),
        now: 0,
        version: madeUp,
      }),
      "unknown Content"
    ).rejects.toThrow("Content made-up does not exist");
    await expect(
      owned.createInstallation({
        id: installationIdSchema.parse("y"),
        now: 0,
        version: foreign,
      }),
      "another Artifact's Content"
    ).rejects.toThrow(
      `belongs to Artifact ${other.artifact.id}, not ${version.artifactId}`
    );
    const real = await owned.createInstallation({
      id: installationIdSchema.parse("real"),
      now: 0,
      version,
    });
    for (const selected of [madeUp, foreign]) {
      await expect(
        owned.selectInstallationVersion({
          expectedGeneration: 0,
          installationId: real.id,
          now: 0,
          version: selected,
        }),
        "select refused"
      ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    }
    await expect(
      owned.transaction((bound) =>
        bound.createInstallation({
          id: installationIdSchema.parse("bound"),
          now: 0,
          version: madeUp,
        })
      ),
      "inside a transaction"
    ).rejects.toThrow("does not exist");
    expect(registry, "the unchecked registry is separate").not.toBe(owned);
  });

  it("commits a transaction's writes and Grants together, then runs its effects", async () => {
    const { plain: registry, version } = await registered(kind);
    const id = installationIdSchema.parse("notes-1");
    await registry.createInstallation({ id, now: T(0), version });
    expect(registry.durability, "a command's durability").toBe("commit");
    expect(
      await registry.transaction((bound) => Promise.resolve(bound.durability)),
      "a transaction's durability"
    ).toBe("host");

    const rollback = new Error("rolled back");
    const seen: string[] = [];
    let late: { afterCommit(effect: () => Promise<void>): void } | undefined;
    await expect(
      registry.transaction(async (bound, effects) => {
        await bound.startInstallation({
          by: "user",
          expectedGeneration: 0,
          holder: "host",
          installationId: id,
          leaseExpiresAt: null,
          now: T(1),
        });
        await grantTo(bound, id, "host.agents.run");
        effects.afterCommit(() => {
          seen.push("rolled back effect");
          return Promise.resolve();
        });
        late = effects;
        throw rollback;
      }),
      "rollback"
    ).rejects.toBe(rollback);
    expect(seen, "no effect after a rollback").toEqual([]);
    expect(
      () => late?.afterCommit(() => Promise.resolve()),
      "a late effect"
    ).toThrow("has settled");
    expect(
      await registry.getGatewayContext(id),
      "nothing landed"
    ).toMatchObject({
      grants: [],
      installation: { enabled: false, generation: 0, status: "idle" },
    });

    const failure = new Error("effect failed");
    await expect(
      registry.transaction(async (bound, effects) => {
        await bound.startInstallation({
          by: "user",
          expectedGeneration: 0,
          holder: "host",
          installationId: id,
          leaseExpiresAt: null,
          now: T(1),
        });
        effects.afterCommit(async () => {
          const context = await registry.getGatewayContext(id);
          seen.push(context?.installation.status ?? "missing");
          throw failure;
        });
        effects.afterCommit(() => {
          seen.push("second");
          return Promise.resolve();
        });
        const nested = await bound
          .transaction(() => Promise.resolve())
          .then(
            () => "ran",
            (error: unknown) => String(error)
          );
        const reentered = await registry.getModule(version.moduleId).then(
          () => "ran",
          (error: unknown) => String(error)
        );
        seen.push(nested.includes("do not nest") ? "nested refused" : nested);
        seen.push(
          reentered.includes("inside its own transaction")
            ? "reentry refused"
            : reentered
        );
      }),
      "an effect failing"
    ).rejects.toBe(failure);
    expect(seen, "effects run after the commit, every one").toEqual([
      "nested refused",
      "reentry refused",
      "starting",
      "second",
    ]);
  });

  it("serializes a command behind a transaction and takes its input when called", async () => {
    const { plain: registry, version } = await registered(kind);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holding = registry.transaction(async (bound) => {
      await bound.createInstallation({
        id: installationIdSchema.parse("rolled-back"),
        now: T(0),
        version,
      });
      entered.resolve();
      await release.promise;
      throw new Error("held transaction failed");
    });
    await entered.promise;
    const input = {
      id: installationIdSchema.parse("outside"),
      now: T(1),
      version: { ...version },
    };
    let settled = false;
    const outside = registry.createInstallation(input).then((created) => {
      settled = true;
      return created;
    });
    Object.assign(input, { id: "changed", now: 0 });
    Object.assign(input.version, { moduleId: "changed" });
    await Promise.resolve();
    expect(settled, "waits its turn").toBe(false);
    release.resolve();
    await expect(holding, "the held transaction").rejects.toThrow(
      "held transaction failed"
    );
    expect(await outside, "the input it was called with").toMatchObject({
      createdAt: T(1),
      id: "outside",
      moduleId: version.moduleId,
    });
    expect(
      (await registry.listInstallations()).items.map((item) => item.id),
      "only the outside write"
    ).toEqual(["outside"]);
  });
});

describe("Modules over a store without transactions", () => {
  function bare(inner: ModuleStore): ModuleStore {
    return {
      commit: (write) => inner.commit(write),
      getInstallation: (id) => inner.getInstallation(id),
      getManifest: (contentId) => inner.getManifest(contentId),
      getModule: (id) => inner.getModule(id),
      listInstallations: (query) => inner.listInstallations(query),
      listManifests: (query) => inner.listManifests(query),
      listModules: (query) => inner.listModules(query),
    };
  }

  it("runs one command at a time, drains plain lists, and refuses a call from inside its own transaction", async () => {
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
    const registry = new Modules({ store: bare(new MemoryModuleStore()) });
    expect(registry.durability, "durability").toBe("commit");
    await registry.registerModule({ module });
    const input = {
      id: installationIdSchema.parse("shared"),
      now: T(0),
      version,
    };
    expect(
      (
        await Promise.allSettled([
          registry.createInstallation(input),
          registry.createInstallation(input),
        ])
      ).map((result) => result.status),
      "two creates race"
    ).toEqual(["fulfilled", "rejected"]);
    const outcome = await registry.transaction(async (bound) => {
      const refused = await registry
        .createInstallation({
          ...input,
          id: installationIdSchema.parse("outer"),
        })
        .then(
          () => "resolved",
          (error: unknown) => String(error)
        );
      await bound.createInstallation({
        ...input,
        id: installationIdSchema.parse("inner"),
      });
      return refused;
    });
    expect(outcome, "reentry").toContain(
      "Modules was called from inside its own transaction"
    );
    expect(
      (await registry.listInstallations({ limit: 1 })).items.map(
        (item) => item.id
      ),
      "a page drained from plain lists"
    ).toEqual(["inner"]);
    expect((await registry.listModules({ limit: 1 })).items, "Modules").toEqual(
      [module]
    );
    const failure = new Error("work failed");
    const seen: string[] = [];
    await expect(
      registry.transaction(async (bound, effects) => {
        await bound.createInstallation({
          ...input,
          id: installationIdSchema.parse("kept"),
        });
        effects.afterCommit(() => {
          seen.push("ran");
          return Promise.resolve();
        });
        throw failure;
      }),
      "work failing after its writes landed"
    ).rejects.toBe(failure);
    expect(seen, "effects of landed writes still run").toEqual(["ran"]);
    await expect(
      registry.transaction(async (_bound, effects) => {
        effects.afterCommit(() => Promise.reject(new Error("effect failed")));
        throw failure;
      }),
      "work and effect both failing"
    ).rejects.toBeInstanceOf(AggregateError);
  });

  it("refuses a transaction over a store that rolls back but has no authorization store to roll back with it", async () => {
    const inner = new MemoryModuleStore();
    const rolling: ModuleStore = {
      ...bare(inner),
      transaction: (work) => inner.transaction(work),
    };
    const registry = new Modules({
      authorization: new Modules().authorization,
      store: rolling,
    });
    await expect(
      registry.transaction(() => Promise.resolve()),
      "no atomic rollback"
    ).rejects.toThrow("requires an authorizationStore");
  });
});

async function forecast(options: { readonly store?: ModuleStore } = {}) {
  const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
  const registry = new Modules({
    artifactOfContent: async (contentId) =>
      (await artifacts.getContent(contentId))?.artifactId ?? null,
    ...(options.store === undefined ? {} : { store: options.store }),
  });
  const projects = createModuleProjects({ artifacts, store: registry });
  const moduleId = moduleIdSchema.parse("forecast");
  const project = await projects.create({
    id: moduleId,
    name: "Forecast",
    source: { "foundry.module.json": forecastManifest(["Oslo"]) },
  });
  async function publish(tag: string, cities: readonly string[]) {
    const saved = await projects.workspaceSource({ moduleId });
    const source = {
      ...saved.source,
      "foundry.module.json": forecastManifest(cities),
    };
    const expected = await projects.saveWorkspaceSource({
      expected: saved.binding,
      moduleId,
      source,
    });
    const published = await projects.publish({
      catalog,
      expected,
      moduleId,
      outputs: {
        "packages/server/dist/index.js": new TextEncoder().encode(tag),
      },
      source,
      tag,
    });
    return published.version;
  }
  const v1 = await publish("1.0.0", ["Oslo"]);
  const installation = await ensureInstallation({
    installationId: installationIdSchema.parse("forecast-installation"),
    now: 0,
    store: registry,
    version: v1,
  });
  const cancelled: string[] = [];
  const access = createModuleAccess({
    invocations: {
      revoke: ({ capability, installationId, reason }) => {
        cancelled.push(`${installationId} ${capability}: ${reason}`);
      },
    },
    providers: [weather],
    store: registry,
  });
  return {
    access,
    artifacts,
    cancelled,
    installation,
    project,
    publish,
    registry,
    v1,
  };
}

describe("Grants", () => {
  it("approves, replaces, revokes and carries over Grants, cancelling Invocations once a revoke commits", async () => {
    const { access, cancelled, installation, publish, registry, v1 } =
      await forecast();
    expect(
      await ensureInstallation({
        installationId: installation.id,
        now: 5,
        store: registry,
        version: v1,
      }),
      "ensured again"
    ).toEqual(installation);
    const grants = async () =>
      (await registry.getGatewayContext(installation.id))?.grants ?? [];
    const approved = await access.approve({
      capability: WEATHER,
      installation,
      version: v1,
    });
    expect(approved.request, "the request").toMatchObject({
      availability: "available",
      constraintsDigest: 'cities:{"cities":["Oslo"]}',
      kind: "capability",
      required: true,
    });
    await access.approve({ capability: WEATHER, installation, version: v1 });
    expect(await grants(), "a second approval replaces the first").toHaveLength(
      1
    );
    expect(
      await registry.authorization.listGrants({
        principal: moduleInstallationPrincipal(installation.id),
        state: "revoked",
      }),
      "the replaced Grant"
    ).toHaveLength(1);
    expect(cancelled, "replacing cancels nothing").toEqual([]);

    const same = await publish("1.1.0", ["Oslo"]);
    expect(
      (
        await access.carryOver({
          expectedGeneration: installation.generation,
          installationId: installation.id,
          requests: await access.requests({ installation, version: same }),
        })
      ).map((grant) => grant.capability),
      "an unchanged request keeps its Grant"
    ).toEqual([WEATHER]);
    for (const keep of [false, true]) {
      await expect(
        access.carryOver({
          expectedGeneration: installation.generation + 1,
          installationId: installation.id,
          requests: keep
            ? await access.requests({ installation, version: v1 })
            : [],
        }),
        `a stale carry-over keeping ${String(keep)}`
      ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    }
    expect(await grants(), "still granted").toHaveLength(1);
    const wider = await publish("1.2.0", ["Oslo", "Rome"]);
    expect(
      await access.carryOver({
        expectedGeneration: installation.generation,
        installationId: installation.id,
        requests: await access.requests({ installation, version: wider }),
      }),
      "a widened request drops its Grant"
    ).toEqual([]);
    expect(cancelled, "the dropped Grant's Invocations cancelled").toEqual([
      `${installation.id} ${WEATHER}: The Grant was revoked`,
    ]);

    await access.approve({ capability: WEATHER, installation, version: v1 });
    expect(
      await access.revoke({
        capability: WEATHER,
        installationId: installation.id,
      }),
      "revoked"
    ).toMatchObject({ capability: WEATHER });
    expect(await grants(), "nothing granted").toEqual([]);
    expect(cancelled, "the revoked Grant's Invocations cancelled").toHaveLength(
      2
    );
  });

  it("refuses approvals and revocations a host should not make", async () => {
    const { access, installation, publish, registry, v1 } = await forecast();
    const unavailable = createModuleAccess({ providers: [], store: registry });
    const refusals: [string, () => Promise<unknown>, string][] = [
      [
        "an unrequested capability",
        () =>
          access.approve({
            capability: "host.other",
            installation,
            version: v1,
          }),
        "Version 1.0.0 does not request host.other",
      ],
      [
        "a capability the host cannot provide",
        () =>
          unavailable.approve({
            capability: WEATHER,
            installation,
            version: v1,
          }),
        `This host cannot provide ${WEATHER}, so it cannot be approved`,
      ],
      [
        "a Grant that is not held",
        () =>
          access.revoke({
            capability: WEATHER,
            installationId: installation.id,
          }),
        `${WEATHER} is not approved`,
      ],
      [
        "a missing Installation's revoke",
        () =>
          access.revoke({
            capability: WEATHER,
            installationId: installationIdSchema.parse("missing"),
          }),
        `${WEATHER} is not approved`,
      ],
      [
        "a missing Installation's carry-over",
        () =>
          access.carryOver({
            expectedGeneration: 0,
            installationId: installationIdSchema.parse("missing"),
            requests: [],
          }),
        "Installation missing is missing",
      ],
      [
        "a missing Installation's approval",
        () =>
          access.approve({
            capability: WEATHER,
            installation: {
              ...installation,
              id: installationIdSchema.parse("missing"),
            },
            version: v1,
          }),
        "The Installation changed while approving",
      ],
    ];
    for (const [name, command, message] of refusals) {
      await expect(command(), name).rejects.toThrow(message);
    }
    const next = await publish("1.1.0", ["Oslo"]);
    await registry.selectInstallationVersion({
      expectedGeneration: 0,
      installationId: installation.id,
      now: 1,
      version: next,
    });
    await expect(
      access.approve({ capability: WEATHER, installation, version: v1 }),
      "an approval read before a selection"
    ).rejects.toMatchObject({
      code: "access_denied",
      message:
        "The Installation changed while approving; review its requests again",
    });
    expect(
      (await registry.getGatewayContext(installation.id))?.grants,
      "nothing granted"
    ).toEqual([]);
    await expect(
      registry.transaction(async (bound) => {
        expect(
          () => createModuleAccess({ providers: [weather], store: bound }),
          "a transaction's registry"
        ).toThrow('durability "host"');
        throw new Error("rolled back");
      })
    ).rejects.toThrow("rolled back");
    const database = await sqliteMemory.open();
    await database
      .transaction(async (transaction) => {
        const hosted = new Modules({
          store: new SqliteModuleStore({ database: transaction, scope: "s" }),
        });
        expect(hosted.durability, "inside a host transaction").toBe("host");
        expect(
          () => createModuleAccess({ providers: [], store: hosted }),
          "a host transaction's registry"
        ).toThrow('durability "host"');
        throw new Error("host rolled back");
      })
      .catch(() => undefined);
  });

  it("lists what a version asks for and matches Grants by the provider's digest", async () => {
    const principal = {
      contentId: "content-1" as never,
      generation: 1,
      installationId: installationIdSchema.parse("forecast-installation"),
      moduleId: moduleIdSchema.parse("forecast"),
    };
    const fetch = (digest: string): ModuleCapabilityProvider => ({
      registration: {
        descriptor: {
          capability: "host.network.fetch",
          documentation: "Fetches.",
          input: OBJECT,
          output: OBJECT,
          version: 1,
        },
        input: passThrough,
        invoke: () => Promise.resolve({}),
        mode: "unary",
        output: passThrough,
      },
      resolveConstraints: () =>
        digest === "reject"
          ? Promise.reject(new Error("denied"))
          : Promise.resolve({ constraintsDigest: digest }),
    });
    const request = (required: boolean, constraints?: unknown) => ({
      alias: "weather",
      capability: "host.network.fetch",
      ...(constraints === undefined ? {} : { constraints }),
      reason: "Loads forecasts",
      required,
      version: 1,
    });
    const strict = (change: object = {}) => ({
      manifest: parseModuleManifest({
        ...STRICT_MANIFEST,
        capabilities: [request(true, { hosts: ["api.example.com"] })],
        ...change,
      }),
    });
    const { destinations } = STRICT_MANIFEST.network;
    const requests = await moduleAccessRequests({
      principal,
      providers: [fetch("policy:forecast")],
      version: strict(),
    });
    expect(requests, "capability and network requests").toMatchObject([
      {
        availability: "available",
        constraintsDigest: "policy:forecast",
        kind: "capability",
      },
      {
        availability: "available",
        capability: NETWORK_GRANT.capability,
        constraintsDigest: await digestJson(destinations),
        destinations,
        kind: "network",
        required: false,
      },
    ]);
    expect(
      (
        await moduleAccessRequests({
          principal,
          providers: [fetch(" ")],
          version: strict(),
        })
      )[0],
      "a blank digest is denied"
    ).toMatchObject({ availability: "denied", constraintsDigest: null });
    const held = requests.flatMap((item) =>
      item.constraintsDigest === null
        ? []
        : [
            {
              capability: item.capability,
              constraintsDigest: item.constraintsDigest,
              createdAt: 0,
              version: item.version,
            },
          ]
    );
    expect(carriedGrants(held, requests), "all carried").toEqual(held);
    const moved = await moduleAccessRequests({
      principal,
      providers: [],
      version: strict({
        capabilities: [{ ...request(true), version: 2 }],
        network: {
          destinations: [{ host: "other.example.com" }],
          reason: "Moved",
        },
      }),
    });
    expect(carriedGrants(held, moved), "none carried").toEqual([]);
    expect(
      isGranted(held, {
        capability: "host.network.fetch",
        constraintsDigest: null,
        version: 1,
      }),
      "an unresolved request is never granted"
    ).toBe(false);
    expect(
      await approvedNetworkDestinations({
        grants: held,
        manifest: strict().manifest,
      }),
      "approved destinations"
    ).toEqual(destinations);
    expect(
      await approvedNetworkDestinations({
        grants: [],
        manifest: strict().manifest,
      }),
      "unapproved destinations"
    ).toBeNull();
    expect(
      await approvedNetworkDestinations({
        grants: held,
        manifest: parseModuleManifest(VALID_MANIFEST),
      }),
      "a legacy manifest asks for no network"
    ).toBeNull();

    const GIB = 1024 * 1024 * 1024;
    const { authorization } = new Modules();
    await authorization.grant({
      holder: {
        kind: "exact",
        principal: moduleInstallationPrincipal(principal.installationId),
      },
      requestedBy: MODULE_HOST_PRINCIPAL,
      scope: {
        action: MODULE_CAPABILITY_ACTION,
        constraintsDigest: "policy",
        target: { kind: "exact", value: "host.network.fetch@1" },
      },
    });
    expect(
      await approvedNetworkDestinations({
        authorization,
        installationId: principal.installationId,
        manifest: strict().manifest,
      }),
      "destinations checked against authorization"
    ).toBeNull();
    const denying = new Modules().authorization;
    await denying.grant({
      holder: {
        kind: "exact",
        principal: moduleInstallationPrincipal(principal.installationId),
      },
      requestedBy: MODULE_HOST_PRINCIPAL,
      scope: {
        action: MODULE_CAPABILITY_ACTION,
        constraintsDigest: "policy",
        target: { kind: "exact", value: "host.network.fetch@1" },
      },
    });
    await denying.restrict({
      kind: "deny",
      reason: "Blocked by host policy",
      scope: {
        action: MODULE_CAPABILITY_ACTION,
        target: { kind: "exact", value: "host.network.fetch@1" },
      },
    });
    const legacy = (required: boolean, constraints?: unknown) => ({
      manifest: parseModuleManifest({
        ...VALID_MANIFEST,
        capabilities: [request(required, constraints)],
      }),
    });
    const grant = (constraintsDigest: string) => [
      {
        capability: "host.network.fetch",
        constraintsDigest,
        createdAt: 0,
        version: 1,
      },
    ];
    const cases: [
      string,
      Parameters<typeof preflightModuleActivation>[0],
      object,
    ][] = [
      [
        "granted by the resolved digest",
        {
          grants: grant("policy"),
          principal,
          providers: [fetch("policy")],
          version: legacy(true, { hosts: ["a"] }),
        },
        { additions: [], compatible: true, facts: [] },
      ],
      [
        "granted only by the raw digest",
        {
          grants: grant(await digestJson({ hosts: ["a"] })),
          principal,
          providers: [fetch("policy")],
          version: legacy(false, { hosts: ["a"] }),
        },
        {
          additions: [
            {
              alias: "weather",
              constraints: { hosts: ["a"] },
              required: false,
            },
          ],
          compatible: true,
          facts: [],
        },
      ],
      [
        "required and ungranted",
        {
          grants: [],
          principal,
          providers: [fetch("policy")],
          version: legacy(true),
        },
        {
          additions: [{ alias: "weather", required: true }],
          compatible: false,
          facts: [
            {
              blocking: true,
              detail:
                "host.network.fetch@1 (weather) is required and not approved",
              kind: "ungranted-capability",
            },
          ],
        },
      ],
      [
        "optional and unknown",
        { grants: [], principal, providers: [], version: legacy(false) },
        {
          additions: [],
          compatible: true,
          facts: [
            {
              blocking: false,
              detail: "Host does not provide host.network.fetch@1",
              kind: "unknown-capability",
            },
          ],
        },
      ],
      [
        "optional and denied",
        {
          grants: [],
          principal,
          providers: [fetch("reject")],
          version: legacy(false),
        },
        {
          compatible: true,
          facts: [{ blocking: false, kind: "denied-capability" }],
        },
      ],
      [
        "required and unknown",
        { grants: [], principal, providers: [], version: legacy(true) },
        { additions: [], compatible: false },
      ],
      [
        "required and denied",
        {
          grants: [],
          principal,
          providers: [fetch("reject")],
          version: legacy(true),
        },
        { additions: [], compatible: false },
      ],
      [
        "granted through authorization",
        {
          authorization,
          principal,
          providers: [fetch("policy")],
          version: legacy(true),
        },
        { additions: [], compatible: true, facts: [] },
      ],
      [
        "ungranted through authorization",
        {
          authorization: new Modules().authorization,
          principal,
          providers: [fetch("policy")],
          version: legacy(true),
        },
        { compatible: false, facts: [{ kind: "ungranted-capability" }] },
      ],
      [
        "denied by a host restriction",
        {
          authorization: denying,
          principal,
          providers: [fetch("policy")],
          version: legacy(true),
        },
        {
          compatible: false,
          facts: [
            {
              blocking: true,
              detail:
                "Host denies host.network.fetch@1: Blocked by host policy",
              kind: "denied-capability",
            },
          ],
        },
      ],
      [
        "a hard storage limit",
        {
          grants: [],
          principal,
          providers: [],
          version: {
            manifest: parseModuleManifest({
              ...STRICT_MANIFEST,
              resources: { storageBytes: GIB },
            }),
          },
        },
        {
          compatible: false,
          facts: [
            {
              blocking: true,
              detail:
                "The Module requires a hard storage limit (resources.storageBytes), which this host's sandbox cannot enforce",
              kind: "unsupported-requirement",
            },
          ],
        },
      ],
      [
        "a hard storage limit the runtime enforces",
        {
          grants: [],
          principal,
          providers: [],
          runtime: { storageBytes: true },
          version: {
            manifest: parseModuleManifest({
              ...STRICT_MANIFEST,
              resources: { storageBytes: GIB },
            }),
          },
        },
        { compatible: true },
      ],
      [
        "memory above the host ceiling",
        {
          grants: [],
          principal,
          providers: [],
          version: {
            manifest: parseModuleManifest({
              ...STRICT_MANIFEST,
              resources: { memoryBytes: 8 * GIB },
            }),
          },
        },
        {
          compatible: false,
          facts: [
            {
              detail: expect.stringContaining("resources.memoryBytes"),
              kind: "unsupported-requirement",
            },
          ],
        },
      ],
      [
        "a user value below the Manifest minimum",
        {
          grants: [],
          principal,
          providers: [],
          settings: {
            policy: MODULE_SETTING_HOST_POLICY,
            user: { "resources.memoryBytes": 128 * 1024 * 1024 },
          },
          version: { manifest: parseModuleManifest(STRICT_MANIFEST) },
        },
        { compatible: false },
      ],
    ];
    for (const [name, input, expected] of cases) {
      expect(await preflightModuleActivation(input), name).toMatchObject(
        expected
      );
    }
  });
});

describe("Module management", () => {
  async function managed() {
    const host = await forecast();
    const deleted: string[] = [];
    const deletion: { fail: boolean } = { fail: false };
    const programs = {
      delete: ({ installationId }: { readonly installationId: string }) => {
        if (deletion.fail) {
          return Promise.reject(new Error("writers still live"));
        }
        deleted.push(installationId);
        return host.registry.deleteInstallation({
          expectedGeneration: 0,
          installationId: installationId as never,
        });
      },
      selectVersion: () => Promise.reject(new Error("unused")),
    };
    let sequence = 0;
    const management = createModuleManagement({
      artifacts: host.artifacts,
      createInstallationId: () => {
        sequence += 1;
        return installationIdSchema.parse(`installation-${sequence}`);
      },
      programs,
      store: host.registry,
    });
    return { ...host, deleted, deletion, management };
  }

  it("keeps views pinned to the selected version and refuses Content that is not a version", async () => {
    const { artifacts, installation, management, project, v1 } =
      await managed();
    const active = await artifacts.getContent(
      (await artifacts.get(project.artifactId))?.contentId as never
    );
    if (active === null) {
      throw new Error("The Module has no active Content");
    }
    const edited = await artifacts.revise({
      artifactId: project.artifactId,
      changes: {
        put: {
          "source/foundry.module.json": {
            bytes: forecastManifest(["Paris"], "Edited"),
          },
        },
      },
      contentId: active.id,
      expectedRevision: active.revision,
    });
    expect(
      await management.views({ installationId: installation.id }),
      "views of the selected version"
    ).toEqual([
      { id: "home", path: "/", title: "Forecast" },
      { id: "settings", path: "/settings" },
    ]);
    const foreign = await moduleFixture();
    const refusals: [string, () => Promise<unknown>, string][] = [
      [
        "another Artifact's Content",
        () =>
          management.createInstallation({
            contentId: foreign.content.id,
            moduleId: project.module.id,
          }),
        "ModuleStoreConflictError",
      ],
      [
        "mutable Content",
        () =>
          management.createInstallation({
            contentId: edited.id,
            moduleId: project.module.id,
          }),
        "ModuleManifestValidationError",
      ],
      [
        "a missing Installation's views",
        () =>
          management.views({
            installationId: installationIdSchema.parse("missing"),
          }),
        "ModuleStoreNotFoundError",
      ],
      [
        "a missing Module",
        () =>
          management.deleteModule({
            moduleId: moduleIdSchema.parse("missing"),
          }),
        "ModuleNotFoundError",
      ],
    ];
    for (const [name, command, error] of refusals) {
      await expect(command(), name).rejects.toMatchObject({ name: error });
    }
    expect(
      (await management.listInstallations()).items.map(
        (item) => item.contentId
      ),
      "only the first Installation"
    ).toEqual([v1.contentId]);
  });

  it("retires a Module after deleting every Installation, and completes on a retry after a failure", async () => {
    const { artifacts, deleted, deletion, management, project, registry, v1 } =
      await managed();
    for (let index = 0; index < 3; index += 1) {
      await management.createInstallation({
        contentId: v1.contentId,
        moduleId: project.module.id,
      });
    }
    deletion.fail = true;
    await expect(
      management.deleteModule({ moduleId: project.module.id }),
      "cleanup failing"
    ).rejects.toThrow("writers still live");
    expect(
      await registry.getModule(project.module.id),
      "still registered"
    ).toEqual(project.module);
    expect(
      (await artifacts.get(project.artifactId))?.status,
      "not archived"
    ).toBe("published");
    const before = await artifacts.get(project.artifactId);
    await expect(
      artifacts.transaction(async () => {
        await management.deleteModule({ moduleId: project.module.id });
      }),
      "inside a caller's Artifact transaction"
    ).rejects.toBeInstanceOf(ModuleCrossStoreError);
    expect(
      await artifacts.get(project.artifactId),
      "Artifact untouched"
    ).toEqual(before);
    deletion.fail = false;
    await management.deleteModule({ moduleId: project.module.id });
    expect(deleted.toSorted(), "every Installation deleted").toEqual([
      "forecast-installation",
      "installation-1",
      "installation-2",
      "installation-3",
    ]);
    expect(await registry.getModule(project.module.id), "retired").toBeNull();
    expect((await artifacts.get(project.artifactId))?.status, "archived").toBe(
      "archived"
    );
  });
});

const memoryDatabases = libsqlDatabases("memory");
const fileDatabases = libsqlDatabases("file");

const SOURCE_STORES = [
  ["MemoryModuleStore", () => Promise.resolve(new MemoryModuleStore())],
  [
    "SqliteModuleStore",
    async () =>
      new SqliteModuleStore({
        database: await memoryDatabases.open(),
        scope: "workspace",
      }),
  ],
] as const;

type Thrown = string | (new (message: string) => Error);

const GIB = 1024 * 1024 * 1024;
const sourceCatalog = { capabilities: [] };
const encoder = new TextEncoder();

function outputs(text: string) {
  return { "packages/server/dist/index.js": encoder.encode(text) };
}

const authored = {
  "bun.lock": "captured lock",
  "foundry.module.json": JSON.stringify(builtManifest()),
  "src/index.ts": "export {};",
};

function sortedIds(ids: readonly string[]): string[] {
  return [...ids].sort((left, right) => left.localeCompare(right));
}

describe.each(SOURCE_STORES)("Module source over %s", (_name, open) => {
  it("drives a project from creation to a published, packaged and imported version", async () => {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const registry = new Modules({
      artifactOfContent: async (contentId) =>
        (await artifacts.getContent(contentId))?.artifactId ?? null,
      store: await open(),
    });
    const projects = createModuleProjects({ artifacts, store: registry });
    const id = moduleIdSchema.parse("notes");

    const created = await projects.create({
      id,
      name: "Notes",
      source: authored,
    });
    expect(created.idempotent, "create").toBe(false);
    expect(
      await projects.create({ id, name: "Again", source: authored }),
      "create again"
    ).toEqual({ ...created, idempotent: true });
    expect((await artifacts.list()).items, "create").toHaveLength(1);
    expect((await artifacts.get(created.artifactId))?.name, "create").toBe(
      "Notes"
    );
    expect(
      (await artifacts.listContents(created.artifactId))[0],
      "create"
    ).toMatchObject({ state: "ready", tag: null });
    expect((await registry.listInstallations()).items, "create").toEqual([]);
    const opened = await projects.workspaceSource({ moduleId: id });
    expect(opened.source, "open").toEqual(authored);

    const attributed = await projects.saveWorkspaceSource({
      expected: opened.binding,
      metadata: { origin: { runId: "rn-1" } },
      moduleId: id,
      source: { ...authored, "src/index.ts": "export const one = 1;" },
    });
    const attributedContent = await artifacts.getContent(attributed.contentId);
    expect(attributedContent?.metadata, "attributed save").toMatchObject({
      origin: { runId: "rn-1" },
    });
    expect(attributedContent?.metadata.entry, "attributed save").toBe(
      undefined
    );
    expect(attributedContent?.revision, "attributed save").toBe(
      attributed.revision
    );
    expect(attributedContent?.updatedAt, "attributed save").toBe(
      attributed.updatedAt
    );

    const incomplete = { ...authored, "foundry.module.json": "{" };
    const draft = await projects.saveWorkspaceSource({
      expected: attributed,
      moduleId: id,
      source: incomplete,
    });
    expect(
      (await projects.workspaceSource({ moduleId: id })).source,
      "incomplete manifest edit"
    ).toEqual(incomplete);

    const edited = {
      ...authored,
      "foundry.module.json": JSON.stringify(
        builtManifest([], { resources: { cpus: 1 } })
      ),
    };
    const manifestEdit = await projects.saveWorkspaceSource({
      expected: draft,
      moduleId: id,
      source: edited,
    });
    expect(
      await artifacts.listContents(created.artifactId),
      "manifest edit"
    ).toHaveLength(1);

    const first = await projects.publish({
      catalog: sourceCatalog,
      expected: manifestEdit,
      metadata: { origin: { runId: "build-1" } },
      moduleId: id,
      outputs: outputs("export const tag = 1;"),
      source: { ...edited, "bun.lock": "resolved" },
      tag: "1.0.0",
    });
    expect(first.version, "publish").toMatchObject({
      moduleId: id,
      tag: "1.0.0",
    });
    expect(first.binding.contentId, "publish").toBe(first.version.contentId);
    const firstContent = await artifacts.getContent(first.version.contentId);
    expect(firstContent, "publish").toMatchObject({
      metadata: { origin: { runId: "build-1" } },
      state: "frozen",
      tag: "1.0.0",
    });
    expect(Object.keys(firstContent?.tree ?? {}), "publish").toEqual(
      expect.arrayContaining([
        "outputs/packages/server/dist/index.js",
        "source/bun.lock",
        MODULE_CONTENT_MANIFEST_PATH,
      ])
    );
    const published = await projects.workspaceSource({ moduleId: id });
    expect(published.binding, "after publish").toEqual(first.binding);
    expect(published.source["bun.lock"], "after publish").toBe("resolved");

    const revised = await projects.saveWorkspaceSource({
      expected: published.binding,
      moduleId: id,
      source: { ...published.source, "src/index.ts": "export const two = 2;" },
    });
    expect(revised.contentId, "revise frozen").not.toBe(
      first.binding.contentId
    );
    expect(
      (await artifacts.getContent(first.version.contentId))?.state,
      "revise frozen"
    ).toBe("frozen");
    const revisedContent = await artifacts.getContent(revised.contentId);
    expect(
      revisedContent?.tree["outputs/packages/server/dist/index.js"],
      "revise frozen"
    ).toBe(undefined);

    const nextSource = {
      ...(await projects.workspaceSource({ moduleId: id })).source,
      "foundry.module.json": JSON.stringify(
        builtManifest([], { resources: { cpus: 2 } })
      ),
    };
    const nextSaved = await projects.saveWorkspaceSource({
      expected: revised,
      moduleId: id,
      source: nextSource,
    });
    const second = await projects.publish({
      catalog: sourceCatalog,
      expected: nextSaved,
      moduleId: id,
      outputs: outputs("export const tag = 2;"),
      source: nextSource,
      tag: "1.1.0",
    });

    const versions = createModuleVersions({ artifacts, store: registry });
    expect(
      await versions.get({ contentId: first.version.contentId, moduleId: id }),
      "load version"
    ).toEqual(first.version);
    const ordered = sortedIds([
      first.version.contentId,
      second.version.contentId,
    ]);
    const listed = await versions.list({ moduleId: id });
    expect(
      listed.items.map((version) => version.contentId),
      "list versions"
    ).toEqual(ordered);
    expect(listed.total, "list versions").toBe(2);
    const page = await versions.list({ moduleId: id, page: { limit: 1 } });
    expect(
      page.items.map((version) => version.contentId),
      "first page"
    ).toEqual(ordered.slice(0, 1));
    const rest = await versions.list({
      moduleId: id,
      page: { cursor: page.nextCursor, limit: 1 },
    });
    expect(
      rest.items.map((version) => version.contentId),
      "second page"
    ).toEqual(ordered.slice(1));
    expect(rest.nextCursor, "second page").toBe(undefined);
    expect(
      await versions.list({ moduleId: moduleIdSchema.parse("missing") }),
      "list missing"
    ).toMatchObject({ items: [], total: 0 });

    const retained = parseModuleManifest({
      ...second.version.manifest,
      resources: { cpus: 3 },
    });
    await registry.retainManifest({
      contentId: first.version.contentId,
      manifest: first.version.manifest,
      module: created.module,
    });
    await registry.retainManifest({
      contentId: second.version.contentId,
      manifest: retained,
      module: created.module,
    });
    expect(
      (
        await versions.get({
          contentId: second.version.contentId,
          moduleId: id,
        })
      )?.manifest,
      "retained manifest"
    ).toEqual(retained);
    for (const pass of ["prune", "prune again"]) {
      await pruneRetainedManifests({ artifacts, store: registry });
      expect(
        (await registry.listRetainedManifests()).map(
          ({ contentId }) => contentId
        ),
        pass
      ).toEqual([second.version.contentId]);
    }
    const retainedVersion = await versions.get({
      contentId: second.version.contentId,
      moduleId: id,
    });
    if (retainedVersion === null) {
      throw new Error("Expected the retained version");
    }
    await expect(
      encodeVersion(artifacts, created.module, retainedVersion),
      "export with a disagreeing retained manifest"
    ).rejects.toThrow("Cannot export a legacy version");
    await registry.dropRetainedManifest(second.version.contentId);

    expect(
      createDisabledInstallation({
        id: installationIdSchema.parse("installation-1"),
        now: Date.parse("2026-08-08T00:00:00.000Z"),
        version: first.version,
      }),
      "disabled installation"
    ).toMatchObject({
      contentId: first.version.contentId,
      enabled: false,
      generation: 0,
      status: "idle",
    });

    const firstPackage = await encodeVersion(
      artifacts,
      created.module,
      first.version
    );
    const target = new Artifacts({ store: new MemoryArtifactStore() });
    const imports = new Modules({ store: await open() });
    const imported = await importModulePackage({
      artifacts: target,
      encoded: firstPackage,
      modules: imports,
    });
    expect(imported, "import new Artifact").toMatchObject({
      artifactId: created.artifactId,
      digest: first.version.digest,
      moduleId: id,
      tag: "1.0.0",
    });
    const landed = await target.get(created.artifactId);
    expect(landed, "import new Artifact").toMatchObject({
      name: "Notes",
      status: "published",
      type: MODULE_MIME,
    });
    expect(landed?.content, "import new Artifact").toMatchObject({
      digest: first.version.digest,
      state: "frozen",
      tag: "1.0.0",
    });
    expect(await imports.getModule(id), "import new Artifact").toEqual(
      created.module
    );
    expect(
      await imports.listRetainedManifests(),
      "import embeds its manifest"
    ).toEqual([]);
    expect(
      await createModuleVersions({ artifacts: target, store: imports }).get({
        contentId: imported.contentId,
        moduleId: id,
      }),
      "import new Artifact"
    ).toEqual(imported);

    const again = await importModulePackage({
      artifacts: target,
      encoded: firstPackage,
      modules: imports,
    });
    expect(again.contentId, "same tag reused").toBe(imported.contentId);
    expect(
      await target.listContents(created.artifactId, { state: "frozen" }),
      "same tag reused"
    ).toHaveLength(1);

    const secondImported = await importModulePackage({
      artifacts: target,
      encoded: await encodeVersion(artifacts, created.module, second.version),
      modules: imports,
    });
    expect(secondImported.tag, "second version added").toBe("1.1.0");
    expect(
      (await target.listContents(created.artifactId, { state: "frozen" })).map(
        (content) => content.tag
      ),
      "second version added"
    ).toEqual(["1.0.0", "1.1.0"]);

    const strict = await packagedFixture({
      manifest: STRICT_MANIFEST,
      moduleId: "strict",
    });
    const outputOnly = await importModulePackage({
      artifacts: target,
      encoded: strict.encoded,
      modules: imports,
    });
    expect(
      await imports.getRetainedManifest(outputOnly.contentId),
      "import output-only"
    ).toEqual(parseModuleManifest(STRICT_MANIFEST));
    expect(
      await createModuleVersions({ artifacts: target, store: imports }).get({
        contentId: outputOnly.contentId,
        moduleId: strict.module.id,
      }),
      "import output-only"
    ).toEqual(outputOnly);
  });

  it("completes create and import on a retry after either store's write fails", async () => {
    const id = moduleIdSchema.parse("notes");
    const failing = failingArtifacts();
    const registry = new Modules({ store: await open() });
    const projects = createModuleProjects({
      artifacts: failing.artifacts,
      store: registry,
    });
    await expect(
      projects.create({ id, name: "Notes", source: authored }),
      "Artifact write fails"
    ).rejects.toThrow("simulated Artifact commit failure");
    expect(await registry.getModule(id), "Artifact write fails").toBe(null);
    failing.fail = false;
    const created = await projects.create({
      id,
      name: "Notes",
      source: authored,
    });
    expect(created.idempotent, "retry").toBe(false);
    expect(await registry.getModule(id), "retry").toEqual(created.module);

    const plain = new Artifacts({ store: new MemoryArtifactStore() });
    const second = new Modules({ store: await open() });
    const down: { refuse: boolean } = { refuse: true };
    const refusing = faultySourceRegistry(second, (commands) => ({
      registerModule: (input) =>
        down.refuse
          ? Promise.reject(new Error("registry unavailable"))
          : commands.registerModule(input),
      retainManifest: (input) =>
        down.refuse
          ? Promise.reject(new Error("registry unavailable"))
          : commands.retainManifest(input),
    }));
    const guarded = createModuleProjects({ artifacts: plain, store: refusing });
    await expect(
      guarded.create({ id, name: "Notes", source: authored }),
      "registration fails"
    ).rejects.toThrow("registry unavailable");
    expect(await second.getModule(id), "registration fails").toBe(null);
    expect(
      (await plain.list({ includeArchived: true })).items.map(
        (artifact) => artifact.status
      ),
      "registration fails"
    ).toEqual(["archived"]);
    down.refuse = false;
    const recreated = await guarded.create({
      id,
      name: "Notes",
      source: authored,
    });
    expect(
      (await plain.get(recreated.artifactId))?.status,
      "registration retry"
    ).not.toBe("archived");

    const strict = await packagedFixture({ manifest: STRICT_MANIFEST });
    const importTarget = new Artifacts({ store: new MemoryArtifactStore() });
    const importRegistry = new Modules({ store: await open() });
    down.refuse = true;
    const importRefusing = faultySourceRegistry(importRegistry, (commands) => ({
      retainManifest: (input) =>
        down.refuse
          ? Promise.reject(new Error("registry unavailable"))
          : commands.retainManifest(input),
    }));
    await expect(
      importModulePackage({
        artifacts: importTarget,
        encoded: strict.encoded,
        modules: importRefusing,
      }),
      "import registration fails"
    ).rejects.toThrow("registry unavailable");
    expect(
      await importTarget.get(strict.artifact.id),
      "import registration fails"
    ).not.toBe(null);
    expect(
      await importRegistry.getModule(strict.module.id),
      "import registration fails"
    ).toBe(null);
    down.refuse = false;
    const imported = await importModulePackage({
      artifacts: importTarget,
      encoded: strict.encoded,
      modules: importRefusing,
    });
    expect(
      await importRegistry.getRetainedManifest(imported.contentId),
      "import retry"
    ).toEqual(imported.manifest);

    const failingTarget = failingArtifacts();
    const failingRegistry = new Modules({ store: await open() });
    await expect(
      importModulePackage({
        artifacts: failingTarget.artifacts,
        encoded: strict.encoded,
        modules: failingRegistry,
      }),
      "import Artifact write fails"
    ).rejects.toThrow("simulated Artifact commit failure");
    expect(
      await failingRegistry.getModule(strict.module.id),
      "import Artifact write fails"
    ).toBe(null);
    failingTarget.fail = false;
    const landed = await importModulePackage({
      artifacts: failingTarget.artifacts,
      encoded: strict.encoded,
      modules: failingRegistry,
    });
    expect(
      await failingRegistry.getModule(strict.module.id),
      "import Artifact retry"
    ).toEqual(strict.module);
    expect(
      await failingTarget.artifacts.getContent(landed.contentId),
      "import Artifact retry"
    ).not.toBe(null);
  });

  it("refuses an import onto another Module's Artifact or id, leaving the target as it was", async () => {
    const owned = await packagedFixture({
      artifactId: "shared-artifact",
      moduleId: "owner",
    });
    const registry = new Modules({ store: await open() });
    await registry.registerModule({ module: owned.module });
    const foreign = await packagedFixture({
      artifactId: "shared-artifact",
      moduleId: "foreign",
      tag: "2.0.0",
    });
    const before = await owned.system.listContents(owned.artifact.id);
    await expect(
      importModulePackage({
        artifacts: owned.system,
        encoded: foreign.encoded,
        modules: registry,
      }),
      "foreign Module"
    ).rejects.toThrow(
      "Artifact shared-artifact already belongs to Module owner"
    );
    expect(
      await owned.system.listContents(owned.artifact.id),
      "foreign Module"
    ).toEqual(before);
    expect(await registry.getModule(foreign.module.id), "foreign Module").toBe(
      null
    );

    const elsewhere = new Artifacts({ store: new MemoryArtifactStore() });
    const moved = await packagedFixture({
      artifactId: "moved-artifact",
      moduleId: "owner",
    });
    await expect(
      importModulePackage({
        artifacts: elsewhere,
        encoded: moved.encoded,
        modules: registry,
      }),
      "Module on another Artifact"
    ).rejects.toThrow("Module owner already belongs to another Artifact");
    expect(
      await elsewhere.get(moved.artifact.id),
      "Module on another Artifact"
    ).toBe(null);

    const next = await packagedFixture({
      artifactId: "shared-artifact",
      moduleId: "owner",
      tag: "2.0.0",
    });
    const imported = await importModulePackage({
      artifacts: owned.system,
      encoded: next.encoded,
      modules: registry,
    });
    expect(imported.tag, "owner adds a version").toBe("2.0.0");
    expect(
      (await owned.system.listContents(owned.artifact.id)).map(
        ({ tag }) => tag
      ),
      "owner adds a version"
    ).toEqual(["1.0.0", "2.0.0"]);
  });
});

describe("Module source scenarios", () => {
  async function projectFixture() {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const store = new Modules();
    const projects = createModuleProjects({ artifacts, store });
    const id = moduleIdSchema.parse("notes");
    const project = await projects.create({
      id,
      name: "Notes",
      source: authored,
    });
    const opened = await projects.workspaceSource({ moduleId: id });
    return { artifacts, id, opened, project, projects, store };
  }

  it("refuses invalid project creates, saves and publications without writing", async () => {
    const { artifacts, id, opened, projects, store } = await projectFixture();
    const other = moduleIdSchema.parse("other");
    const create = (source: Readonly<Record<string, string>>) => () =>
      projects.create({ id: other, name: "Other", source });
    const save = (source: Readonly<Record<string, string>>) => () =>
      projects.saveWorkspaceSource({
        expected: opened.binding,
        moduleId: id,
        source,
      });
    const publish =
      (change: object = {}) =>
      () =>
        projects.publish({
          catalog: sourceCatalog,
          expected: opened.binding,
          moduleId: id,
          outputs: outputs("export {};"),
          source: authored,
          tag: "1.0.0",
          ...change,
        });
    const tooLong = "a".repeat(MODULE_SOURCE_LIMITS.maxPathCharacters + 1);
    const tooMany = Object.fromEntries(
      Array.from({ length: MODULE_SOURCE_LIMITS.maxFiles }, (_, index) => [
        `src/file-${index}.ts`,
        "",
      ])
    );
    const refusals: [string, () => Promise<unknown>, Thrown][] = [
      [
        "create ../escape",
        create({ ...authored, "../escape": "" }),
        ModuleProjectError,
      ],
      [
        "create /absolute",
        create({ ...authored, "/absolute": "" }),
        ModuleProjectError,
      ],
      ["create a\\b", create({ ...authored, "a\\b": "" }), ModuleProjectError],
      [
        "create empty//part",
        create({ ...authored, "empty//part": "" }),
        ModuleProjectError,
      ],
      [
        "create nul",
        create({ ...authored, "nul\0path": "" }),
        ModuleProjectError,
      ],
      [
        "create collision",
        create({ ...authored, src: "conflicts" }),
        "conflicting paths",
      ],
      [
        "create without manifest",
        create({ "src/index.ts": "" }),
        "has no manifest",
      ],
      [
        "create malformed manifest",
        create({ "foundry.module.json": "{}" }),
        ModuleProjectError,
      ],
      [
        "create over limits",
        create({ ...authored, [tooLong]: "" }),
        ModuleSourceAdmissionError,
      ],
      [
        "save over limits",
        save({ ...authored, [tooLong]: "" }),
        ModuleSourceAdmissionError,
      ],
      ["save empty source", save({}), "has no source"],
      [
        "save unregistered",
        () =>
          projects.saveWorkspaceSource({
            expected: opened.binding,
            moduleId: other,
            source: authored,
          }),
        "is not registered",
      ],
      [
        "open unregistered",
        () => projects.workspaceSource({ moduleId: other }),
        "is not registered",
      ],
      [
        "publish too many files",
        publish({ source: { ...authored, ...tooMany } }),
        ModuleSourceAdmissionError,
      ],
      [
        "publish outside dist",
        publish({
          outputs: { "packages/server/src/index.ts": new Uint8Array() },
        }),
        "outside a package dist directory",
      ],
      [
        "publish uncatalogued capability",
        publish({
          source: {
            ...authored,
            "foundry.module.json": JSON.stringify(
              builtManifest([weatherRequest(["Oslo"])])
            ),
          },
        }),
        WEATHER,
      ],
      [
        "publish missing entry",
        publish({
          outputs: { "packages/app/dist/index.html": encoder.encode("<p>") },
        }),
        "outputs/packages/server/dist/index.js",
      ],
      [
        "publish non-SemVer tag",
        publish({ tag: "latest" }),
        ModuleManifestValidationError,
      ],
      [
        "publish unregistered",
        publish({ moduleId: other }),
        "is not registered",
      ],
      [
        "publish beyond the host",
        publish({
          source: {
            ...authored,
            "foundry.module.json": JSON.stringify(
              builtManifest([], { resources: { memoryBytes: 4 * GIB } })
            ),
          },
        }),
        "cannot run on this host",
      ],
    ];
    for (const [stage, attempt, error] of refusals) {
      await expect(attempt(), stage).rejects.toThrow(error);
    }
    expect((await artifacts.list()).items, "nothing created").toHaveLength(1);
    expect(await store.getModule(other), "nothing registered").toBe(null);
    expect(
      await projects.workspaceSource({ moduleId: id }),
      "nothing saved"
    ).toEqual(opened);

    await projects.saveWorkspaceSource({
      expected: opened.binding,
      moduleId: id,
      source: { ...authored, "src/edit.ts": "edited" },
    });
    const stale = publish();
    await expect(stale(), "publish stale binding").rejects.toThrow(
      ModuleStoreConflictError
    );
    await expect(stale(), "publish stale binding").rejects.toThrow(
      "changed during the build"
    );
    await expect(save(authored)(), "save stale binding").rejects.toThrow(
      ModuleStoreConflictError
    );
    const fresh = await projects.workspaceSource({ moduleId: id });
    const release = () =>
      projects.publish({
        catalog: sourceCatalog,
        expected: fresh.binding,
        moduleId: id,
        outputs: outputs("export {};"),
        source: fresh.source,
        tag: "1.0.0",
      });
    const released = await release();
    const rereleased = await projects.publish({
      catalog: sourceCatalog,
      expected: released.binding,
      moduleId: id,
      outputs: outputs("export {};"),
      source: fresh.source,
      tag: "1.0.1",
    });
    expect(rereleased.version.tag, "re-release without an edit").toBe("1.0.1");
    await expect(
      projects.publish({
        catalog: sourceCatalog,
        expected: rereleased.binding,
        moduleId: id,
        outputs: outputs("export {};"),
        source: fresh.source,
        tag: "1.0.0",
      }),
      "publish taken tag"
    ).rejects.toThrow("This release version already exists");
    expect(
      (
        await artifacts.listContents(fresh.binding.artifactId, {
          state: "frozen",
          tagged: true,
        })
      ).map((version) => version.tag),
      "releases"
    ).toEqual(["1.0.0", "1.0.1"]);
  });

  it("fences concurrent editors so only one save of a binding lands", async () => {
    const { artifacts, id, opened, projects } = await projectFixture();
    const first = { ...authored, "src/index.ts": "export const first = 1;" };
    const second = { ...authored, "src/index.ts": "export const second = 2;" };
    const results = await Promise.allSettled(
      [first, second].map((source) =>
        projects.saveWorkspaceSource({
          expected: opened.binding,
          moduleId: id,
          source,
        })
      )
    );
    expect(
      results.map((result) => result.status),
      "one save lands"
    ).toEqual(["fulfilled", "rejected"]);
    const [, rejected] = results;
    expect(
      rejected?.status === "rejected" ? rejected.reason : null,
      "the other conflicts"
    ).toBeInstanceOf(ModuleStoreConflictError);
    const saved = await projects.workspaceSource({ moduleId: id });
    expect(saved.source, "first editor wins").toEqual(first);
    expect(saved.binding.revision, "first editor wins").toBeGreaterThan(
      opened.binding.revision
    );
    expect(
      (await artifacts.getContent(saved.binding.contentId))?.state,
      "first editor wins"
    ).toBe("ready");
  });

  it("refuses packages and exports that do not hold together, persisting nothing", async () => {
    const source = await packagedFixture();
    const embedded = await packagedFixture({
      files: embeddingManifest(VALID_MANIFEST),
    });
    const alter = (fn: Parameters<typeof alteredPackage>[1], redigest = true) =>
      alteredPackage(source.encoded, fn, { redigest });
    const unsupported = (node: object) =>
      alter((envelope) => {
        envelope.content.tree["outputs/unsupported"] = node as never;
      });
    const disagreeing = (text: string) =>
      alteredPackage(
        embedded.encoded,
        async (envelope) => {
          const bytes = encoder.encode(text);
          const digest = await addBlob(envelope, bytes);
          envelope.content.tree[MODULE_CONTENT_MANIFEST_PATH] = {
            bytes: bytes.length,
            digest,
            mime: "application/json",
            type: "file",
          };
        },
        { redigest: true }
      );
    const imports: [string, Promise<string>, string][] = [
      [
        "symlink output",
        unsupported({ target: "program/server.js", type: "symlink" }),
        "must be a file or directory",
      ],
      [
        "socket output",
        unsupported({ type: "socket" }),
        "must be a file or directory",
      ],
      [
        "device output",
        unsupported({ type: "device" }),
        "must be a file or directory",
      ],
      [
        "pipe output",
        unsupported({ type: "pipe" }),
        "must be a file or directory",
      ],
      [
        "embedded manifest disagrees",
        disagreeing(
          JSON.stringify({ ...VALID_MANIFEST, views: { home: { path: "/" } } })
        ),
        "disagrees with its embedded source",
      ],
      [
        "embedded manifest unparseable",
        disagreeing("{ not json"),
        "embedded Manifest source is invalid",
      ],
      [
        "Content digest changed",
        alter((envelope) => {
          envelope.content.digest = "not-the-real-digest";
        }, false),
        "Content digest mismatch",
      ],
      [
        "blob bytes changed",
        alter((envelope) => {
          for (const digest of Object.keys(envelope.content.blobs)) {
            envelope.content.blobs[digest] = "bm90LXRoZS1yZWFsLWJ5dGVz";
          }
        }, false),
        "blob digest mismatch",
      ],
      [
        "Manifest entry absent",
        alter((envelope) => {
          envelope.content.manifest.program.entry =
            "outputs/program/missing.js";
        }, false),
        "absent from the Content tree",
      ],
      [
        "Manifest digest changed",
        alter((envelope) => {
          envelope.content.manifest.capabilities.push({
            alias: "network",
            capability: "host.network.fetch",
            reason: "Fetches data",
            required: false,
            version: 1,
          });
        }, false),
        "Manifest digest mismatch",
      ],
      [
        "not a package",
        Promise.resolve("{}"),
        "Unsupported Module Package format",
      ],
      ["not JSON", Promise.resolve("{"), "not valid JSON"],
      [
        "not canonical",
        Promise.resolve(JSON.stringify(JSON.parse(source.encoded), null, 1)),
        "not canonical",
      ],
      [
        "createdAt invalid",
        alter((envelope) => {
          envelope.content.createdAt = "not a date";
        }, false),
        "createdAt is invalid",
      ],
      [
        "blob not base64",
        alter((envelope) => {
          for (const digest of Object.keys(envelope.content.blobs)) {
            envelope.content.blobs[digest] = "***";
          }
        }, false),
        "not base64",
      ],
    ];
    for (const [stage, encoded, message] of imports) {
      const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
      const modules = new Modules();
      await expect(
        importModulePackage({ artifacts, encoded: await encoded, modules }),
        stage
      ).rejects.toThrow(message);
      expect(await artifacts.get(source.artifact.id), stage).toBe(null);
      expect(await modules.getModule(source.module.id), stage).toBe(null);
      expect(await modules.listRetainedManifests(), stage).toEqual([]);
    }

    const other = await packagedFixture();
    const encodes: [string, () => Promise<string>, string][] = [
      [
        "another Artifact",
        () =>
          encodeModulePackage({
            artifact: source.artifact,
            content: other.content,
            files: other.bytes,
            module: source.module,
            version: other.version,
          }),
        "belongs to another Artifact",
      ],
      [
        "another Module",
        () =>
          encodeModulePackage({
            artifact: source.artifact,
            content: source.content,
            files: source.bytes,
            module: other.module,
            version: source.version,
          }),
        "belongs to another Module",
      ],
      [
        "Content is not the version's",
        () =>
          encodeModulePackage({
            artifact: source.artifact,
            content: { ...source.content, id: other.content.id },
            files: source.bytes,
            module: source.module,
            version: source.version,
          }),
        "is not the version's Content",
      ],
      [
        "bytes do not match",
        () =>
          encodeModulePackage({
            artifact: source.artifact,
            content: source.content,
            files: { "outputs/program/server.js": encoder.encode("tampered") },
            module: source.module,
            version: source.version,
          }),
        "do not match the tree",
      ],
      [
        "legacy retained manifest disagrees",
        () =>
          packagedFixture({
            files: embeddingManifest({
              ...VALID_MANIFEST,
              views: { home: { path: "/" } },
            }),
          }).then(({ encoded }) => encoded),
        "Cannot export a legacy version",
      ],
    ];
    for (const [stage, attempt, message] of encodes) {
      await expect(Promise.resolve().then(attempt), stage).rejects.toThrow(
        message
      );
    }
  });

  it("refuses versions that are not frozen, tagged SemVer releases of the Module", async () => {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const built = (manifest: unknown = VALID_MANIFEST): FileInputs =>
      embeddingManifest(manifest);
    const artifact = await artifacts.create({
      entries: built(),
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
    const versions = createModuleVersions({ artifacts, store });
    let latest: Content = artifact.content;
    const next = async (entries: FileInputs, freeze?: { tag?: string }) => {
      const successor = await artifacts.revise({
        artifactId: artifact.id,
        changes: { put: entries, replace: true },
        contentId: latest.id,
        expectedRevision: latest.revision,
      });
      latest =
        freeze === undefined
          ? successor
          : await artifacts.freeze(successor.id, freeze);
      return latest;
    };
    const untagged = await next(built(), {});
    const nightly = await next(built(), { tag: "nightly" });
    const outputOnly = await next(PROGRAM_FILES, { tag: "1.1.0" });
    const missing = await next(
      built({ ...VALID_MANIFEST, program: { entry: "outputs/program/x.js" } }),
      { tag: "1.2.0" }
    );
    const broken = await next(
      {
        ...PROGRAM_FILES,
        [MODULE_CONTENT_MANIFEST_PATH]: { bytes: "{ not json" },
      },
      { tag: "1.3.0" }
    );
    const valid = await next(built(), { tag: "1.4.0" });
    const ready = await next(built());
    const foreign = await artifacts.create({
      entries: built(),
      freeze: { tag: "1.0.0" },
      id: artifactIdSchema.parse("artifact-2"),
      name: "Other",
      type: MODULE_MIME,
    });
    const refusals: [string, string, Thrown][] = [
      ["mutable", ready.id, "must be frozen"],
      ["untagged", untagged.id, "has no SemVer tag"],
      ["non-SemVer tag", nightly.id, ModuleManifestValidationError],
      [
        "output-only without retained manifest",
        outputOnly.id,
        "carries no Module manifest",
      ],
      ["entry absent", missing.id, "absent from the Content tree"],
      ["unparseable manifest source", broken.id, ModuleManifestValidationError],
      [
        "another Module's Artifact",
        foreign.content?.id ?? "",
        ModuleManifestValidationError,
      ],
    ];
    for (const [stage, contentId, error] of refusals) {
      await expect(
        versions.get({
          contentId: contentIdSchema.parse(contentId),
          moduleId: module.id,
        }),
        stage
      ).rejects.toThrow(error);
    }
    expect(
      await versions.get({
        contentId: artifact.content.id,
        moduleId: moduleIdSchema.parse("missing"),
      }),
      "missing Module"
    ).toBe(null);
    expect(
      await versions.get({
        contentId: contentIdSchema.parse("missing"),
        moduleId: module.id,
      }),
      "missing Content"
    ).toBe(null);
    expect(
      (await versions.list({ moduleId: module.id })).items.map(
        (version) => version.contentId
      ),
      "list skips invalid versions"
    ).toEqual(sortedIds([artifact.content.id, valid.id]));
    await store.retainManifest({
      contentId: outputOnly.id,
      manifest: parseModuleManifest(VALID_MANIFEST),
      module,
    });
    expect(
      (await versions.get({ contentId: outputOnly.id, moduleId: module.id }))
        ?.manifest,
      "output-only with retained manifest"
    ).toEqual(parseModuleManifest(VALID_MANIFEST));
  });

  it("parses Manifest source into one canonical value and refuses what it cannot run", async () => {
    const legacy = {
      capabilities: [
        {
          alias: "weather",
          capability: "host.network.fetch",
          reason: "Loads forecasts",
          required: false,
          version: 1,
        },
        {
          alias: "account",
          capability: "host.account.read",
          reason: "Reads the profile",
          required: true,
          version: 2,
        },
      ],
      compatibility: { gateway: "1", runtime: "bun@1" },
      data: { protocol: "drizzle-sqlite@1" },
      format: "foundry.module/1",
      program: { entry: "outputs/program/index.js" },
      views: { home: { path: "/" }, settings: { path: "/settings" } },
    } as const;
    const parsed = parseModuleManifest(legacy);
    expect(
      parsed.capabilities.map((request) => request.alias),
      "legacy canonical order"
    ).toEqual(["account", "weather"]);
    expect(isStrictModuleManifest(parsed), "legacy format").toBe(false);
    expect(Object.keys(parsed.views), "legacy View order").toEqual([
      "home",
      "settings",
    ]);
    expect(
      await digestJson(
        parseModuleManifest({
          ...legacy,
          capabilities: [...legacy.capabilities].reverse(),
        })
      ),
      "legacy digest-stable"
    ).toBe(await digestJson(parsed));
    expect(
      parseModuleManifestSourceText(JSON.stringify(legacy)),
      "source text"
    ).toEqual(parsed);

    const strict = parseModuleManifest(STRICT_MANIFEST);
    expect(strict, "strict").toMatchObject({
      format: "foundry.module-manifest/1",
      persistence: { files: "installation" },
      resources: { cpus: 1, memoryBytes: 268_435_456 },
    });
    expect(isStrictModuleManifest(strict), "strict").toBe(true);
    expect(Object.isFrozen(strict), "strict frozen").toBe(true);
    expect(parseModuleManifest(strict), "strict reparse").toEqual(strict);
    const reordered = parseModuleManifest({
      ...STRICT_MANIFEST,
      editors: [
        {
          ...STRICT_MANIFEST.editors[0],
          mimeTypes: ["text/markdown", "text/plain"],
        },
      ],
      network: {
        ...STRICT_MANIFEST.network,
        destinations: [
          { host: "cdn.example.com" },
          { host: "API.example.com", ports: [443] },
        ],
      },
    });
    expect(
      isStrictModuleManifest(reordered) && reordered.network?.destinations,
      "network destinations normalized"
    ).toEqual([
      { host: "api.example.com", ports: [443] },
      { host: "cdn.example.com" },
    ]);
    expect(
      validateModuleManifestBuild({
        capabilities: [
          { capability: "host.account.read", version: 2 },
          { capability: "host.network.fetch", version: 1 },
        ],
        manifest: legacy,
        paths: ["outputs/program/index.js"],
      }),
      "build validation"
    ).toMatchObject({ program: legacy.program });
    expect(
      validateModuleManifestBuild({
        capabilities: [],
        manifest: STRICT_MANIFEST,
        paths: ["outputs/program/server.js"],
      }),
      "strict build validation"
    ).toEqual(strict);

    const strictRefusals: [string, object, string][] = [
      [
        "top-level $schema",
        { $schema: "./foundry.module.schema.json" },
        'Unrecognized key: "$schema"',
      ],
      [
        "data without persistence",
        {
          data: { protocol: "drizzle-sqlite@1" },
          persistence: { files: "none" },
        },
        'data requires persistence.files "installation"',
      ],
      [
        "data with no persistence",
        { data: { protocol: "drizzle-sqlite@1" }, persistence: undefined },
        'data requires persistence.files "installation"',
      ],
      [
        "editor for undeclared View",
        {
          editors: [{ mimeTypes: ["text/plain"], mode: "read", view: "nope" }],
        },
        'editor View "nope" is not declared in views',
      ],
      [
        "two editors for one View",
        {
          editors: [
            { mimeTypes: ["text/plain"], mode: "read", view: "edit" },
            { mimeTypes: ["text/markdown"], mode: "write", view: "edit" },
          ],
        },
        'editor View "edit" is declared more than once',
      ],
      [
        "repeated editor MIME type",
        {
          editors: [
            {
              mimeTypes: ["text/plain", "text/plain"],
              mode: "read",
              view: "edit",
            },
          ],
        },
        "editor MIME types must be unique",
      ],
      [
        "editor mode",
        {
          editors: [{ mimeTypes: ["text/plain"], mode: "admin", view: "edit" }],
        },
        "editors.0.mode",
      ],
      [
        "capability under two aliases",
        {
          capabilities: [
            {
              alias: "paris",
              capability: "host.weather.read",
              constraints: { city: "Paris" },
              reason: "Paris",
              version: 1,
            },
            {
              alias: "rome",
              capability: "host.weather.read",
              constraints: { city: "Rome" },
              reason: "Rome",
              version: 2,
            },
          ],
        },
        'capability "host.weather.read" is requested more than once',
      ],
      [
        "repeated network destination",
        {
          network: {
            destinations: [
              { host: "api.example.com" },
              { host: "api.example.com" },
            ],
            reason: "x",
          },
        },
        'network destination "api.example.com" is duplicated',
      ],
      [
        "network address",
        { network: { destinations: [{ host: "10.0.0.1" }], reason: "x" } },
        "must be a DNS host name",
      ],
      [
        "non-positive resource",
        { resources: { memoryBytes: 0 } },
        "resources.memoryBytes",
      ],
      [
        "unknown setting",
        { settings: { "theme.color": { default: 1 } } },
        "theme.color is not a Module setting",
      ],
      [
        "network setting",
        { settings: { network: { default: 1 } } },
        "network is authority, not a setting",
      ],
      [
        "Artifact access setting",
        { settings: { "artifacts.access": { default: 1 } } },
        "artifacts.access is authority, not a setting",
      ],
      [
        "idle policy setting",
        { settings: { "sandbox.idlePolicy": { default: 1 } } },
        "sandbox.idlePolicy is a host sandbox policy",
      ],
      [
        "resource setting",
        { settings: { "resources.memoryBytes": { minimum: 1 } } },
        "declare resources.memoryBytes in resources, not settings",
      ],
      [
        "fractional count",
        { settings: { "authoring.maxSteps": { default: 1.5 } } },
        "authoring.maxSteps must be a positive integer",
      ],
      [
        "default below minimum",
        { settings: { "explorer.pageSize": { default: 10, minimum: 20 } } },
        "explorer.pageSize default must not be below its minimum",
      ],
      [
        "empty setting request",
        { settings: { "explorer.pageSize": {} } },
        "explorer.pageSize must declare a default or a minimum",
      ],
      [
        "unknown format",
        { format: "foundry.module/2" },
        'unsupported format "foundry.module/2"; this reader supports foundry.module/1 and foundry.module-manifest/1',
      ],
    ];
    for (const [stage, change, message] of strictRefusals) {
      expect(
        () => parseModuleManifest({ ...STRICT_MANIFEST, ...change }),
        stage
      ).toThrow(message);
    }
    const legacyRefusals: [string, () => unknown, Thrown][] = [
      [
        "not an object",
        () => parseModuleManifest([]),
        "unsupported format null",
      ],
      [
        "not JSON",
        () => parseModuleManifestSourceText("not JSON"),
        ModuleManifestValidationError,
      ],
      [
        "View route",
        () =>
          parseModuleManifest({
            ...legacy,
            views: { broken: { path: "/settings//account" } },
          }),
        "absolute route",
      ],
      [
        "legacy persistence",
        () =>
          parseModuleManifest({ ...legacy, persistence: { files: "none" } }),
        "persistence",
      ],
      [
        "app kind",
        () => parseModuleManifest({ ...VALID_MANIFEST, kind: "app" }),
        ModuleManifestValidationError,
      ],
      [
        "agent kind",
        () => parseModuleManifest({ ...VALID_MANIFEST, kind: "agent" }),
        ModuleManifestValidationError,
      ],
      [
        "QuickJS runtime",
        () =>
          parseModuleManifest({
            ...VALID_MANIFEST,
            compatibility: { gateway: "1", runtime: "quickjs@1" },
          }),
        ModuleManifestValidationError,
      ],
      [
        "multiple Programs",
        () =>
          parseModuleManifest({
            ...VALID_MANIFEST,
            programs: [VALID_MANIFEST.program, VALID_MANIFEST.program],
          }),
        ModuleManifestValidationError,
      ],
      [
        "unnamespaced capability",
        () =>
          parseModuleManifest({
            ...legacy,
            capabilities: [
              { ...legacy.capabilities[0], capability: "weather" },
            ],
          }),
        ModuleManifestValidationError,
      ],
      [
        "escaped path",
        () =>
          parseModuleManifest({
            ...VALID_MANIFEST,
            program: { entry: "outputs/../secret.js" },
          }),
        ModuleManifestValidationError,
      ],
      [
        "unknown schema dialect",
        () =>
          parsePortableSchema({
            $schema: "https://json-schema.org/draft/2020-12/schema",
            type: "object",
          }),
        ModuleManifestValidationError,
      ],
      [
        "arbitrary schema JSON",
        () =>
          parsePortableSchema({ $schema: PORTABLE_SCHEMA_DIALECT, oneOf: [] }),
        ModuleManifestValidationError,
      ],
      [
        "schema properties without object",
        () =>
          parsePortableSchema({
            $schema: PORTABLE_SCHEMA_DIALECT,
            properties: {},
          }),
        ModuleManifestValidationError,
      ],
      [
        "unavailable capability",
        () =>
          validateModuleManifestBuild({
            capabilities: [{ capability: "host.account.read", version: 2 }],
            manifest: legacy,
            paths: ["outputs/program/index.js"],
          }),
        "selects unavailable capability",
      ],
      [
        "build entry absent",
        () =>
          validateModuleManifestBuild({
            capabilities: [],
            manifest: legacy,
            paths: [],
          }),
        "absent from the Content tree",
      ],
    ];
    expect(
      parsePortableSchema({
        $schema: PORTABLE_SCHEMA_DIALECT,
        type: "object",
      }),
      "portable schema"
    ).toEqual({ $schema: PORTABLE_SCHEMA_DIALECT, type: "object" });
    for (const [stage, attempt, error] of legacyRefusals) {
      expect(attempt, stage).toThrow(error);
    }
  });

  it("binds a Manifest to one frozen Content and refuses mismatched identity", async () => {
    const { artifact, content } = await packagedFixture({ tag: "1.2.3" });
    const module = defineModule({
      artifact,
      id: moduleIdSchema.parse("bound"),
    });
    const foreign = defineModule({
      artifact: { id: artifactIdSchema.parse("elsewhere"), type: MODULE_MIME },
      id: moduleIdSchema.parse("foreign"),
    });
    expect(
      defineModuleVersion({
        artifact,
        content,
        manifest: VALID_MANIFEST,
        module,
      }),
      "bound"
    ).toMatchObject({
      contentId: content.id,
      digest: content.digest,
      tag: "1.2.3",
    });
    expect(
      parseModuleVersionContent({
        manifest: VALID_MANIFEST,
        tag: "1.2.3",
        tree: content.tree,
      }),
      "parsed Content"
    ).toEqual(parseModuleManifest(VALID_MANIFEST));
    const refusals: [
      string,
      Partial<Parameters<typeof defineModuleVersion>[0]>,
      Thrown,
    ][] = [
      [
        "generating Content",
        { content: { ...content, state: "generating" } },
        "a Module version must be frozen",
      ],
      [
        "failed Content",
        { content: { ...content, state: "failed" } },
        "a Module version must be frozen",
      ],
      [
        "ready Content",
        { content: { ...content, state: "ready" } },
        "a Module version must be frozen",
      ],
      [
        "Content of another Artifact",
        {
          content: {
            ...content,
            artifactId: artifactIdSchema.parse("another"),
          },
        },
        ModuleManifestValidationError,
      ],
      ["foreign Module", { module: foreign }, ModuleManifestValidationError],
      [
        "non-SemVer tag",
        { content: { ...content, tag: "not-semver" } },
        ModuleManifestValidationError,
      ],
      [
        "no tag",
        { content: { ...content, tag: null } },
        ModuleManifestValidationError,
      ],
      [
        "entry absent",
        {
          manifest: {
            ...VALID_MANIFEST,
            program: { entry: "outputs/program/missing.js" },
          },
        },
        ModuleManifestValidationError,
      ],
    ];
    for (const [stage, change, error] of refusals) {
      expect(
        () =>
          defineModuleVersion({
            artifact,
            content,
            manifest: VALID_MANIFEST,
            module,
            ...change,
          }),
        stage
      ).toThrow(error);
    }
  });

  it("resolves settings from host defaults, Manifest requests and user values", () => {
    const strict = (change: object) =>
      parseModuleManifest({ ...STRICT_MANIFEST, ...change });
    const effective = (
      manifest: ModuleManifest | null,
      policy?: ModuleSettingsHostPolicy,
      user?: ModuleSettingValues
    ) =>
      requireModuleSettings({
        ...(policy === undefined ? {} : { policy }),
        requests: moduleSettingRequests(manifest),
        ...(user === undefined ? {} : { user }),
      });
    const problems = (
      manifest: ModuleManifest | null,
      user?: ModuleSettingValues
    ) => {
      const resolution = resolveModuleSettings({
        requests: moduleSettingRequests(manifest),
        ...(user === undefined ? {} : { user }),
      });
      return resolution.ok ? [] : resolution.problems.map((p) => p.message);
    };
    for (const manifest of [null, parseModuleManifest(VALID_MANIFEST)]) {
      expect(effective(manifest), "host defaults").toMatchObject({
        "authoring.deadline": 600_000,
        "authoring.maxSteps": 20,
        "authoring.source.maxBytes": 16_777_216,
        "queues.authoring.concurrency": 1,
        "queues.workflows.concurrency": 1,
        "resources.cpus": 1,
        "resources.memoryBytes": 2 * GIB,
        "sandbox.idlePolicy": "keep-on",
      });
    }
    expect(effective(strict({})), "Manifest defaults").toMatchObject({
      "authoring.maxSteps": 10,
      "queues.workflows.concurrency": 2,
    });
    expect(
      effective(strict({}), undefined, {
        "authoring.maxSteps": 15,
        "queues.workflows.concurrency": 4,
      }),
      "user values"
    ).toMatchObject({
      "authoring.maxSteps": 15,
      "queues.workflows.concurrency": 4,
    });
    const minimums = strict({
      resources: { cpus: 2, memoryBytes: 256 * 1024 * 1024 },
      settings: { "explorer.pageSize": { minimum: 50 } },
    });
    expect(
      effective(
        minimums,
        withModuleSettingDefaults({ "resources.memoryBytes": GIB / 8 })
      ),
      "minimums raise host defaults"
    ).toMatchObject({
      "explorer.pageSize": 100,
      "resources.cpus": 2,
      "resources.memoryBytes": 256 * 1024 * 1024,
    });
    expect(
      effective(minimums)["resources.memoryBytes"],
      "resources are minimums over the default policy"
    ).toBe(2 * GIB);
    const unmeetable = strict({ resources: { memoryBytes: 4 * GIB } });
    expect(problems(unmeetable), "unmeetable minimum").toEqual([
      `The Module requires resources.memoryBytes of at least ${4 * GIB} bytes; this host allows at most ${2 * GIB}`,
    ]);
    expect(() => effective(unmeetable), "unmeetable minimum").toThrow(
      ModuleSettingsError
    );
    expect(
      problems(strict({ resources: { cpus: 2 } }), { "resources.cpus": 1 }),
      "user below minimum"
    ).toEqual([
      "resources.cpus is set to 1 CPUs; the Module requires at least 2",
    ]);
    expect(
      problems(null, { "queues.authoring.concurrency": 2 }),
      "user above ceiling"
    ).toEqual([
      "queues.authoring.concurrency is set to 2 runs; this host allows at most 1",
    ]);

    expect(
      Object.keys(
        parseModuleSettingValues({
          "authoring.maxSteps": 5,
          "resources.cpus": 1.5,
        })
      ),
      "valid values ordered"
    ).toEqual(["authoring.maxSteps", "resources.cpus"]);
    const values: [string, unknown, Thrown][] = [
      ["network", 1, "network is authority, not a setting"],
      ["host.operations", 1, "host.operations is authority, not a setting"],
      ["artifacts.access", 1, "artifacts.access is authority, not a setting"],
      ["sandbox.idlePolicy", 1, "sandbox.idlePolicy is a host sandbox policy"],
      ["theme", 1, "theme is not a Module setting"],
      ["authoring.maxSteps", 0, "must be a positive integer"],
      ["authoring.maxSteps", "5", "must be a positive integer"],
      ["resources.memoryBytes", 3 * GIB, "this host allows at most"],
    ];
    for (const [key, value, message] of values) {
      expect(
        () => parseModuleSettingValues({ [key]: value }),
        `${key} = ${String(value)}`
      ).toThrow(message);
    }
    expect(() => parseModuleSettingValues([]), "not an object").toThrow(
      ModuleSettingsError
    );
  });

  it("admits editor proposals and audits a build workspace against saved source", async () => {
    const snapshot = {
      "foundry.module.json": JSON.stringify(VALID_MANIFEST),
      "src/a.ts": "a",
      "src/b.ts": "b",
    };
    const proposed = {
      "foundry.module.json": snapshot["foundry.module.json"],
      "src/a.ts": "a2",
      "src/c.ts": "c",
    };
    const changes = moduleSourceChanges(snapshot, proposed);
    expect(changes, "proposal").toEqual({
      "src/a.ts": "a2",
      "src/b.ts": null,
      "src/c.ts": "c",
    });
    expect(applyModuleSourceChanges(snapshot, changes), "applied").toEqual(
      proposed
    );
    expect(moduleSourceChanges(snapshot, snapshot), "no change").toEqual({});
    expect(
      () => validateModuleSourceProposal(snapshot, changes),
      "admitted"
    ).not.toThrow();
    const small = {
      maxBytes: 1_000_000,
      maxFileCodeUnits: 5,
      maxFiles: 10,
      maxPathCharacters: 100,
    };
    const refusals: [string, () => void, Thrown][] = [
      [
        "escaping path",
        () => validateModuleSourceProposal(snapshot, { "../escape.ts": "x" }),
        ModuleSourceAdmissionError,
      ],
      [
        "file too long",
        () =>
          validateModuleSourceProposal(
            snapshot,
            { "src/big.ts": "x".repeat(10) },
            small
          ),
        "UTF-16 code units",
      ],
      [
        "Manifest removed",
        () =>
          validateModuleSourceProposal(snapshot, {
            "foundry.module.json": null,
          }),
        "The proposal removes foundry.module.json.",
      ],
      [
        "Manifest broken",
        () =>
          validateModuleSourceProposal(snapshot, {
            "foundry.module.json": "{",
          }),
        "foundry.module.json is not a valid Manifest",
      ],
      [
        "admission",
        () => admitModuleSource({ "../up": "" }),
        ModuleSourceAdmissionError,
      ],
    ];
    for (const [stage, attempt, error] of refusals) {
      expect(attempt, stage).toThrow(error);
    }
    const limits = {
      maxBytes: 12,
      maxFileCodeUnits: 6,
      maxFiles: 3,
      maxPathCharacters: 8,
    };
    expect(
      moduleSourceAdmissionProblem({ a: "", b: "", c: "", d: "" }, limits),
      "file count"
    ).toBe("Source has 4 files; the limit is 3.");
    expect(
      moduleSourceAdmissionProblem({ abcdefghi: "" }, limits),
      "path length"
    ).toContain("longer than 8 characters");
    for (const bad of ["/abs", "../up", "a//b", "a\\b"]) {
      expect(
        moduleSourceAdmissionProblem({ [bad]: "" }, limits),
        bad
      ).toContain("portable relative path");
    }

    const root = "/workspace";
    const workspace = (
      text: string,
      extra?: { readonly path: string; readonly type: string }
    ): ModuleBuildWorkspace => ({
      list: () =>
        Promise.resolve([
          { path: `${root}/app.ts`, type: "file" },
          ...(extra ? [extra] : []),
        ]),
      readFile: () => Promise.resolve(encoder.encode(text)),
    });
    const audit = (
      files: ModuleBuildWorkspace,
      signal = new AbortController().signal
    ) => auditModuleBuildWorkspace(files, { "app.ts": "saved" }, signal, root);
    for (const derived of [
      "node_modules",
      "packages/app/generated",
      "packages/app/dist",
      "packages/server/.turbo",
      "bun.lock",
    ]) {
      await expect(
        audit(workspace("saved", { path: `${root}/${derived}`, type: "file" })),
        derived
      ).resolves.toBe(undefined);
    }
    await expect(audit(workspace("changed")), "changed bytes").rejects.toThrow(
      "changed saved source"
    );
    await expect(
      audit(workspace("saved", { path: `${root}/added.ts`, type: "file" })),
      "undeclared source"
    ).rejects.toThrow("undeclared source");
    await expect(
      audit(workspace("saved", { path: `${root}/linked`, type: "symlink" })),
      "symlink"
    ).rejects.toThrow("undeclared source");
    await expect(
      audit(workspace("saved"), AbortSignal.abort()),
      "cancelled"
    ).rejects.toThrow();
    const paths: [string, boolean, boolean][] = [
      ["node_modules/x/index.js", true, false],
      ["packages/app/dist/index.js", true, true],
      ["packages/app/generated", true, false],
      ["packages/app/src/index.ts", false, false],
      ["packages/app/dist", true, false],
      ["packages/app/dist/../../x", true, false],
      [".env", false, false],
    ];
    for (const [candidate, derived, output] of paths) {
      expect(
        [isDerivedBuildPath(candidate), isModuleBuildOutputPath(candidate)],
        candidate
      ).toEqual([derived, output]);
    }
  });

  it("captures workspace source through an injected filesystem with POSIX paths", async () => {
    const files = new Map([
      ["C:\\workspace\\bun.lock", "lock"],
      ["C:\\workspace\\src\\index.ts", "authored"],
      ["C:\\workspace\\bad.ts", "\uFFFF"],
    ]);
    const filesystem = (withBad: boolean) => ({
      readDirectory: (directory: string) =>
        Promise.resolve(
          directory === "C:\\workspace"
            ? [
                { name: "bun.lock", type: "file" as const },
                { name: "src", type: "directory" as const },
                { name: "node_modules", type: "directory" as const },
                ...(withBad ? [{ name: "bad.ts", type: "file" as const }] : []),
              ]
            : [{ name: "index.ts", type: "file" as const }]
        ),
      readFile: (file: string) =>
        file.endsWith("bad.ts")
          ? Promise.resolve(new Uint8Array([0xff]))
          : Promise.resolve(encoder.encode(files.get(file) ?? "")),
      separator: "\\" as const,
    });
    expect(
      await captureModuleWorkspaceSource(filesystem(false), "C:\\workspace"),
      "captured"
    ).toEqual({ "bun.lock": "lock", "src/index.ts": "authored" });
    await expect(
      captureModuleWorkspaceSource(filesystem(true), "C:\\workspace"),
      "non-UTF-8"
    ).rejects.toThrow("is not UTF-8");
  });

  it("captures Node workspace source from a real directory, excluding secrets and generated data", async () => {
    await withTempDirectory(async (root) => {
      const files = {
        ".aws/token": "credentials",
        ".env": "secret",
        ".npmrc": "token",
        "bun.lock": "lock",
        "data.sqlite-wal": "database",
        "node_modules/pkg/index.js": "dependency",
        "packages/app/dist/index.js": "output",
        "packages/module-sdk/dist/index.js": "sdk",
        "packages/server/generated/schema.ts": "generated",
        "src/index.ts": "source",
      };
      for (const [file, text] of Object.entries(files)) {
        await mkdir(path.dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), text);
      }
      expect(await captureNodeSource(root), "captured").toEqual({
        "bun.lock": "lock",
        "packages/module-sdk/dist/index.js": "sdk",
        "src/index.ts": "source",
      });
      await symlink(join(root, "src/index.ts"), join(root, "link.ts"));
      await expect(captureNodeSource(root), "symlink").rejects.toThrow(
        "unsupported symlink"
      );
      await rm(join(root, "link.ts"));
      await writeFile(join(root, "src/index.ts"), new Uint8Array([0xff]));
      await expect(captureNodeSource(root), "non-UTF-8").rejects.toThrow(
        "is not UTF-8"
      );
    });
  });

  it("keeps the committed Manifest JSON Schema and editor mapping in sync with the parser", async () => {
    const packageRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../.."
    );
    const committed = JSON.parse(
      await readFile(
        path.join(packageRoot, MODULE_MANIFEST_SCHEMA_PATH),
        "utf8"
      )
    ) as unknown;
    expect(committed, "committed schema").toEqual(moduleManifestJsonSchema());
    const schema = moduleManifestJsonSchema() as unknown as {
      readonly oneOf: readonly {
        readonly properties: Record<string, { const?: string }>;
        readonly additionalProperties: boolean;
      }[];
    };
    expect(
      schema.oneOf.map((member) => member.properties.format?.const),
      "both formats"
    ).toEqual(["foundry.module/1", "foundry.module-manifest/1"]);
    for (const member of schema.oneOf) {
      expect(member.additionalProperties, "closed").toBe(false);
      expect(member.properties, "no $schema").not.toHaveProperty("$schema");
    }
    expect(MODULE_MANIFEST_SCHEMA_FILE_MATCH, "file match").toEqual([
      "foundry.module.json",
    ]);
    const settings = JSON.parse(
      await readFile(
        path.join(packageRoot, "../../.vscode/settings.json"),
        "utf8"
      )
    ) as { "json.schemas": { fileMatch: string[]; url: string }[] };
    expect(settings["json.schemas"], "editor settings").toContainEqual({
      fileMatch: ["foundry.module.json"],
      url: `./packages/modules/${MODULE_MANIFEST_SCHEMA_PATH}`,
    });
    expect(
      () =>
        parseModuleManifest({
          ...STRICT_MANIFEST,
          editors: [
            { mimeTypes: ["text/plain"], mode: "read", view: "missing" },
          ],
        }),
      "refinements stay with the parser"
    ).toThrow("not declared in views");
  });

  it("refuses create, import and delete called inside a caller's Artifact transaction", async () => {
    const database = await fileDatabases.open();
    const registry = new Modules({
      store: new SqliteModuleStore({ database, scope: "s" }),
    });
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const projects = createModuleProjects({ artifacts, store: registry });
    const management = createModuleManagement({
      artifacts,
      programs: {
        delete: () => Promise.resolve(),
        selectVersion: () => Promise.reject(new Error("unused")),
      },
      store: registry,
    });
    const id = moduleIdSchema.parse("notes");
    const packaged = await packagedFixture();
    const inside: [string, () => Promise<unknown>][] = [
      [
        "create",
        () => projects.create({ id, name: "Notes", source: authored }),
      ],
      [
        "import",
        () =>
          importModulePackage({
            artifacts,
            encoded: packaged.encoded,
            modules: registry,
          }),
      ],
    ];
    for (const [stage, attempt] of inside) {
      await expect(
        artifacts.transaction(async () => {
          await attempt();
          throw new Error("host rollback");
        }),
        stage
      ).rejects.toBeInstanceOf(ModuleCrossStoreError);
    }
    expect(await registry.getModule(id), "nothing registered").toBe(null);
    expect(
      (await artifacts.list({ includeArchived: true })).items,
      "nothing written"
    ).toEqual([]);
    const created = await projects.create({
      id,
      name: "Notes",
      source: authored,
    });
    expect(created.idempotent, "outside a transaction").toBe(false);
    await expect(
      artifacts.transaction(() => management.deleteModule({ moduleId: id })),
      "delete"
    ).rejects.toBeInstanceOf(ModuleCrossStoreError);
    expect(await registry.getModule(id), "delete refused").toEqual(
      created.module
    );

    const hostStore = new MemoryArtifactStore();
    await hostStore.transaction(async (view) => {
      const hosted = new Artifacts({ store: view });
      await expect(
        createModuleProjects({
          artifacts: hosted,
          store: new Modules(),
        }).create({ id, name: "Notes", source: authored }),
        "host durability"
      ).rejects.toBeInstanceOf(ModuleCrossStoreError);
    });
    const deferring = {
      transaction: <T>(
        work: (
          scoped: never,
          effects: { afterCommit(effect: () => Promise<void>): void }
        ) => Promise<T>
      ) => work(undefined as never, { afterCommit: () => undefined }),
    };
    await expect(
      importModulePackage({
        artifacts: deferring,
        encoded: packaged.encoded,
        modules: new Modules(),
      }),
      "deferred afterCommit"
    ).rejects.toBeInstanceOf(ModuleCrossStoreError);
  });
});
