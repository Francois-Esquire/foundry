import type { ArtifactId, ContentId } from "@foundry/artifacts";
import { describe, expect, test } from "vitest";

import type { InstallationId, ModuleId, RuntimeInstanceId } from "../domain";
import { ModuleStoreConflictError } from "../errors";
import type { ModuleManifest } from "../manifest";
import type {
  Installation,
  Module,
  StoredInstallation,
  StoredManifest,
} from "../records";
import type {
  ModuleStore,
  ModuleStorePage,
  ModuleStoreWrite,
} from "../store/index";

export type ScopedModuleStores = (scope: string) => ModuleStore;

interface Held {
  readonly installations: readonly StoredInstallation[];
  readonly manifests: readonly StoredManifest[];
  readonly modules: readonly Module[];
}

export interface ModuleStoreCapabilities {
  readonly insertionOrder?: boolean;
  readonly preconditions?: boolean;
  readonly reentrancyGuard?: boolean;
  readonly transactions?: boolean;
}

export function describeModuleStore(
  name: string,
  open: () => ScopedModuleStores | Promise<ScopedModuleStores>,
  capabilities: ModuleStoreCapabilities = {}
): void {
  const insertionOrder = capabilities.insertionOrder ?? true;
  const transactions = capabilities.transactions ?? true;
  const reentrancyGuard = capabilities.reentrancyGuard ?? transactions;
  const preconditions = capabilities.preconditions ?? true;
  async function store(scope = "scope-a"): Promise<ModuleStore> {
    return (await open())(scope);
  }

  describe(`${name} module store conformance`, () => {
    test("a read by a key that is not text finds nothing", async () => {
      const target = await store();
      await target.commit({ putModules: [module("5")] });
      const numeric = 5 as unknown as string;
      expect(await target.getModule(numeric as ModuleId)).toBeNull();
      expect(await target.getManifest(numeric as ContentId)).toBeNull();
      expect(
        await target.getInstallation(numeric as InstallationId)
      ).toBeNull();
    });

    test("an empty store holds nothing", async () => {
      const empty = await store();
      expect(await empty.getModule(moduleId("missing"))).toBeNull();
      expect(await empty.getManifest(contentId("missing"))).toBeNull();
      expect(await empty.getInstallation(installationId("missing"))).toBeNull();
      expect(await held(empty)).toEqual({
        installations: [],
        manifests: [],
        modules: [],
      });
    });

    test("a commit puts every record kind, and reads return them whole", async () => {
      const target = await store();
      const tasks = module("tasks");
      const retained = manifest("content-1", tasks);
      const running = installation("running", tasks, {
        installation: {
          containerId: "container-1",
          createdAt: new Date("2026-11-01T00:00:00.001Z"),
          generation: 7,
          holder: "replica-a",
          leaseExpiresAt: new Date("2026-11-01T00:05:00.000Z"),
          runtimeInstanceId: "runtime-1" as RuntimeInstanceId,
          startAttempts: 2,
          status: "active",
          updatedAt: new Date("+275760-09-13T00:00:00.000Z"),
        },
      });
      const idle = installation("idle", tasks, {
        installation: {
          createdAt: new Date(-62_198_755_200_000),
          updatedAt: new Date(0),
        },
      });
      await target.commit({
        putInstallations: [running, idle],
        putManifests: [retained],
        putModules: [tasks],
      });

      expect(await target.getModule(tasks.id)).toEqual(tasks);
      expect(await target.getManifest(retained.contentId)).toEqual(retained);
      const read = await target.getInstallation(running.installation.id);
      expect(read).toEqual(running);
      expect(read?.installation.createdAt).toBeInstanceOf(Date);
      expect(read?.installation.updatedAt.getTime()).toBe(8.64e15);
      expect(await target.getInstallation(idle.installation.id)).toEqual(idle);
      const actualHeld = await held(target);
      const expectedHeld: Held = {
        installations: [running, idle],
        manifests: [retained],
        modules: [tasks],
      };
      if (insertionOrder) {
        expect(actualHeld).toEqual(expectedHeld);
      } else {
        expect(sortHeld(actualHeld)).toEqual(sortHeld(expectedHeld));
      }
    });

    test.runIf(insertionOrder)(
      "reads list records in the order first put; a put over one keeps its place",
      async () => {
        const target = await store();
        const [a, b, c] = [module("a"), module("b"), module("c")];
        await target.commit({
          putInstallations: [installation("b", b)],
          putManifests: [manifest("b", b)],
          putModules: [b],
        });
        await target.commit({
          putInstallations: [installation("a", a), installation("c", c)],
          putManifests: [manifest("a", a), manifest("c", c)],
          putModules: [a, c],
        });
        const moved = { ...b, artifactId: artifactId("moved") };
        const changed = installation("b", b, {
          installation: { generation: 9 },
        });
        const replaced = manifest("b", b, { replaced: true });
        await target.commit({
          putInstallations: [changed],
          putManifests: [replaced],
          putModules: [moved],
        });

        expect(await held(target)).toEqual({
          installations: [changed, installation("a", a), installation("c", c)],
          manifests: [replaced, manifest("a", a), manifest("c", c)],
          modules: [moved, a, c],
        });
      }
    );

    test.runIf(insertionOrder)(
      "deletes apply before puts, so a record deleted and put again moves last",
      async () => {
        const target = await store();
        const [a, b, c] = [module("a"), module("b"), module("c")];
        await target.commit({
          putInstallations: [a, b, c].map((owner) =>
            installation(owner.id, owner)
          ),
          putManifests: [a, b, c].map((owner) => manifest(owner.id, owner)),
          putModules: [a, b, c],
        });
        await target.commit({
          deleteInstallations: [installationId("a")],
          deleteManifests: [contentId("a")],
          deleteModules: [a.id],
          putInstallations: [installation("a", a)],
          putManifests: [manifest("a", a)],
          putModules: [a],
        });

        expect(await held(target)).toEqual({
          installations: [b, c, a].map((owner) =>
            installation(owner.id, owner)
          ),
          manifests: [b, c, a].map((owner) => manifest(owner.id, owner)),
          modules: [b, c, a],
        });
      }
    );

    test("deletes remove only what they name, and missing records are no-ops", async () => {
      const target = await store();
      const [a, b] = [module("a"), module("b")];
      await target.commit({
        putInstallations: [installation("a", a), installation("b", b)],
        putManifests: [manifest("a", a), manifest("b", b)],
        putModules: [a, b],
      });
      await target.commit({
        deleteInstallations: [installationId("a"), installationId("x")],
        deleteManifests: [contentId("b"), contentId("x")],
        deleteModules: [a.id, moduleId("x")],
      });

      expect(await held(target)).toEqual({
        installations: [installation("b", b)],
        manifests: [manifest("a", a)],
        modules: [b],
      });
    });

    test("an empty write changes nothing", async () => {
      const target = await store();
      const a = module("a");
      await target.commit({ putModules: [a] });
      await target.commit({});
      await target.commit({
        deleteInstallations: [],
        deleteManifests: [],
        deleteModules: [],
        putInstallations: [],
        putManifests: [],
        putModules: [],
      });

      expect(await held(target)).toEqual({
        installations: [],
        manifests: [],
        modules: [a],
      });
    });

    test("takes each property a write names by name, a getter on a prototype included", async () => {
      const target = await store();
      const a = module("a");
      const write = Object.create({
        putInstallations: [installation("a", a)],
        putModules: [a],
      }) as ModuleStoreWrite;
      await target.commit(write);
      if (transactions) {
        await transactionOf(target)((view) =>
          view.commit(Object.create({ putManifests: [manifest("a", a)] }))
        );
      } else {
        await target.commit(
          Object.create({ putManifests: [manifest("a", a)] })
        );
      }

      expect(await held(target)).toEqual({
        installations: [installation("a", a)],
        manifests: [manifest("a", a)],
        modules: [a],
      });
    });

    test("reads each value nested in a manifest once, and keeps what that read gave", async () => {
      const target = await store();
      const owner = module("a");
      let reads = 0;
      const document = {
        get field() {
          reads += 1;
          return reads === 1
            ? { kept: "checked" }
            : Object.create({ inherited: "lost" });
        },
        list: [1, "two"],
      };
      await target.commit({
        putManifests: [
          {
            ...manifest("a", owner),
            manifest: document as unknown as ModuleManifest,
          },
        ],
      });

      expect(reads).toBe(1);
      expect((await target.getManifest(contentId("a")))?.manifest).toEqual({
        field: { kept: "checked" },
        list: [1, "two"],
      });
    });

    test("refuses, naming the property, a write neither store could keep as it shows, and applies none of it", async () => {
      const target = await store();
      const kept = module("kept");
      await target.commit({ putModules: [kept] });
      const before = await held(target);
      const hidden = {} as unknown as StoredInstallation;
      Object.defineProperty(hidden, "installation", {
        enumerable: false,
        value: installation("hidden", kept).installation,
      });
      const refusals: [unknown, string][] = [
        [
          { putInstallations: [hidden], putModules: [module("partial")] },
          "putInstallations[0] must be a plain object",
        ],
        [
          {
            putModules: [
              module("first"),
              Object.create({ artifactId: "proto-artifact", id: "proto" }),
            ],
          },
          "putModules[1] must be a plain object",
        ],
        [{ putModules: { 0: module("x") } }, "putModules must be an array"],
        [
          { deleteModules: [kept.id, 5], putModules: [module("x")] },
          "deleteModules[1] must be text",
        ],
        [
          {
            putInstallations: [
              installation("i", kept, {
                installation: { id: 5 as unknown as InstallationId },
              }),
            ],
          },
          "putInstallations[0].installation.id must be text",
        ],
        [
          {
            putInstallations: [
              installation("i", kept, {
                installation: { updatedAt: "2026" as unknown as Date },
              }),
            ],
          },
          "putInstallations[0].installation.updatedAt must be a Date",
        ],
        [
          { putManifests: [manifest("m", kept, { when: new Date(0) })] },
          "putManifests[0].manifest.when must be a plain object",
        ],
        [
          { putManifests: [manifest("m", kept, { description: undefined })] },
          "putManifests[0].manifest.description must be JSON data",
        ],
      ];
      for (const [write, message] of refusals) {
        await expect(target.commit(write as ModuleStoreWrite)).rejects.toThrow(
          message
        );
        if (transactions) {
          await expect(
            transactionOf(target)((view) =>
              view.commit(write as ModuleStoreWrite)
            )
          ).rejects.toThrow(message);
        }
      }

      expect(await held(target)).toEqual(before);
    });

    test("a failing commit leaves nothing behind", async () => {
      const target = await store();
      const kept = module("kept");
      const keptInstallation = installation("kept", kept);
      await target.commit({
        putInstallations: [keptInstallation],
        putModules: [kept],
      });

      await expect(
        target.commit({
          deleteInstallations: [keptInstallation.installation.id],
          deleteModules: [kept.id],
          putInstallations: [installation("new", kept)],
          putManifests: [
            manifest("poisoned", kept),
            {
              ...manifest("unreadable", kept),
              manifest: unreadable(),
            },
          ],
          putModules: [module("new")],
        })
      ).rejects.toThrow("unreadable");

      expect(await held(target)).toEqual({
        installations: [keptInstallation],
        manifests: [],
        modules: [kept],
      });
    });

    test("reads are detached from the store", async () => {
      const target = await store();
      const a = module("a");
      const stored = installation("a", a);
      const retained = manifest("a", a, { nested: { list: ["x"] } });
      await target.commit({
        putInstallations: [stored],
        putManifests: [retained],
        putModules: [a],
      });

      const readModule = mutable(await target.getModule(a.id));
      readModule.artifactId = artifactId("changed");
      const readInstallation = mutable(
        await target.getInstallation(stored.installation.id)
      );
      mutable(readInstallation.installation).generation = 99;
      readInstallation.installation.createdAt.setTime(0);
      const readManifest = mutable(
        await target.getManifest(retained.contentId)
      );
      nestedList(readManifest.manifest).push("changed");
      const listed = await held(target);
      mutable(listed.modules[0]).id = moduleId("changed");
      listed.installations[0]?.installation.updatedAt.setTime(0);
      nestedList(listed.manifests[0]?.manifest).push("changed");

      expect(await held(target)).toEqual({
        installations: [stored],
        manifests: [retained],
        modules: [a],
      });
    });

    test("a committed write is detached from the caller's values", async () => {
      const target = await store();
      const a = module("a");
      const write = callerWrite(a);
      const expected = heldAfter(write);
      await target.commit(write);

      scramble(write);

      expect(await held(target)).toEqual(expected);
    });

    test("takes a write as it stands when commit is called, though the caller changes it at once", async () => {
      const target = await store();
      const write = callerWrite(module("a"));
      const expected = heldAfter(write);

      const landing = target.commit(write);
      scramble(write);
      await landing;

      expect(await held(target)).toEqual(expected);
    });

    test.runIf(transactions)(
      "takes a write as it stands when commit is called, though it waits behind a transaction",
      async () => {
        const target = await store();
        const write = callerWrite(module("a"));
        const expected = heldAfter(write);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const running = transactionOf(target)(async () => {
          entered.resolve();
          await release.promise;
        });
        await entered.promise;

        const landing = target.commit(write);
        scramble(write);
        release.resolve();
        await Promise.all([running, landing]);

        expect(await held(target)).toEqual(expected);
      }
    );

    test.runIf(transactions)(
      "takes a write through a transaction's view as it stands when commit is called",
      async () => {
        const target = await store();
        const write = callerWrite(module("a"));
        const expected = heldAfter(write);

        await transactionOf(target)(async (view) => {
          const committed = view.commit(write);
          scramble(write);
          await committed;
          expect(await held(view)).toEqual(expected);
        });

        expect(await held(target)).toEqual(expected);
      }
    );

    test("two scopes on one storage never see each other", async () => {
      const stores = await open();
      const [first, second] = [stores("scope-a"), stores("scope-b")];
      const inA = module("shared");
      const inB = { ...inA, artifactId: artifactId("in-b") };
      const contents = {
        installations: [installation("shared", inA)],
        manifests: [manifest("shared", inA)],
        modules: [inA],
      };
      await first.commit({
        putInstallations: contents.installations,
        putManifests: contents.manifests,
        putModules: contents.modules,
      });

      expect(await second.getModule(inA.id)).toBeNull();
      expect(await second.getManifest(contentId("shared"))).toBeNull();
      expect(await second.getInstallation(installationId("shared"))).toBeNull();
      expect(
        await second.listModules({ artifactId: inA.artifactId, limit: 10 })
      ).toEqual({ items: [] });
      expect(await held(second)).toEqual({
        installations: [],
        manifests: [],
        modules: [],
      });

      await second.commit({ putModules: [inB] });
      await second.commit({
        deleteInstallations: [installationId("shared")],
        deleteManifests: [contentId("shared")],
        deleteModules: [inB.id],
      });

      expect(await held(first)).toEqual(contents);
      expect(await held(stores("scope-a"))).toEqual(contents);
    });

    test.runIf(insertionOrder)(
      "never hands a position out twice, so a cursor stays valid across deletes",
      async () => {
        const target = await store();
        const [a, b, c, d] = ["a", "b", "c", "d"].map((id) => module(id));
        await target.commit({ putModules: [a, b, c] as Module[] });
        const first = await target.listModules({ limit: 2 });
        expect(first.items).toEqual([a, b]);

        await target.commit({ deleteModules: [b?.id, c?.id] as ModuleId[] });
        await target.commit({ putModules: [d] as Module[] });
        expect(
          await target.listModules({ after: first.next as number, limit: 2 })
        ).toEqual({ items: [d] });

        await target.commit({ deleteModules: [a?.id] as ModuleId[] });
        await target.commit({ putModules: [a] as Module[] });
        expect(
          await target.listModules({ after: first.next as number, limit: 5 })
        ).toEqual({ items: [d, a] });

        await target.commit({
          putInstallations: [installation("i", d as Module)],
          putManifests: [manifest("m", d as Module)],
        });
        const installations = await target.listInstallations({
          after: first.next as number,
          limit: 5,
        });
        expect(installations.items).toHaveLength(1);
      }
    );

    test("list reads page consistently, and filter by exact values", async () => {
      const target = await store();
      const owners = ["a", "b", "c", "d", "e"].map((id) =>
        module(id, id < "c" ? "shared" : `artifact-${id}`)
      );
      await target.commit({
        putInstallations: owners.flatMap((owner) => [
          installation(`${owner.id}-1`, owner),
          installation(`${owner.id}-2`, owner),
        ]),
        putManifests: owners.map((owner) => manifest(owner.id, owner)),
        putModules: owners,
      });

      const first = await target.listModules({ limit: 2 });
      expect(first.next).toBeDefined();
      const second = await target.listModules({
        after: first.next as number,
        limit: 2,
      });
      expect(second.next).toBeDefined();
      const third = await target.listModules({
        after: second.next as number,
        limit: 2,
      });
      const allFive = await target.listModules({ limit: 5 });
      const shared = await target.listModules({
        artifactId: artifactId("shared"),
        limit: 5,
      });

      if (insertionOrder) {
        expect(first.items).toEqual(owners.slice(0, 2));
        expect(second.items).toEqual(owners.slice(2, 4));
        expect(third).toEqual({ items: owners.slice(4) });
        expect(allFive).toEqual({ items: owners });
        expect(shared).toEqual({ items: owners.slice(0, 2) });
      } else {
        expect(first.items).toHaveLength(2);
        expect(second.items).toHaveLength(2);
        expect(third.items).toHaveLength(1);
        expect(third.next).toBeUndefined();
        expect(
          sortByKey(
            [...first.items, ...second.items, ...third.items],
            (item) => item.id
          )
        ).toEqual(sortByKey(owners, (item) => item.id));
        expect(allFive.next).toBeUndefined();
        expect(sortByKey(allFive.items, (item) => item.id)).toEqual(
          sortByKey(owners, (item) => item.id)
        );
        expect(shared.next).toBeUndefined();
        expect(sortByKey(shared.items, (item) => item.id)).toEqual(
          sortByKey(owners.slice(0, 2), (item) => item.id)
        );
      }

      expect(
        await target.listModules({ artifactId: artifactId("none"), limit: 5 })
      ).toEqual({ items: [] });

      const ofC = await target.listInstallations({
        limit: 1,
        moduleId: moduleId("c"),
      });
      expect(ofC.next).toBeDefined();
      const ofCNext = await target.listInstallations({
        after: ofC.next as number,
        limit: 1,
        moduleId: moduleId("c"),
      });
      const allInstallationIds = (
        await all((page) => target.listInstallations(page))
      ).map((stored) => stored.installation.id);
      const expectedInstallationIds = owners.flatMap((owner) => [
        `${owner.id}-1`,
        `${owner.id}-2`,
      ]);

      if (insertionOrder) {
        expect(ofC.items).toEqual([installation("c-1", module("c"))]);
        expect(ofCNext).toEqual({
          items: [installation("c-2", module("c"))],
        });
        expect(allInstallationIds).toEqual(expectedInstallationIds);
      } else {
        expect(ofC.items).toHaveLength(1);
        expect(ofCNext.items).toHaveLength(1);
        expect(ofCNext.next).toBeUndefined();
        expect(
          sortByKey(
            [...ofC.items, ...ofCNext.items],
            (item) => item.installation.id
          )
        ).toEqual([
          installation("c-1", module("c")),
          installation("c-2", module("c")),
        ]);
        expect([...allInstallationIds].sort()).toEqual(
          [...expectedInstallationIds].sort()
        );
      }

      expect(await target.listManifests({ moduleId: moduleId("d") })).toEqual([
        manifest("d", owners[3] as Module),
      ]);
      expect(await target.listManifests({ moduleId: moduleId("x") })).toEqual(
        []
      );
    });

    test("paginates modules and installations by id when listModulesPage and listInstallationsPage are implemented", async () => {
      const target = await store();
      const [alpha, beta, gamma] = [
        module("beta", "shared"),
        module("alpha", "shared"),
        module("gamma", "other"),
      ];
      await target.commit({
        putInstallations: [
          installation("i-3", alpha),
          installation("i-1", beta),
          installation("i-2", alpha),
        ],
        putModules: [alpha, beta, gamma],
      });

      const expectOptionalTotal = (
        actual: number | undefined,
        expected: number
      ) => {
        if (actual !== undefined) {
          expect(actual).toBe(expected);
        }
      };

      if (target.listModulesPage !== undefined) {
        const page1 = await target.listModulesPage({ limit: 2 });
        expect(page1.items).toEqual([beta, alpha]);
        expect(page1.nextCursor).toBe(alpha.id);
        expectOptionalTotal(page1.total, 3);
        const page2 = await target.listModulesPage({
          cursor: page1.nextCursor,
          limit: 2,
        });
        expect(page2.items).toEqual([gamma]);
        expect(page2.nextCursor).toBeUndefined();
        expectOptionalTotal(page2.total, 3);
        const shared = await target.listModulesPage({
          artifactId: artifactId("shared"),
        });
        expect(shared.items).toEqual([beta, alpha]);
        expect(shared.nextCursor).toBeUndefined();
        expectOptionalTotal(shared.total, 2);
        await expect(
          target.listModulesPage({ cursor: "missing" })
        ).rejects.toThrow(RangeError);
        await expect(target.listModulesPage({ limit: 0 })).rejects.toThrow(
          RangeError
        );
      }

      if (target.listInstallationsPage !== undefined) {
        const page1 = await target.listInstallationsPage({ limit: 2 });
        expect(page1.items.map((item) => item.installation.id)).toEqual([
          "i-1",
          "i-2",
        ]);
        expect(page1.nextCursor).toBe("i-2");
        expectOptionalTotal(page1.total, 3);
        const page2 = await target.listInstallationsPage({
          cursor: page1.nextCursor,
          limit: 2,
        });
        expect(page2.items.map((item) => item.installation.id)).toEqual([
          "i-3",
        ]);
        expect(page2.nextCursor).toBeUndefined();
        expectOptionalTotal(page2.total, 3);
        const byModule = await target.listInstallationsPage({
          limit: 1,
          moduleId: alpha.id,
        });
        expect(byModule.items.map((item) => item.installation.id)).toEqual([
          "i-2",
        ]);
        expect(byModule.nextCursor).toBe("i-2");
        expectOptionalTotal(byModule.total, 2);
        await expect(
          target.listInstallationsPage({ cursor: "i-1", moduleId: alpha.id })
        ).rejects.toThrow(RangeError);
        await expect(
          target.listInstallationsPage({ limit: 0 })
        ).rejects.toThrow(RangeError);
      }

      if (target.listManifestsPage !== undefined) {
        await target.commit({
          putManifests: [
            manifest("c-3", alpha),
            manifest("c-1", beta),
            manifest("c-2", alpha),
          ],
        });
        const page1 = await target.listManifestsPage({ limit: 2 });
        expect(page1.items.map((item) => item.contentId)).toEqual([
          "c-1",
          "c-2",
        ]);
        expect(page1.nextCursor).toBe("c-2");
        expectOptionalTotal(page1.total, 3);
        const page2 = await target.listManifestsPage({
          cursor: page1.nextCursor,
          limit: 2,
        });
        expect(page2.items.map((item) => item.contentId)).toEqual(["c-3"]);
        expect(page2.nextCursor).toBeUndefined();
        expectOptionalTotal(page2.total, 3);
        const byModule = await target.listManifestsPage({
          limit: 1,
          moduleId: alpha.id,
        });
        expect(byModule.items.map((item) => item.contentId)).toEqual(["c-2"]);
        expect(byModule.nextCursor).toBe("c-2");
        expectOptionalTotal(byModule.total, 2);
        await expect(
          target.listManifestsPage({ cursor: "c-1", moduleId: alpha.id })
        ).rejects.toThrow(RangeError);
        await expect(target.listManifestsPage({ limit: 0 })).rejects.toThrow(
          RangeError
        );
      }
    });

    test.runIf(preconditions)(
      "enforces commit preconditions atomically without partial writes",
      async () => {
        const target = await store();
        const owner = module("cas");
        const initial = installation("inst", owner, {
          installation: { generation: 1 },
        });
        await target.commit({
          preconditions: {
            installationGenerations: { [initial.installation.id]: null },
            moduleArtifactIds: { [owner.id]: null },
          },
          putInstallations: [initial],
          putModules: [owner],
        });
        const updated = installation("inst", owner, {
          installation: { generation: 2, holder: "replica-b" },
        });
        await expect(
          target.commit({
            preconditions: {
              installationGenerations: { [initial.installation.id]: 0 },
            },
            putInstallations: [updated],
          })
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
        expect(
          (await target.getInstallation(initial.installation.id))?.installation
            .generation
        ).toBe(1);
        await target.commit({
          preconditions: {
            installationGenerations: { [initial.installation.id]: 1 },
            moduleArtifactIds: { [owner.id]: owner.artifactId },
          },
          putInstallations: [updated],
        });
        expect(
          (await target.getInstallation(initial.installation.id))?.installation
        ).toMatchObject({ generation: 2, holder: "replica-b" });
      }
    );

    test("a list read refuses a limit or a cursor it could not honour alike", async () => {
      const target = await store();
      for (const limit of [0, -1, 1.5, Number.NaN, 2 ** 53]) {
        await expect(target.listModules({ limit })).rejects.toThrow(RangeError);
        await expect(target.listInstallations({ limit })).rejects.toThrow(
          RangeError
        );
      }
      for (const after of [0.5, Number.POSITIVE_INFINITY]) {
        await expect(target.listModules({ after, limit: 1 })).rejects.toThrow(
          RangeError
        );
      }
    });

    test.runIf(transactions)(
      "a transaction reads its own commits and returns what its work returns",
      async () => {
        const target = await store();
        const a = module("a");
        const result = await transactionOf(target)(async (view) => {
          await view.commit({
            putInstallations: [installation("a", a)],
            putManifests: [manifest("a", a)],
            putModules: [a],
          });
          expect(await view.getModule(a.id)).toEqual(a);
          expect(await held(view)).toEqual({
            installations: [installation("a", a)],
            manifests: [manifest("a", a)],
            modules: [a],
          });
          return "done";
        });

        expect(result).toBe("done");
        expect(await target.getModule(a.id)).toEqual(a);
      }
    );

    test.runIf(transactions)(
      "a transaction whose work throws leaves nothing, and the next one runs",
      async () => {
        const target = await store();
        const [kept, lost] = [module("kept"), module("lost")];
        await target.commit({ putModules: [kept] });

        await expect(
          transactionOf(target)(async (view) => {
            await view.commit({
              deleteModules: [kept.id],
              putInstallations: [installation("lost", lost)],
              putManifests: [manifest("lost", lost)],
              putModules: [lost],
            });
            throw new Error("work failed");
          })
        ).rejects.toThrow("work failed");
        expect(await held(target)).toEqual({
          installations: [],
          manifests: [],
          modules: [kept],
        });

        await transactionOf(target)((view) =>
          view.commit({ putModules: [lost] })
        );
        expect(await target.getModule(lost.id)).toEqual(lost);
      }
    );

    test.runIf(transactions)(
      "a write from outside cannot land between a transaction's read and its commit",
      async () => {
        const target = await store();
        const a = module("a");
        await target.commit({ putModules: [a] });
        const outside = { ...a, artifactId: artifactId("outside") };
        const inside = { ...a, artifactId: artifactId("inside") };
        const read = Promise.withResolvers<void>();
        const proceed = Promise.withResolvers<void>();

        const running = transactionOf(target)(async (view) => {
          const before = await view.getModule(a.id);
          read.resolve();
          await proceed.promise;
          const after = await view.getModule(a.id);
          await view.commit({ putModules: [inside] });
          return { after, before };
        });
        await read.promise;
        const landed = target.commit({ putModules: [outside] });
        await pause(20);
        proceed.resolve();

        expect(await running).toEqual({ after: a, before: a });
        await landed;
        expect(await target.getModule(a.id)).toEqual(outside);
      }
    );

    test.runIf(transactions && reentrancyGuard)(
      "a call to the store from inside its own transaction is refused at once",
      async () => {
        const target = await store();
        const a = module("a");
        const calls: Record<string, () => Promise<unknown>> = {
          commit: () => target.commit({ putModules: [a] }),
          getInstallation: () => target.getInstallation(installationId("a")),
          getManifest: () => target.getManifest(contentId("a")),
          getModule: () => target.getModule(a.id),
          listInstallations: () => target.listInstallations({ limit: 1 }),
          ...(target.listInstallationsPage === undefined
            ? {}
            : {
                listInstallationsPage: () =>
                  target.listInstallationsPage?.({ limit: 1 }) ??
                  Promise.resolve({ items: [] }),
              }),
          listManifests: () => target.listManifests(),
          ...(target.listManifestsPage === undefined
            ? {}
            : {
                listManifestsPage: () =>
                  target.listManifestsPage?.({ limit: 1 }) ??
                  Promise.resolve({ items: [] }),
              }),
          listModules: () => target.listModules({ limit: 1 }),
          ...(target.listModulesPage === undefined
            ? {}
            : {
                listModulesPage: () =>
                  target.listModulesPage?.({ limit: 1 }) ??
                  Promise.resolve({ items: [] }),
              }),
          transaction: () => transactionOf(target)(() => Promise.resolve()),
        };
        const { promise: ended, resolve: end } = Promise.withResolvers<void>();
        let later: Promise<unknown> = Promise.resolve();

        const refusals = await transactionOf(target)(async (view) => {
          const outcomes: Record<string, string> = {};
          for (const [method, call] of Object.entries(calls)) {
            outcomes[method] = await settlesWithin(call(), 1000);
          }
          later = ended.then(() => target.commit({ putModules: [a] }));
          await view.commit({ putModules: [module("b")] });
          return outcomes;
        });
        end();

        expect(Object.keys(refusals)).toEqual(Object.keys(calls));
        for (const outcome of Object.values(refusals)) {
          expect(outcome).toMatch(REFUSAL);
        }
        await later;
        const listedIds = (await target.listModules({ limit: 10 })).items.map(
          ({ id }) => id
        );
        if (insertionOrder) {
          expect(listedIds).toEqual(["b", "a"]);
        } else {
          expect([...listedIds].sort()).toEqual(["a", "b"]);
        }
      }
    );
  });
}

const REFUSAL = /refused: .*use the view/;

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function settlesWithin(
  promise: Promise<unknown>,
  ms: number
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve("still pending"), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        () => "resolved",
        (error: unknown) =>
          `refused: ${error instanceof Error ? error.message : String(error)}`
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function transactionOf(
  store: ModuleStore
): NonNullable<ModuleStore["transaction"]> {
  const { transaction } = store;
  if (transaction === undefined) {
    throw new Error("the store has no transaction(work)");
  }
  return transaction.bind(store);
}

async function all<T>(
  list: (page: {
    readonly after?: number;
    readonly limit: number;
  }) => Promise<ModuleStorePage<T>>
): Promise<T[]> {
  const items: T[] = [];
  let after: number | undefined;
  do {
    const page = await list(
      after === undefined ? { limit: 2 } : { after, limit: 2 }
    );
    items.push(...page.items);
    after = page.next;
  } while (after !== undefined);
  return items;
}

async function held(store: ModuleStore): Promise<Held> {
  return {
    installations: await all((page) => store.listInstallations(page)),
    manifests: await store.listManifests(),
    modules: await all((page) => store.listModules(page)),
  };
}

function sortByKey<T>(items: readonly T[], key: (item: T) => string): T[] {
  return [...items].sort((a, b) => key(a).localeCompare(key(b)));
}

function sortHeld(value: Held): Held {
  return {
    installations: sortByKey(
      value.installations,
      (item) => item.installation.id
    ),
    manifests: sortByKey(value.manifests, (item) => item.contentId),
    modules: sortByKey(value.modules, (item) => item.id),
  };
}

function moduleId(value: string): ModuleId {
  return value as ModuleId;
}

function artifactId(value: string): ArtifactId {
  return value as ArtifactId;
}

function contentId(value: string): ContentId {
  return value as ContentId;
}

function installationId(value: string): InstallationId {
  return value as InstallationId;
}

function module(id: string, artifact = `artifact-${id}`): Module {
  return { artifactId: artifactId(artifact), id: moduleId(id) };
}

function manifest(
  content: string,
  owner: Module,
  extra: Readonly<Record<string, unknown>> = {}
): StoredManifest {
  return {
    contentId: contentId(content),
    manifest: {
      compatibility: { foundry: "^1.0.0" },
      description: null,
      nested: { flag: true, list: [1, -2.5, "three", null], text: "a\u0000b" },
      program: { entry: "outputs/packages/app/dist/index.js" },
      ...extra,
    } as unknown as ModuleManifest,
    moduleId: owner.id,
  };
}

function installation(
  id: string,
  owner: Module,
  overrides: {
    readonly installation?: Partial<Installation>;
  } = {}
): StoredInstallation {
  return {
    installation: {
      containerId: null,
      contentId: contentId(`content-${id}`),
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
      generation: 0,
      holder: null,
      id: installationId(id),
      leaseExpiresAt: null,
      moduleId: owner.id,
      runtimeInstanceId: null,
      startAttempts: 0,
      status: "disabled",
      updatedAt: new Date("2026-11-01T00:00:00.000Z"),
      ...overrides.installation,
    },
  };
}

function callerWrite(owner: Module) {
  return {
    deleteInstallations: [] as InstallationId[],
    deleteManifests: [] as ContentId[],
    deleteModules: [] as ModuleId[],
    putInstallations: [installation("added", owner)],
    putManifests: [manifest("added", owner, { nested: { list: ["x"] } })],
    putModules: [{ ...owner }],
  } satisfies ModuleStoreWrite;
}

function heldAfter(write: ReturnType<typeof callerWrite>): Held {
  return structuredClone({
    installations: write.putInstallations,
    manifests: write.putManifests,
    modules: write.putModules,
  });
}

function scramble(write: ReturnType<typeof callerWrite>): void {
  for (const put of write.putModules) {
    mutable(put).artifactId = artifactId("changed");
  }
  for (const put of write.putInstallations) {
    mutable(put.installation).status = "failed";
    put.installation.createdAt.setTime(0);
  }
  for (const put of write.putManifests) {
    nestedList(put.manifest).push("changed");
  }
  const late = module("late");
  write.putModules.push(late);
  write.putInstallations.push(installation("late", late));
  write.putManifests.push(manifest("late", late));
  write.deleteModules.push(moduleId("a"));
  write.deleteInstallations.push(installationId("added"));
  write.deleteManifests.push(contentId("added"));
}

function nestedList(value: ModuleManifest | undefined): unknown[] {
  const shaped = value as { nested?: { list?: unknown[] } } | undefined;
  const nested = shaped?.nested?.list;
  if (nested === undefined) {
    throw new Error("expected a test manifest");
  }
  return nested;
}

function unreadable(): ModuleManifest {
  return Object.defineProperty({}, "value", {
    enumerable: true,
    get() {
      throw new Error("unreadable manifest");
    },
  }) as ModuleManifest;
}

function mutable<T>(value: T | null | undefined): {
  -readonly [K in keyof T]: T[K];
} {
  if (value === null || value === undefined) {
    throw new Error("expected a value");
  }
  return value;
}
