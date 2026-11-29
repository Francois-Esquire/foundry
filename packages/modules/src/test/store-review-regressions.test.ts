import type { ArtifactId, ContentId } from "@foundry/artifacts";
import { describe, expect, test } from "vitest";

import type { InstallationId, ModuleId, RuntimeInstanceId } from "../domain";
import { ModuleStoreConflictError } from "../errors";
import { Modules } from "../modules";
import type { Module, StoredInstallation } from "../records";
import type { ModuleStore } from "../store";
import { MemoryModuleStore } from "../store/memory";
import { SqliteModuleStore } from "../store/sqlite";
import { modulePositions } from "../store/tables";
import { libsqlDatabases } from "./helpers/sqlite";

const memory = libsqlDatabases("memory");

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

async function d1Store(
  options: { readonly maintainPositions?: boolean } = {}
): Promise<SqliteModuleStore> {
  return new SqliteModuleStore({
    database: await memory.open(),
    ...options,
    scope: "d1",
    transactions: false,
  });
}

async function seeded(store: ModuleStore): Promise<Modules> {
  const owner = module("owner");
  const modules = new Modules({ store });
  await modules.registerModule({ module: owner });
  await modules.createInstallation({
    id: "inst" as InstallationId,
    now: 0,
    version: {
      artifactId: owner.artifactId,
      contentId: "content" as ContentId,
      moduleId: owner.id,
    },
  });
  await modules.startInstallation({
    by: "user",
    expectedGeneration: 0,
    holder: "a",
    installationId: "inst" as InstallationId,
    leaseExpiresAt: 1000,
    now: 1,
  });
  return modules;
}

describe("SqliteModuleStore without transactions", () => {
  test("does not maintain positions by default", async () => {
    const database = await memory.open();
    const store = new SqliteModuleStore({
      database,
      scope: "d1",
      transactions: false,
    });
    await store.commit({ putModules: [module("b"), module("a")] });
    await store.commit({
      preconditions: { installationGenerations: keyed("inst", null) },
      putInstallations: [installation("inst", module("a"))],
    });
    expect(await database.select().from(modulePositions)).toEqual([]);
    expect(
      (await store.listModules({ limit: 10 })).items.map((item) => item.id)
    ).toEqual(["a", "b"]);
  });

  test("refuses to maintain positions", async () => {
    await expect(d1Store({ maintainPositions: true })).rejects.toThrow(
      RangeError
    );
  });
});

describe("Modules installation changes against the owner they read", () => {
  test.each([
    ["MemoryModuleStore", () => Promise.resolve(new MemoryModuleStore())],
    ["SqliteModuleStore without transactions", () => d1Store()],
  ])("an uncontended container update succeeds on %s", async (_, open) => {
    const store = await open();
    const modules = await seeded(withoutTransaction(store));
    const updated = await modules.setInstallationContainerId({
      containerId: "container",
      expectedGeneration: 1,
      installationId: "inst" as InstallationId,
      now: 2,
    });
    expect(updated.containerId).toBe("container");
    expect(updated.leaseExpiresAt).toBe(1000);
  });

  test.each([
    ["MemoryModuleStore", () => Promise.resolve(new MemoryModuleStore())],
    ["SqliteModuleStore without transactions", () => d1Store()],
  ])(
    "a container update does not overwrite a concurrent renewal on %s",
    async (_, open) => {
      const store = await open();
      const renewer = await seeded(withoutTransaction(store));
      const read = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const updater = new Modules({
        store: withoutTransaction(store, async (id) => {
          const stored = await store.getInstallation(id);
          read.resolve();
          await gate.promise;
          return stored;
        }),
      });
      const update = updater.setInstallationContainerId({
        containerId: "container",
        expectedGeneration: 1,
        installationId: "inst" as InstallationId,
        now: 3,
      });
      await read.promise;
      await renewer.renewInstallationLease({
        expectedGeneration: 1,
        holder: "a",
        installationId: "inst" as InstallationId,
        leaseExpiresAt: 5000,
        now: 2,
      });
      gate.resolve();
      await expect(update).rejects.toBeInstanceOf(ModuleStoreConflictError);
      const stored = await store.getInstallation("inst" as InstallationId);
      expect(stored?.installation.leaseExpiresAt).toBe(5000);
      expect(stored?.installation.containerId).toBeNull();
    }
  );

  test.each([
    ["MemoryModuleStore", () => Promise.resolve(new MemoryModuleStore())],
    ["SqliteModuleStore without transactions", () => d1Store()],
  ])(
    "a container update does not overwrite a concurrent attach by another holder on %s",
    async (_, open) => {
      const store = await open();
      const owner = await seeded(withoutTransaction(store));
      await owner.settleInstallation({
        expectedGeneration: 1,
        holder: "a",
        installationId: "inst" as InstallationId,
        leaseExpiresAt: 1000,
        now: 2,
        runtimeInstanceId: "runtime" as RuntimeInstanceId,
        to: "active",
      });
      const read = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const updater = new Modules({
        store: withoutTransaction(store, async (id) => {
          const stored = await store.getInstallation(id);
          read.resolve();
          await gate.promise;
          return stored;
        }),
      });
      const update = updater.setInstallationContainerId({
        containerId: "container",
        expectedGeneration: 1,
        installationId: "inst" as InstallationId,
        now: 3,
      });
      await read.promise;
      await owner.attachInstallation({
        expectedGeneration: 1,
        expectedHolder: "a",
        expectedLeaseExpiresAt: 1000,
        holder: "b",
        installationId: "inst" as InstallationId,
        leaseExpiresAt: 1000,
        now: 4,
        runtimeInstanceId: "runtime" as RuntimeInstanceId,
      });
      gate.resolve();
      await expect(update).rejects.toBeInstanceOf(ModuleStoreConflictError);
      const stored = await store.getInstallation("inst" as InstallationId);
      expect(stored?.installation.holder).toBe("b");
      expect(stored?.installation.containerId).toBeNull();
    }
  );
});

describe("A user stop racing its holder's settlement", () => {
  test.each([
    ["MemoryModuleStore", () => Promise.resolve(new MemoryModuleStore())],
    ["SqliteModuleStore without transactions", () => d1Store()],
  ])(
    "keeps the user's stop when the holder settles from an earlier read on %s",
    async (_, open) => {
      const store = await open();
      const owner = await seeded(withoutTransaction(store));
      await owner.settleInstallation({
        expectedGeneration: 1,
        holder: "a",
        installationId: "inst" as InstallationId,
        leaseExpiresAt: 1000,
        now: 2,
        runtimeInstanceId: "runtime" as RuntimeInstanceId,
        to: "active",
      });
      const stopping = await owner.stopInstallation({
        by: "release",
        expectedGeneration: 1,
        holder: "a",
        installationId: "inst" as InstallationId,
        leaseExpiresAt: 1000,
        now: 3,
      });
      const read = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const settler = new Modules({
        store: withoutTransaction(store, async (id) => {
          const stored = await store.getInstallation(id);
          read.resolve();
          await gate.promise;
          return stored;
        }),
      });
      const settle = settler.settleInstallation({
        expectedGeneration: stopping.generation,
        holder: "a",
        installationId: "inst" as InstallationId,
        now: 5,
        to: "stopped",
      });
      await read.promise;
      await owner.stopInstallation({
        by: "user",
        expectedGeneration: stopping.generation,
        holder: "b",
        installationId: "inst" as InstallationId,
        leaseExpiresAt: null,
        now: 4,
      });
      gate.resolve();
      await expect(settle).rejects.toBeInstanceOf(ModuleStoreConflictError);
      expect(
        (await store.getInstallation("inst" as InstallationId))?.installation
      ).toMatchObject({ enabled: false, holder: "a", status: "stopping" });
    }
  );
});

describe("MemoryModuleStore preconditions keyed by __proto__", () => {
  test("an installation generation precondition conflicts with an existing row", async () => {
    const store = new MemoryModuleStore();
    const owner = module("owner");
    await store.commit({
      putInstallations: [installation(PROTO, owner)],
      putModules: [owner],
    });
    await expect(
      store.commit({
        preconditions: { installationGenerations: keyed(PROTO, null) },
        putModules: [module("other")],
      })
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
  });

  test("an installation lease precondition conflicts with a missing row", async () => {
    const store = new MemoryModuleStore();
    await expect(
      store.commit({
        preconditions: { installationLeases: keyed(PROTO, { generation: 0 }) },
        putModules: [module("other")],
      })
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
  });

  test("a module artifact precondition conflicts with an existing row", async () => {
    const store = new MemoryModuleStore();
    await store.commit({ putModules: [module(PROTO)] });
    await expect(
      store.commit({
        preconditions: { moduleArtifactIds: keyed(PROTO, null) },
        putModules: [module("other")],
      })
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
  });
});
