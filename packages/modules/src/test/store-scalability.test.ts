import type { ArtifactId, ContentId } from "@foundry/artifacts";
import { SQLITE_D1_MAX_PARAMETERS } from "@foundry/lib/sqlite";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  installationIdSchema,
  moduleIdSchema,
  runtimeInstanceIdSchema,
} from "../domain";
import { ModuleStoreConflictError } from "../errors";
import { parseModuleManifest } from "../manifest";
import { Modules } from "../modules";
import type { ModuleStore } from "../store";
import { MemoryModuleStore } from "../store/memory";
import { type ModuleDatabase, SqliteModuleStore } from "../store/sqlite";
import { modulePositions } from "../store/tables";
import { VALID_MANIFEST } from "./helpers/module-fixture";
import { libsqlDatabases } from "./helpers/sqlite";

const memoryDb = libsqlDatabases("memory");

describe("Store scalability, atomic SQL CAS, D1 non-interactive mode, and maintainPositions hygiene", () => {
  it("batches multi-row commits within D1 <= 99 parameter cap, avoids module_positions hotspot on updates, and orders by ID when maintainPositions is false", async () => {
    const database = await memoryDb.open();
    const store = new SqliteModuleStore({
      database,
      maxParameters: SQLITE_D1_MAX_PARAMETERS - 1,
      scope: "d1",
    });
    const registry = new Modules({ store });
    const owners = Array.from({ length: 25 }, (_, index) => ({
      artifactId: `art-${String(index).padStart(2, "0")}` as ArtifactId,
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

    const [beforePos] = await database
      .select({ next: modulePositions.next })
      .from(modulePositions)
      .where(eq(modulePositions.scope, "d1"));
    const [firstOwner] = owners;
    if (firstOwner === undefined) {
      throw new Error("Expected owner");
    }
    const inst = await registry.createInstallation({
      id: installationIdSchema.parse("hot-inst"),
      now: new Date("2026-11-28T00:00:00.000Z"),
      version: {
        artifactId: firstOwner.artifactId,
        contentId: "c-00" as ContentId,
        moduleId: firstOwner.id,
      },
    });
    const [afterInsertPos] = await database
      .select({ next: modulePositions.next })
      .from(modulePositions)
      .where(eq(modulePositions.scope, "d1"));
    expect(afterInsertPos?.next).toBe((beforePos?.next ?? 0) + 1);

    await registry.setInstallationLease({
      expectedGeneration: inst.generation,
      expectedHolder: null,
      expectedLeaseExpiresAt: null,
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

    const noPosStore = new SqliteModuleStore({
      database,
      maintainPositions: false,
      maxParameters: 99,
      scope: "no-pos",
    });
    const reversed = [...owners.slice(0, 5)].reverse();
    await noPosStore.commit({
      putManifests: reversed.map((owner, index) => ({
        contentId: `c-${String(4 - index).padStart(2, "0")}` as ContentId,
        manifest,
        moduleId: owner.id,
      })),
      putModules: reversed,
    });
    const noPosRows = await database
      .select()
      .from(modulePositions)
      .where(eq(modulePositions.scope, "no-pos"));
    expect(noPosRows).toEqual([]);

    const modPage1 = await noPosStore.listModules({ limit: 3 });
    expect(modPage1.items.map((item) => item.id)).toEqual([
      "mod-00",
      "mod-01",
      "mod-02",
    ]);
    const modPage2 = await noPosStore.listModules({
      after: modPage1.next as number,
      limit: 3,
    });
    expect(modPage2.items.map((item) => item.id)).toEqual(["mod-03", "mod-04"]);
    expect(modPage2.next).toBeUndefined();
    expect(
      (await noPosStore.listManifests()).map((item) => item.contentId)
    ).toEqual(["c-00", "c-01", "c-02", "c-03", "c-04"]);
  });

  it("supports D1 non-interactive mode (transactions: false) with atomic conditional SQL CAS and keyset pagination", async () => {
    const database = await memoryDb.open();
    const d1Database = new Proxy(database, {
      get(target, property, receiver) {
        if (property === "transaction") {
          return () =>
            Promise.reject(
              new Error("D1 does not support interactive transactions")
            );
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ModuleDatabase;

    const store = new SqliteModuleStore({
      database: d1Database,
      maintainPositions: false,
      maxParameters: SQLITE_D1_MAX_PARAMETERS - 1,
      scope: "d1-no-tx",
      transactions: false,
    });
    expect(store.transaction).toBeUndefined();

    const regA = new Modules({ store });
    const regB = new Modules({ store });
    const mod = {
      artifactId: "art-d1" as ArtifactId,
      id: moduleIdSchema.parse("mod-d1"),
    };
    await regA.registerModule({ module: mod });
    const created = await regA.createInstallation({
      id: installationIdSchema.parse("inst-d1"),
      now: new Date("2026-11-28T00:00:00.000Z"),
      version: {
        artifactId: mod.artifactId,
        contentId: "c-d1" as ContentId,
        moduleId: mod.id,
      },
    });

    const t1 = new Date("2026-11-28T01:00:00.000Z");
    const t2 = new Date("2026-11-28T02:00:00.000Z");
    await regA.setInstallationLease({
      expectedGeneration: created.generation,
      expectedHolder: null,
      expectedLeaseExpiresAt: null,
      holder: "replica-a",
      installationId: created.id,
      leaseExpiresAt: t1,
      now: new Date("2026-11-28T00:01:00.000Z"),
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-d1"),
    });

    await expect(
      regB.setInstallationLease({
        expectedGeneration: created.generation,
        expectedHolder: null,
        expectedLeaseExpiresAt: null,
        holder: "replica-b",
        installationId: created.id,
        leaseExpiresAt: t2,
        now: new Date("2026-11-28T00:02:00.000Z"),
        runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-d1"),
      })
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);

    await regA.setInstallationLease({
      expectedGeneration: created.generation,
      expectedHolder: "replica-a",
      expectedLeaseExpiresAt: t1,
      holder: "replica-a",
      installationId: created.id,
      leaseExpiresAt: t2,
      now: new Date("2026-11-28T00:03:00.000Z"),
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-d1"),
    });

    const page = await regA.listInstallations({ limit: 10 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      holder: "replica-a",
      id: "inst-d1",
      leaseExpiresAt: t2,
    });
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
      artifactId: "art-cas" as ArtifactId,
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
