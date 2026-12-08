import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import {
  createModuleAccess,
  createModuleManagement,
  encodeModulePackage,
  importModulePackage,
  installationIdSchema,
  installationPrincipal,
  MODULE_SETTING_HOST_POLICY,
  type ModuleId,
  Modules,
  moduleIdSchema,
  PORTABLE_SCHEMA_DIALECT,
  preflightModuleActivation,
} from "@foundry/modules";
import {
  createModuleCapabilityCatalog,
  type ModuleCapabilityProvider,
} from "@foundry/modules/gateway";
import {
  createModuleSelectedCheckouts,
  createNodeModulePlatform,
} from "@foundry/modules/node";
import { createModuleInstallations } from "@foundry/modules/platform";
import type { ModuleStore } from "@foundry/modules/store";
import { MemoryModuleStore } from "@foundry/modules/store/memory";
import { SqliteModuleStore } from "@foundry/modules/store/sqlite";
import { describe, expect, it } from "vitest";
import { programHost } from "./helpers/program-host";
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
