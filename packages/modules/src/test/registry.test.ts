import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import {
  defineModule,
  defineModuleVersion,
  type Installation,
  installationIdSchema,
  MAX_START_ATTEMPTS,
  MODULE_CAPABILITY_ACTION,
  MODULE_HOST_PRINCIPAL,
  ModuleStoreConflictError,
  Modules,
  moduleIdSchema,
  moduleInstallationPrincipal,
  runtimeInstanceIdSchema,
  type StopInstallationCause,
} from "@foundry/modules";
import type { ModuleStore } from "@foundry/modules/store";
import { MemoryModuleStore } from "@foundry/modules/store/memory";
import { SqliteModuleStore } from "@foundry/modules/store/sqlite";
import { describe, expect, it } from "vitest";
import { moduleFixture, VALID_MANIFEST } from "./helpers/module-fixture";
import { libsqlDatabases } from "./helpers/sqlite";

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
  // The on-disk lifecycle exceeded five seconds under shared Linux CI load.
  const lifecycleTimeout = kind.name === "SQLite file" ? 30_000 : 5000;
  it(
    "keeps Modules, retained manifests and Installations through their lifecycle and a reopen",
    async () => {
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
      const released = await settle(
        await stop(releasing, "takeover"),
        "stopped"
      );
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
      expect(
        await again.getRetainedManifest(version.contentId),
        "kept"
      ).toEqual(version.manifest);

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
    },
    lifecycleTimeout
  );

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
