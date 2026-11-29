import type { ArtifactId, ContentId } from "@foundry/artifacts";
import { SQLITE_D1_MAX_PARAMETERS } from "@foundry/lib/sqlite";
import {
  type Installation,
  type InstallationId,
  installationIdSchema,
  type Module,
  type ModuleId,
  type ModuleManifest,
  ModuleStoreConflictError,
  Modules,
  moduleIdSchema,
  parseModuleManifest,
} from "@foundry/modules";
import type {
  ModuleStoreWrite,
  StoredInstallation,
  StoredManifest,
} from "@foundry/modules/store";
import {
  type ModuleDatabase,
  SqliteModuleStore,
} from "@foundry/modules/store/sqlite";
import { modulePositions, modules } from "@foundry/modules/store/tables";
import { eq, sql } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { describe, expect, it, test } from "vitest";
import { VALID_MANIFEST } from "./helpers/module-fixture";
import { libsqlDatabases } from "./helpers/sqlite";

const memory = libsqlDatabases("memory");
const files = libsqlDatabases("file");

const LOCKED = /locked|busy/i;

const UNSTORABLE: [string, (plain: string) => string][] = [
  ["U+0000", (plain) => `${plain}\u0000tail`],
  ["a lone high surrogate", (plain) => `${plain}\uD800`],
  ["a lone low surrogate", (plain) => `\uDC00${plain}`],
];

const EMPTY = { installations: [], manifests: [], modules: [] };

const at = (iso: string) => Date.parse(iso);

const changes = sqliteTable("changes", {
  write: text("write", { mode: "json" }).notNull(),
});

function module(id: string, artifact = `artifact-${id}`): Module {
  return { artifactId: artifact as ArtifactId, id: id as ModuleId };
}

function manifest(
  content: string,
  owner: Module,
  value: Readonly<Record<string, unknown>> = { format: "test" }
): StoredManifest {
  return {
    contentId: content as ContentId,
    manifest: value as unknown as ModuleManifest,
    moduleId: owner.id,
  };
}

function installation(
  id: string,
  owner: Module,
  overrides: Partial<Record<keyof Installation, unknown>> = {}
): StoredInstallation {
  return {
    installation: {
      containerId: null,
      contentId: `content-${id}` as ContentId,
      createdAt: at("2026-11-01T00:00:00.000Z"),
      enabled: false,
      generation: 0,
      holder: null,
      id: id as InstallationId,
      leaseExpiresAt: null,
      moduleId: owner.id,
      runtimeInstanceId: null,
      startAttempts: 0,
      status: "idle",
      updatedAt: at("2026-11-01T00:00:00.000Z"),
      ...overrides,
    } as Installation,
  };
}

function counted() {
  const commits = { count: 0 };
  return {
    commits,
    onCommit: () => {
      commits.count += 1;
      return Promise.resolve();
    },
  };
}

async function held(store: SqliteModuleStore) {
  return {
    installations: (await store.listInstallations({ limit: 10_000 })).items,
    manifests: await store.listManifests(),
    modules: (await store.listModules({ limit: 10_000 })).items,
  };
}

async function withChanges() {
  const database = await memory.open();
  await database.run(sql`CREATE TABLE "changes" ("write" text NOT NULL)`);
  return database;
}

describe("SqliteModuleStore", () => {
  test("refuses a scope it cannot store", async () => {
    const database = await memory.open();
    for (const scope of ["", ...UNSTORABLE.map(([, bad]) => bad("scope"))]) {
      expect(
        () => new SqliteModuleStore({ database, scope }),
        JSON.stringify(scope)
      ).toThrow(RangeError);
    }
  });

  test.each(UNSTORABLE)(
    "refuses, before writing anything, %s in a text field, naming it",
    async (_kind, bad) => {
      const { commits, onCommit } = counted();
      const store = new SqliteModuleStore({
        database: await memory.open(),
        onCommit,
        scope: "s",
      });
      const registry = new Modules({ store });
      const kept = await registry.registerModule({ module: module("kept") });
      const before = await held(store);
      const refusals: [ModuleStoreWrite, string][] = [
        [{ putModules: [module(bad("id"), "artifact")] }, "putModules[0].id"],
        [
          { putModules: [kept, module("b", bad("artifact"))] },
          "putModules[1].artifactId",
        ],
        [
          { putManifests: [manifest(bad("content"), kept)] },
          "putManifests[0].contentId",
        ],
        [
          { putManifests: [manifest("c", module(bad("owner")))] },
          "putManifests[0].moduleId",
        ],
        ...(
          [
            "id",
            "moduleId",
            "contentId",
            "containerId",
            "holder",
            "runtimeInstanceId",
            "status",
          ] as const
        ).map((field): [ModuleStoreWrite, string] => [
          {
            deleteModules: [kept.id],
            putInstallations: [
              installation("i", kept, { [field]: bad(field) }),
            ],
          },
          `putInstallations[0].installation.${field}`,
        ]),
      ];
      for (const [write, field] of refusals) {
        await expect(store.commit(write), field).rejects.toThrow(
          `cannot store ${field}: text holding U+0000 or a lone surrogate`
        );
        await expect(
          store.transaction?.((view) => view.commit(write)),
          `${field} in a transaction`
        ).rejects.toThrow(`cannot store ${field}`);
      }
      await expect(
        registry.registerModule({ module: module(bad("via registry")) }),
        "through the registry"
      ).rejects.toThrow(RangeError);

      expect(commits.count, "commits after refusals").toBe(1);
      expect(await held(store), "after refusals").toEqual(before);
      const retained = manifest("json", kept, { [bad("key")]: bad("value") });
      await store.commit({ putManifests: [retained] });
      expect(
        await store.getManifest(retained.contentId),
        "inside manifest JSON"
      ).toEqual(retained);
    }
  );

  test("refuses, before writing anything, a value SQLite or JSON would give back changed, naming it", async () => {
    const { commits, onCommit } = counted();
    const store = new SqliteModuleStore({
      database: await memory.open(),
      onCommit,
      scope: "s",
    });
    const owner = module("owner");
    const shaped = (overrides: Partial<Installation>) => ({
      putInstallations: [installation("i", owner, overrides)],
    });
    const refusals: [ModuleStoreWrite, string][] = [
      [
        shaped({ createdAt: Number.NaN }),
        "putInstallations[0].installation.createdAt: NaN does not read back intact",
      ],
      ...[-0, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53].map(
        (value): [ModuleStoreWrite, string] => [
          shaped({ generation: value }),
          "putInstallations[0].installation.generation",
        ]
      ),
      [
        shaped({ startAttempts: -0 }),
        "putInstallations[0].installation.startAttempts: -0 does not read back intact",
      ],
      [
        {
          putManifests: [
            manifest("m", owner, { nested: { list: [1, Number.NaN] } }),
          ],
        },
        "putManifests[0].manifest.nested.list[1]: NaN",
      ],
      [
        { putManifests: [manifest("m", owner, { "odd key": -0 })] },
        'putManifests[0].manifest["odd key"]: -0',
      ],
    ];
    for (const [write, message] of refusals) {
      await expect(store.commit(write), message).rejects.toThrow(
        `SqliteModuleStore cannot store ${message}`
      );
      await expect(
        store.transaction?.((view) => view.commit(write)),
        `${message} in a transaction`
      ).rejects.toThrow(RangeError);
    }

    expect(commits.count, "commits after refusals").toBe(0);
    expect(await held(store), "after refusals").toEqual(EMPTY);
  });

  test.each([
    ["memory", memory],
    ["file", files],
  ] as const)(
    "gives every record back exactly as it was put (%s)",
    async (_location, databases) => {
      const database = await databases.open();
      const store = new SqliteModuleStore({ database, scope: "s" });
      const owner = module("owner");
      const records = [
        installation("earliest", owner, {
          createdAt: -8.64e15,
          generation: Number.MAX_SAFE_INTEGER,
          startAttempts: 0,
          updatedAt: 8.64e15,
        }),
        installation("fractional", owner, {
          containerId: "",
          createdAt: at("1969-12-31T23:59:59.999Z"),
          generation: 1.5,
          startAttempts: -2,
          status: "failed",
          updatedAt: at("2026-11-01T12:34:56.789Z"),
        }),
        installation("running", owner, {
          containerId: "container-ü-🧪",
          status: "active",
        }),
      ];
      const retained = manifest("m", owner, {
        ["__proto__"]: { own: true },
        empty: { array: [], object: {} },
        nested: { list: [0, -2.5, 1e300, "", "ü🧪", null, true, false] },
      });
      await store.commit({
        putInstallations: records,
        putManifests: [retained],
        putModules: [owner],
      });

      const reread = new SqliteModuleStore({
        database: databases === files ? await files.reopen(database) : database,
        scope: "s",
      });
      for (const record of records) {
        const read = await reread.getInstallation(record.installation.id);
        expect(read, record.installation.id).toEqual(record);
        expect(read?.installation.createdAt, record.installation.id).toBe(
          record.installation.createdAt
        );
      }
      expect(
        (await reread.getInstallation("earliest" as InstallationId))
          ?.installation.containerId,
        "null container"
      ).toBeNull();
      const readManifest = await reread.getManifest(retained.contentId);
      expect(readManifest, "manifest").toEqual(retained);
      expect(
        Object.hasOwn(readManifest?.manifest as object, "__proto__"),
        "own __proto__ key"
      ).toBe(true);
      expect(await reread.getModule(owner.id), "module").toEqual(owner);
    }
  );

  test.each(UNSTORABLE)(
    "a read, filter or delete by a key holding %s touches no other row",
    async (_kind, bad) => {
      const store = new SqliteModuleStore({
        database: await memory.open(),
        scope: "s",
      });
      const lookalikes = ["�", "", "x"].map((id) => module(id, id));
      await store.commit({
        putInstallations: lookalikes.map((owner) =>
          installation(owner.id, owner)
        ),
        putManifests: lookalikes.map((owner) => manifest(owner.id, owner)),
        putModules: lookalikes,
      });
      const before = await held(store);

      for (const candidate of [bad("x").slice(0, 2), bad("")]) {
        const label = JSON.stringify(candidate);
        expect(await store.getModule(candidate as ModuleId), label).toBeNull();
        expect(
          await store.getManifest(candidate as ContentId),
          label
        ).toBeNull();
        expect(
          await store.getInstallation(candidate as InstallationId),
          label
        ).toBeNull();
        expect(
          await store.listModules({
            artifactId: candidate as ArtifactId,
            limit: 10,
          }),
          label
        ).toEqual({ items: [] });
        expect(
          await store.listInstallations({
            limit: 10,
            moduleId: candidate as ModuleId,
          }),
          label
        ).toEqual({ items: [] });
        expect(
          await store.listManifests({ moduleId: candidate as ModuleId }),
          label
        ).toEqual([]);
        await store.commit({
          deleteInstallations: [candidate as InstallationId],
          deleteManifests: [candidate as ContentId],
          deleteModules: [candidate as ModuleId],
        });
      }
      expect(await held(store), "after the deletes").toEqual(before);
    }
  );

  test("onCommit runs inside the commit with the whole write, and its throw rolls back both its statements and the store's", async () => {
    const database = await withChanges();
    const seen: { readonly rows: number; readonly write: ModuleStoreWrite }[] =
      [];
    const store = new SqliteModuleStore({
      database,
      onCommit: async (transaction, write) => {
        const rows = await transaction
          .select()
          .from(modules)
          .where(eq(modules.scope, "host"));
        seen.push({ rows: rows.length, write });
        await transaction
          .insert(changes)
          .values({ write: { modules: write.putModules } });
        if (write.putModules?.some(({ id }) => id === "refused")) {
          throw new Error("host refused");
        }
      },
      scope: "host",
    });
    const registry = new Modules({ store });
    const registered = await registry.registerModule({ module: module("a") });

    expect(seen, "after register").toEqual([
      { rows: 1, write: { putModules: [registered] } },
    ]);
    expect(
      await database.select().from(changes),
      "host rows after register"
    ).toEqual([{ write: { modules: [registered] } }]);

    const refused = module("refused");
    await expect(
      store.commit({
        putInstallations: [installation("i", refused)],
        putManifests: [manifest("m", refused)],
        putModules: [refused],
      }),
      "refused commit"
    ).rejects.toThrow("host refused");
    expect(await held(store), "store after refusal").toEqual({
      installations: [],
      manifests: [],
      modules: [registered],
    });
    expect(
      await database.select().from(changes),
      "host rows after refusal"
    ).toEqual([{ write: { modules: [registered] } }]);
  });

  test.each([
    ["memory", memory],
    ["file", files],
  ] as const)(
    "onCommit receives the write as it stood when commit was called, not the caller's object (%s)",
    async (_location, databases) => {
      const received: ModuleStoreWrite[] = [];
      const store = new SqliteModuleStore({
        database: await databases.open(),
        onCommit: (_transaction, write) => {
          received.push(write);
          return Promise.resolve();
        },
        scope: "host",
      });
      const writeOf = (name: string) => {
        const owner = module(name);
        return {
          putInstallations: [installation(name, owner)],
          putManifests: [manifest(name, owner, { list: ["x"] })],
          putModules: [owner],
        };
      };
      const change = (write: ReturnType<typeof writeOf>) => {
        for (const put of write.putInstallations) {
          Object.assign(put.installation, { createdAt: 0, status: "failed" });
        }
        for (const put of write.putManifests) {
          (put.manifest as unknown as { list: string[] }).list.push("changed");
        }
        write.putModules.push(module("late"));
      };

      const release = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const running = store.transaction?.(async () => {
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
      const queued = writeOf("queued");
      const expected = [structuredClone(queued)];
      const landing = store.commit(queued);
      change(queued);
      release.resolve();
      await Promise.all([running, landing]);
      const viewed = writeOf("viewed");
      expected.push(structuredClone(viewed));
      await store.transaction?.(async (view) => {
        const committed = view.commit(viewed);
        change(viewed);
        await committed;
      });

      expect(received, "writes seen").toEqual(expected);
      expect(received[0], "queued write").not.toBe(queued);
      expect(received[1], "view write").not.toBe(viewed);
      expect(
        (await store.listModules({ limit: 10 })).items,
        "stored modules"
      ).toEqual(received.flatMap((write) => write.putModules ?? []));
    }
  );

  test("onCommit calling the store it belongs to is refused at once", async () => {
    const outcomes: [string, string][] = [];
    const holder: { store?: SqliteModuleStore } = {};
    const store = new SqliteModuleStore({
      database: await memory.open(),
      onCommit: async (transaction) => {
        const outer = holder.store as SqliteModuleStore;
        const calls: [string, () => Promise<unknown>][] = [
          ["getModule", () => outer.getModule("a" as ModuleId)],
          ["getManifest", () => outer.getManifest("a" as ContentId)],
          [
            "getInstallation",
            () => outer.getInstallation("a" as InstallationId),
          ],
          ["listModules", () => outer.listModules({ limit: 1 })],
          ["listInstallations", () => outer.listInstallations({ limit: 1 })],
          ["listManifests", () => outer.listManifests()],
          ["commit", () => outer.commit({})],
          [
            "transaction",
            () =>
              outer.transaction?.(() => Promise.resolve()) ?? Promise.resolve(),
          ],
        ];
        for (const [name, call] of calls) {
          outcomes.push([
            name,
            await call().then(
              () => "resolved",
              (error: unknown) => String(error)
            ),
          ]);
        }
        await transaction.select().from(modules);
      },
      scope: "s",
    });
    holder.store = store;

    const registered = await new Modules({ store }).registerModule({
      module: module("a"),
    });

    expect(outcomes, "calls made").toHaveLength(8);
    for (const [name, outcome] of outcomes) {
      expect(outcome, name).toContain("ReentrantCallError");
      expect(outcome, name).toContain("the transaction passed to onCommit");
    }
    expect(await store.getModule(registered.id), "registered").toEqual(
      registered
    );
  });

  test('a host transaction can be the database: a commit joins it, and the store states its durability as "host"', async () => {
    const database = await memory.open();
    const owner = module("a");
    expect(
      new SqliteModuleStore({ database, scope: "s" }).durability,
      "own database"
    ).toBe("commit");
    expect(
      new SqliteModuleStore({ database, durability: "host", scope: "s" })
        .durability,
      "declared host"
    ).toBe("host");

    await expect(
      database.transaction(async (transaction) => {
        const joined = new SqliteModuleStore({
          database: transaction,
          scope: "s",
        });
        expect(joined.durability, "over a transaction").toBe("host");
        expect(
          () =>
            new SqliteModuleStore({
              database: transaction,
              durability: "commit",
              scope: "s",
            }),
          "commit over a transaction"
        ).toThrow("durability cannot be");
        await new Modules({ store: joined }).registerModule({ module: owner });
        expect(await joined.getModule(owner.id), "inside the host").toEqual(
          owner
        );
        throw new Error("host rolled back");
      })
    ).rejects.toThrow("host rolled back");
    expect(
      await new SqliteModuleStore({ database, scope: "s" }).getModule(owner.id),
      "after host rollback"
    ).toBeNull();
  });

  test("one write can carry thousands of records of every kind", async () => {
    const store = new SqliteModuleStore({
      database: await memory.open(),
      scope: "s",
    });
    const owners = Array.from({ length: 4000 }, (_, index) =>
      module(`m${index}`)
    );
    const installations = owners.map((owner) => installation(owner.id, owner));
    const manifests = owners.map((owner) => manifest(owner.id, owner));
    await store.commit({
      putInstallations: installations,
      putManifests: manifests,
      putModules: owners,
    });
    const stored = await held(store);
    expect(
      stored.modules.map(({ id }) => id),
      "modules"
    ).toEqual(owners.map(({ id }) => id));
    expect(stored.installations, "installations").toEqual(installations);
    expect(stored.manifests, "manifests").toHaveLength(manifests.length);

    await store.commit({
      deleteInstallations: installations.map(
        (record) => record.installation.id
      ),
      deleteManifests: manifests.map((record) => record.contentId),
      deleteModules: owners.map(({ id }) => id),
    });
    expect(await held(store), "after deleting them all").toEqual(EMPTY);
  });

  test("never hands a position out twice across reopening the file", async () => {
    const first = await files.open();
    const registry = new Modules({
      store: new SqliteModuleStore({ database: first, scope: "s" }),
    });
    for (const id of ["a", "b", "c"]) {
      await registry.registerModule({ module: module(id) });
    }
    const store = new SqliteModuleStore({ database: first, scope: "s" });
    const page = await store.listModules({ limit: 2 });
    await store.commit({
      deleteModules: ["b", "c"].map((id) => id as ModuleId),
    });

    const reopened = new SqliteModuleStore({
      database: await files.reopen(first),
      scope: "s",
    });
    await new Modules({ store: reopened }).registerModule({
      module: module("d"),
    });
    expect(
      await reopened.listModules({ after: page.next as number, limit: 2 }),
      "after the old cursor"
    ).toEqual({ items: [module("d")] });
  });

  test("a transaction holds the write lock against another connection", async () => {
    const database = await files.open();
    const store = new SqliteModuleStore({ database, scope: "s" });
    const other = new SqliteModuleStore({
      database: files.connect(database, { busyTimeout: 50 }),
      scope: "s",
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const running = store.transaction?.(async (view) => {
      await view.commit({ putModules: [module("inside")] });
      entered.resolve();
      await release.promise;
    });
    await entered.promise;

    await expect(
      new Modules({ store: other }).registerModule({
        module: module("outside"),
      }),
      "other connection"
    ).rejects.toThrow(LOCKED);
    release.resolve();
    await running;

    expect(
      (await store.listModules({ limit: 10 })).items.map(({ id }) => id),
      "after release"
    ).toEqual(["inside"]);
  });

  test("two registries over one store cannot both create an Installation", async () => {
    const store = new SqliteModuleStore({
      database: await memory.open(),
      scope: "s",
    });
    const owner = await new Modules({ store }).registerModule({
      module: module("a"),
    });
    const input = {
      id: "shared" as InstallationId,
      now: at("2026-11-01T00:00:00.000Z"),
      version: {
        artifactId: owner.artifactId,
        contentId: "content" as ContentId,
        moduleId: owner.id,
      },
    };

    const results = await Promise.allSettled([
      new Modules({ store }).createInstallation(input),
      new Modules({ store }).createInstallation(input),
    ]);
    expect(
      results.map((result) => result.status),
      "outcomes"
    ).toEqual(["fulfilled", "rejected"]);
    expect(
      (await store.listInstallations({ limit: 10 })).items,
      "installations"
    ).toHaveLength(1);
  });

  test("a write that fails part-way through its transaction leaves nothing", async () => {
    const database = await memory.open();
    await database.run(sql`DROP TABLE "module_installations"`);
    const store = new SqliteModuleStore({ database, scope: "s" });
    const owner = module("a");

    await expect(
      store.commit({
        putInstallations: [installation("a", owner)],
        putManifests: [manifest("a", owner)],
        putModules: [owner],
      }),
      "failing write"
    ).rejects.toThrow();
    expect(await store.getModule(owner.id), "module").toBeNull();
    expect(await store.getManifest("a" as ContentId), "manifest").toBeNull();
    expect(await store.listModules({ limit: 10 }), "modules").toEqual({
      items: [],
    });
  });
});

describe("sqlite store", () => {
  const validManifest = parseModuleManifest(VALID_MANIFEST);
  const minute = (iso: string) => Date.parse(`2026-11-28T${iso}:00.000Z`);

  function padded(prefix: string, index: number) {
    return `${prefix}-${String(index).padStart(2, "0")}`;
  }

  function owners(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      artifactId: padded("art", index) as ArtifactId,
      id: moduleIdSchema.parse(padded("mod", index)),
    }));
  }

  function noInteractiveTransactions(database: ModuleDatabase) {
    return new Proxy(database, {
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
  }

  async function positionCounter(database: ModuleDatabase, scope: string) {
    const [row] = await database
      .select({ next: modulePositions.next })
      .from(modulePositions)
      .where(eq(modulePositions.scope, scope));
    return row?.next;
  }

  it("writes and pages many rows under D1's parameter cap, moving the position counter only for new rows", async () => {
    const database = await memory.open();
    const store = new SqliteModuleStore({
      database,
      maxParameters: SQLITE_D1_MAX_PARAMETERS - 1,
      scope: "d1",
    });
    const registry = new Modules({ store });
    const registered = owners(25);
    await store.commit({ putModules: registered });
    await store.commit({
      putManifests: registered.map((registeredOwner, index) => ({
        contentId: padded("c", index) as ContentId,
        manifest: validManifest,
        moduleId: registeredOwner.id,
      })),
    });

    const first = await registry.listRetainedManifestsPage({ limit: 10 });
    expect(
      { items: first.items.length, next: first.nextCursor, total: first.total },
      "first page"
    ).toEqual({ items: 10, next: "c-09", total: 25 });
    const second = await registry.listRetainedManifestsPage({
      cursor: first.nextCursor,
      limit: 20,
    });
    expect(
      { items: second.items.length, next: second.nextCursor },
      "last page"
    ).toEqual({ items: 15, next: undefined });

    const [owner] = registered;
    if (owner === undefined) {
      throw new Error("Expected an owner");
    }
    const before = (await positionCounter(database, "d1")) ?? 0;
    const created = await registry.createInstallation({
      id: installationIdSchema.parse("hot-inst"),
      now: minute("00:00"),
      version: {
        artifactId: owner.artifactId,
        contentId: "c-00" as ContentId,
        moduleId: owner.id,
      },
    });
    expect(
      await positionCounter(database, "d1"),
      "after creating an Installation"
    ).toBe(before + 1);
    await registry.startInstallation({
      by: "user",
      expectedGeneration: created.generation,
      holder: "replica-a",
      installationId: created.id,
      leaseExpiresAt: minute("01:00"),
      now: minute("00:01"),
    });
    expect(await positionCounter(database, "d1"), "after starting it").toBe(
      before + 1
    );
  });

  it("runs without interactive transactions in id order, keeping no positions, and refuses to keep them", async () => {
    const database = await memory.open();
    const d1 = noInteractiveTransactions(database);
    await expect(
      Promise.resolve().then(
        () =>
          new SqliteModuleStore({
            database: d1,
            maintainPositions: true,
            scope: "d1",
            transactions: false,
          })
      ),
      "asked to keep positions"
    ).rejects.toThrow(RangeError);
    const store = new SqliteModuleStore({
      database: d1,
      maxParameters: SQLITE_D1_MAX_PARAMETERS - 1,
      scope: "d1",
      transactions: false,
    });
    expect(store.transaction, "transaction").toBeUndefined();

    const reversed = owners(5).reverse();
    await store.commit({
      putManifests: reversed.map((listed) => ({
        contentId: listed.id.replace("mod", "c") as ContentId,
        manifest: validManifest,
        moduleId: listed.id,
      })),
      putModules: reversed,
    });
    expect(
      await database
        .select()
        .from(modulePositions)
        .where(eq(modulePositions.scope, "d1")),
      "position rows"
    ).toEqual([]);
    const first = await store.listModules({ limit: 3 });
    expect(
      first.items.map((item) => item.id),
      "first page of Modules"
    ).toEqual(["mod-00", "mod-01", "mod-02"]);
    const second = await store.listModules({
      after: first.next as number,
      limit: 3,
    });
    expect(
      { ids: second.items.map((item) => item.id), next: second.next },
      "last page of Modules"
    ).toEqual({ ids: ["mod-03", "mod-04"], next: undefined });
    expect(
      (await store.listManifests()).map((item) => item.contentId),
      "manifests"
    ).toEqual(["c-00", "c-01", "c-02", "c-03", "c-04"]);

    const [owner] = reversed.slice(-1);
    if (owner === undefined) {
      throw new Error("Expected an owner");
    }
    const registry = new Modules({ store });
    const created = await registry.createInstallation({
      id: installationIdSchema.parse("inst-d1"),
      now: minute("00:00"),
      version: {
        artifactId: owner.artifactId,
        contentId: "c-00" as ContentId,
        moduleId: owner.id,
      },
    });
    const started = await registry.startInstallation({
      by: "user",
      expectedGeneration: created.generation,
      holder: "replica-a",
      installationId: created.id,
      leaseExpiresAt: minute("01:00"),
      now: minute("00:01"),
    });
    await expect(
      new Modules({ store }).renewInstallationLease({
        expectedGeneration: started.generation,
        holder: "replica-b",
        installationId: created.id,
        leaseExpiresAt: minute("02:00"),
        now: minute("00:02"),
      }),
      "a renewal by another holder"
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    await registry.renewInstallationLease({
      expectedGeneration: started.generation,
      holder: "replica-a",
      installationId: created.id,
      leaseExpiresAt: minute("02:00"),
      now: minute("00:03"),
    });
    expect(
      (await registry.listInstallations({ limit: 10 })).items,
      "after the holder's renewal"
    ).toMatchObject([
      { holder: "replica-a", id: "inst-d1", leaseExpiresAt: minute("02:00") },
    ]);
  });
});
