import { settlesWithin } from "@foundry/core/testing";
import { INITIAL_REVISION } from "@foundry/lib/revision";
import { toIsoString } from "@foundry/lib/time";
import {
  type Task,
  TaskConflictError,
  type TaskDependency,
  type TaskEvent,
  type TaskId,
  type TaskSnapshot,
} from "@foundry/tasks";
import type { TaskStore } from "@foundry/tasks/store";
import { describe, expect, test } from "vitest";
import { fixturePath } from "./paths";

export type ScopedTaskStores = (scope: string) => TaskStore;

export interface TaskStoreCapabilities {
  readonly insertionOrder?: boolean;
  readonly reentrancyGuard?: boolean;
  readonly transactions?: boolean;
}

async function readAll(target: TaskStore): Promise<TaskSnapshot> {
  const [tasks, dependencies] = await Promise.all([
    target.list(),
    target.listDependencies(),
  ]);
  return { dependencies, tasks };
}

export function describeTaskStore(
  name: string,
  open: () => ScopedTaskStores | Promise<ScopedTaskStores>,
  capabilities: TaskStoreCapabilities = {}
): void {
  const insertionOrder = capabilities.insertionOrder ?? true;
  const transactions = capabilities.transactions ?? true;
  const reentrancyGuard = capabilities.reentrancyGuard ?? transactions;
  const normalizeTasks = (items: readonly Task[]): readonly Task[] =>
    insertionOrder
      ? items
      : [...items].sort((a, b) => {
          if (a.createdAt !== b.createdAt) {
            return a.createdAt - b.createdAt;
          }
          if (a.id === b.id) {
            return 0;
          }
          return a.id < b.id ? -1 : 1;
        });
  const normalizeEdges = (
    items: readonly TaskDependency[]
  ): readonly TaskDependency[] =>
    insertionOrder
      ? items
      : [...items].sort((a, b) => {
          if (a.taskId !== b.taskId) {
            return a.taskId < b.taskId ? -1 : 1;
          }
          if (a.dependsOnId === b.dependsOnId) {
            return 0;
          }
          return a.dependsOnId < b.dependsOnId ? -1 : 1;
        });
  const normalizeSnapshot = (snapshot: TaskSnapshot): TaskSnapshot =>
    insertionOrder
      ? snapshot
      : {
          dependencies: normalizeEdges(snapshot.dependencies),
          tasks: normalizeTasks(snapshot.tasks),
        };
  async function store(scope = "scope-a"): Promise<TaskStore> {
    return (await open())(scope);
  }

  describe(`${name} task store conformance`, () => {
    test("an empty store has no tasks and no edges", async () => {
      const empty = await store();
      expect(await empty.get(id("missing"))).toBeNull();
      expect(await readAll(empty)).toEqual({ dependencies: [], tasks: [] });
    });

    test("a commit puts tasks and edges, and reads return them whole", async () => {
      const target = await store();
      const root = task("root");
      const child = task("child", {
        description: "under root",
        metadata: { nested: { list: [1, "two", null, true] }, size: "m" },
        parentId: root.id,
        settledAt: 1_793_577_600_000,
        status: "completed",
        tags: ["", "review", "Review"],
      });
      const edge = dependency(child, root);
      await target.commit({ putDependencies: [edge], putTasks: [root, child] });

      expect(await target.get(root.id)).toEqual(root);
      expect(await target.get(child.id)).toEqual(child);
      expect(normalizeSnapshot(await readAll(target))).toEqual(
        normalizeSnapshot({
          dependencies: [edge],
          tasks: [root, child],
        })
      );
    });

    test("reads list records in the order first put; a put over one keeps its place", async () => {
      const target = await store();
      const [a, b, c] = [task("a"), task("b"), task("c")];
      await target.commit({ putTasks: [b] });
      await target.commit({
        putDependencies: [dependency(b, a), dependency(a, c)],
        putTasks: [a, c],
      });
      const renamed = { ...b, title: "b renamed" };
      await target.commit({
        putDependencies: [dependency(b, a)],
        putTasks: [renamed],
      });

      const snapshot = normalizeSnapshot(await readAll(target));
      expect(snapshot.tasks).toEqual(normalizeTasks([renamed, a, c]));
      expect(snapshot.dependencies).toEqual(
        normalizeEdges([dependency(b, a), dependency(a, c)])
      );
    });

    test("deletes apply before puts, so a record deleted and put again moves last", async () => {
      const target = await store();
      const [a, b, c] = [task("a"), task("b"), task("c")];
      await target.commit({
        putDependencies: [dependency(a, b), dependency(b, c)],
        putTasks: [a, b, c],
      });
      const again = { ...a, title: "a again" };
      await target.commit({
        deleteDependencies: [dependency(a, b)],
        deleteTasks: [a.id],
        putDependencies: [dependency(a, b)],
        putTasks: [again],
      });

      expect(normalizeSnapshot(await readAll(target))).toEqual(
        normalizeSnapshot({
          dependencies: [dependency(b, c), dependency(a, b)],
          tasks: [b, c, again],
        })
      );
    });

    test("a record put after the last one was deleted lists after every survivor", async () => {
      const target = await store();
      const [a, b, c, d] = [task("a"), task("b"), task("c"), task("d")];
      await target.commit({
        putDependencies: [dependency(a, b), dependency(b, c)],
        putTasks: [a, b, c],
      });
      await target.commit({
        deleteDependencies: [dependency(b, c)],
        deleteTasks: [c.id],
      });
      await target.commit({
        putDependencies: [dependency(d, a), dependency(b, c)],
        putTasks: [d, c],
      });
      await target.commit({ putTasks: [{ ...a, title: "a again" }] });

      expect(normalizeSnapshot(await readAll(target))).toEqual(
        normalizeSnapshot({
          dependencies: [dependency(a, b), dependency(d, a), dependency(b, c)],
          tasks: [{ ...a, title: "a again" }, b, d, c],
        })
      );
    });

    test("deletes remove only what they name, and missing records are no-ops", async () => {
      const target = await store();
      const [a, b] = [task("a"), task("b")];
      await target.commit({
        putDependencies: [dependency(a, b), dependency(b, a)],
        putTasks: [a, b],
      });
      await target.commit({
        deleteDependencies: [dependency(a, b), dependency(a, task("x"))],
        deleteTasks: [a.id, id("x")],
      });

      expect(await target.get(a.id)).toBeNull();
      expect(await readAll(target)).toEqual({
        dependencies: [dependency(b, a)],
        tasks: [b],
      });
    });

    test("an empty write changes nothing", async () => {
      const target = await store();
      const a = task("a");
      await target.commit({ putTasks: [a] });
      await target.commit({});
      await target.commit({
        deleteDependencies: [],
        deleteTasks: [],
        putDependencies: [],
        putTasks: [],
      });

      expect(await readAll(target)).toEqual({
        dependencies: [],
        tasks: [a],
      });
    });

    test("a write's events change no record", async () => {
      const target = await store();
      const a = task("a");
      const event: TaskEvent = {
        at: toIsoString(a.createdAt),
        dependencies: { added: [], removed: [] },
        id: "event-a",
        tasks: [
          {
            id: a.id,
            kind: "created" as const,
            revision: a.revision,
            status: a.status,
          },
        ],
        type: "tasks.changed",
      };
      await target.commit({ events: [event], putTasks: [a] });

      expect(await readAll(target)).toEqual({
        dependencies: [],
        tasks: [a],
      });
    });

    test.each(UNPLAIN_EVENTS)(
      "refuses a write whose events hold %s, before anything copies them, and changes nothing",
      async (_part, unplain) => {
        const target = await store();
        const a = task("a");
        await expect(
          target.commit({ events: [unplain()], putTasks: [a] })
        ).rejects.toThrow(TypeError);

        expect(await readAll(target)).toEqual({
          dependencies: [],
          tasks: [],
        });
      }
    );

    test("a failing commit leaves nothing behind", async () => {
      const target = await store();
      const [kept, edgeTarget] = [task("kept"), task("edge-target")];
      const edge = dependency(kept, edgeTarget);
      await target.commit({ putDependencies: [edge], putTasks: [kept] });

      const poisoned = task("poisoned", { metadata: unreadable() });
      await expect(
        target.commit({
          deleteDependencies: [edge],
          deleteTasks: [kept.id],
          putDependencies: [dependency(task("new"), kept)],
          putTasks: [task("new"), poisoned],
        })
      ).rejects.toThrow("unreadable");

      expect(await readAll(target)).toEqual({
        dependencies: [edge],
        tasks: [kept],
      });
    });

    test("reads are detached from the store", async () => {
      const target = await store();
      const a = task("a", { metadata: { list: ["x"] }, tags: ["t"] });
      await target.commit({
        putDependencies: [dependency(a, a)],
        putTasks: [a],
      });

      const read = mutable(await target.get(a.id));
      read.title = "changed";
      (read.metadata.list as string[]).push("y");
      (read.tags as string[]).push("u");
      const snapshot = await readAll(target);
      mutable(snapshot.tasks[0]).title = "changed";
      mutable(snapshot.dependencies[0]).dependsOnId = id("other");

      expect(await target.get(a.id)).toEqual(a);
      expect(await readAll(target)).toEqual({
        dependencies: [dependency(a, a)],
        tasks: [a],
      });
    });

    test("a committed write is detached from the caller's values", async () => {
      const target = await store();
      const a = task("a", { metadata: { list: ["x"] }, tags: ["t"] });
      const written = structuredClone(a);
      const edge = { ...dependency(a, a) };
      await target.commit({ putDependencies: [edge], putTasks: [written] });

      mutable(written).title = "changed";
      (written.metadata.list as string[]).push("y");
      (written.tags as string[]).push("u");
      mutable(edge).dependsOnId = id("other");

      expect(await readAll(target)).toEqual({
        dependencies: [dependency(a, a)],
        tasks: [a],
      });
    });

    test("takes a write as it stands when commit is called, though the caller changes it at once", async () => {
      const target = await store();
      const kept = task("kept");
      await target.commit({ putTasks: [kept] });
      const write = callerWrite(kept);
      const expected = storedAfter(write, kept);

      const landing = target.commit(write);
      scramble(write, kept);
      await landing;

      expect(normalizeSnapshot(await readAll(target))).toEqual(
        normalizeSnapshot(expected)
      );
    });

    test.runIf(transactions)(
      "takes a write as it stands when commit is called, though it waits behind a transaction",
      async () => {
        const target = await store();
        const kept = task("kept");
        await target.commit({ putTasks: [kept] });
        const write = callerWrite(kept);
        const expected = storedAfter(write, kept);
        const entered = Promise.withResolvers<void>();
        const held = Promise.withResolvers<void>();
        const running = transactionOf(target)(async () => {
          entered.resolve();
          await held.promise;
        });
        await entered.promise;

        const landing = target.commit(write);
        scramble(write, kept);
        held.resolve();
        await Promise.all([running, landing]);

        expect(normalizeSnapshot(await readAll(target))).toEqual(
          normalizeSnapshot(expected)
        );
      }
    );

    test.runIf(transactions)(
      "takes a write through a transaction's view as it stands when commit is called",
      async () => {
        const target = await store();
        const kept = task("kept");
        await target.commit({ putTasks: [kept] });
        const write = callerWrite(kept);
        const expected = storedAfter(write, kept);

        await transactionOf(target)(async (view) => {
          const committed = view.commit(write);
          scramble(write, kept);
          await committed;
          expect(normalizeSnapshot(await readAll(view))).toEqual(
            normalizeSnapshot(expected)
          );
        });

        expect(normalizeSnapshot(await readAll(target))).toEqual(
          normalizeSnapshot(expected)
        );
      }
    );

    test("two scopes on one storage share global ids while keeping lists scoped", async () => {
      const stores = await open();
      const [first, second] = [stores("scope-a"), stores("scope-b")];
      const a = task("a", { scope: "scope-a", title: "in a" });
      const b = task("b", { scope: "scope-b", title: "in b" });
      const edgeA = dependency(a, a);
      await first.commit({
        putDependencies: [edgeA],
        putTasks: [a],
      });

      expect(await second.get(a.id)).toEqual(a);
      expect(await readAll(second)).toEqual({ dependencies: [], tasks: [] });
      await expect(
        second.commit({
          putTasks: [task("a", { scope: "scope-b", title: "collision" })],
        })
      ).rejects.toBeInstanceOf(TaskConflictError);
      await expect(
        second.commit({
          expectedRevisions: { [a.id]: null },
          putTasks: [task("a", { scope: "scope-b", title: "collision" })],
        })
      ).rejects.toBeInstanceOf(TaskConflictError);

      const updatedA = { ...a, title: "updated from b" };
      await expect(
        second.commit({ putTasks: [updatedA, b] })
      ).rejects.toMatchObject({ code: "invalid_operation" });
      await second.commit({ putTasks: [updatedA] });
      await second.commit({ putTasks: [b] });
      expect(await first.get(a.id)).toEqual(updatedA);
      expect(await readAll(first)).toEqual({
        dependencies: [edgeA],
        tasks: [updatedA],
      });
      expect(await readAll(second)).toEqual({
        dependencies: [],
        tasks: [b],
      });
      await expect(
        second.commit({ deleteTasks: [a.id, b.id] })
      ).rejects.toMatchObject({ code: "invalid_operation" });

      await second.commit({
        deleteDependencies: [edgeA],
        deleteTasks: [a.id],
      });
      expect(await first.get(a.id)).toBeNull();
      expect(await readAll(first)).toEqual({ dependencies: [], tasks: [] });
      expect(await stores("scope-b").get(b.id)).toEqual(b);
    });

    test("lists tasks filtered by metadata within scope and with ids", async () => {
      const stores = await open();
      const [first, second] = [stores("scope-a"), stores("scope-b")];
      const a1 = task("a1", {
        metadata: { issueNumber: 42, provider: "github" },
        scope: "scope-a",
      });
      const a2 = task("a2", {
        metadata: { issueNumber: 43, provider: "github" },
        scope: "scope-a",
      });
      const b1 = task("b1", {
        metadata: { issueNumber: 42, provider: "github" },
        scope: "scope-b",
      });
      await first.commit({ putTasks: [a1, a2] });
      await second.commit({ putTasks: [b1] });

      expect(
        await first.list({ metadata: { issueNumber: 42, provider: "github" } })
      ).toEqual([a1]);
      expect(
        await second.list({ metadata: { issueNumber: 42, provider: "github" } })
      ).toEqual([b1]);
      expect(
        await first.list({
          ids: [a1.id, a2.id, b1.id],
          metadata: { issueNumber: 42 },
          scope: "scope-a",
        })
      ).toEqual([a1]);

      const a1Updated = { ...a1, metadata: { provider: "linear" } };
      await first.commit({ putTasks: [a1Updated] });
      expect(await first.list({ metadata: { issueNumber: 42 } })).toEqual([]);
      expect(await first.list({ metadata: { provider: "linear" } })).toEqual([
        a1Updated,
      ]);

      await first.commit({ deleteTasks: [a1.id] });
      expect(await first.list({ metadata: { provider: "linear" } })).toEqual(
        []
      );
    });

    test.runIf(transactions)(
      "a transaction reads its own commits and returns what its work returns",
      async () => {
        const target = await store();
        const a = task("a");
        const result = await transactionOf(target)(async (view) => {
          await view.commit({
            putDependencies: [dependency(a, a)],
            putTasks: [a],
          });
          expect(await view.get(a.id)).toEqual(a);
          expect(await readAll(view)).toEqual({
            dependencies: [dependency(a, a)],
            tasks: [a],
          });
          return "done";
        });

        expect(result).toBe("done");
        expect(await target.get(a.id)).toEqual(a);
      }
    );

    test.runIf(transactions)(
      "a transaction whose work throws leaves nothing, and the next one runs",
      async () => {
        const target = await store();
        const [kept, lost] = [task("kept"), task("lost")];
        await target.commit({ putTasks: [kept] });

        await expect(
          transactionOf(target)(async (view) => {
            await view.commit({ deleteTasks: [kept.id], putTasks: [lost] });
            throw new Error("work failed");
          })
        ).rejects.toThrow("work failed");
        expect(await readAll(target)).toEqual({
          dependencies: [],
          tasks: [kept],
        });

        await transactionOf(target)((view) =>
          view.commit({ putTasks: [lost] })
        );
        expect(await target.get(lost.id)).toEqual(lost);
      }
    );

    test.runIf(transactions)(
      "a write from outside cannot land between a transaction's read and its commit",
      async () => {
        const target = await store();
        const a = task("a");
        await target.commit({ putTasks: [a] });
        const outside = { ...a, title: "outside" };
        const inside = { ...a, title: "inside" };
        const read = Promise.withResolvers<void>();
        const proceed = Promise.withResolvers<void>();

        const running = transactionOf(target)(async (view) => {
          const before = await view.get(a.id);
          read.resolve();
          await proceed.promise;
          const after = await view.get(a.id);
          await view.commit({ putTasks: [inside] });
          return { after, before };
        });
        await read.promise;
        const landed = target.commit({ putTasks: [outside] });
        await pause(20);
        proceed.resolve();

        expect(await running).toEqual({ after: a, before: a });
        await landed;
        expect(await target.get(a.id)).toEqual(outside);
      }
    );

    test.runIf(transactions && reentrancyGuard)(
      "a call to the store from inside its own transaction is refused at once",
      async () => {
        const target = await store();
        const a = task("a");
        const calls: Record<string, () => Promise<unknown>> = {
          commit: () => target.commit({ putTasks: [a] }),
          get: () => target.get(a.id),
          list: () => target.list(),
          listDependencies: () => target.listDependencies(),
          transaction: () => transactionOf(target)(() => Promise.resolve()),
        };
        const { promise: ended, resolve: end } = Promise.withResolvers<void>();
        let later: Promise<unknown> = Promise.resolve();

        const refusals = await transactionOf(target)(async (view) => {
          const outcomes: Record<string, string> = {};
          for (const [method, call] of Object.entries(calls)) {
            outcomes[method] = await settlesWithin(call(), 1000);
          }
          later = ended.then(() => target.commit({ putTasks: [a] }));
          await view.commit({ putTasks: [task("b")] });
          return outcomes;
        });
        end();

        for (const outcome of Object.values(refusals)) {
          expect(outcome).toMatch(REFUSAL);
        }
        await later;
        const ids = (await target.list()).map((t) => t.id);
        expect(insertionOrder ? ids : [...ids].sort()).toEqual(
          insertionOrder ? ["b", "a"] : ["a", "b"]
        );
      }
    );

    test("indexed reads filter by status, parent, pathPrefix, and dependency endpoints", async () => {
      const target = await store();
      const root = task("root", { path: "000001", status: "active" });
      const childA = task("child-a", {
        depth: 1,
        parentId: root.id,
        path: "000001000001",
        status: "open",
      });
      const grand = task("grand", {
        depth: 2,
        parentId: childA.id,
        path: "000001000001000001",
        status: "open",
      });
      const childB = task("child-b", {
        depth: 1,
        parentId: root.id,
        path: "000001000002",
        status: "completed",
      });
      const other = task("other", { path: "000002", status: "open" });
      const edgeA = dependency(childA, root);
      const edgeB = dependency(other, childA);
      await target.commit({
        putDependencies: [edgeA, edgeB],
        putTasks: [root, childA, grand, childB, other],
      });

      expect(normalizeTasks(await target.list())).toEqual(
        normalizeTasks([root, childA, grand, childB, other])
      );
      expect(normalizeTasks(await target.list({ status: "open" }))).toEqual(
        normalizeTasks([childA, grand, other])
      );
      expect(normalizeTasks(await target.list({ parentId: null }))).toEqual(
        normalizeTasks([root, other])
      );
      expect(
        normalizeTasks(
          await target.list({ parentId: root.id, status: "completed" })
        )
      ).toEqual([childB]);
      expect(
        normalizeTasks(await target.list({ pathPrefix: "000001" }))
      ).toEqual(normalizeTasks([root, childA, grand, childB]));
      expect(
        normalizeTasks(await target.list({ pathPrefix: "000001000001" }))
      ).toEqual(normalizeTasks([childA, grand]));
      expect(
        normalizeTasks(await target.list({ pathPrefix: "000002" }))
      ).toEqual([other]);
      expect(normalizeTasks(await target.children(root.id))).toEqual(
        normalizeTasks([childA, childB])
      );
      expect(await target.children(other.id)).toEqual([]);
      expect(normalizeEdges(await target.dependenciesOf([childA.id]))).toEqual(
        normalizeEdges([edgeA, edgeB])
      );
      expect(normalizeEdges(await target.dependenciesOf([root.id]))).toEqual([
        edgeA,
      ]);
      expect(await target.dependenciesOf([])).toEqual([]);
    });

    test("deleting an orphan dependency edge only removes the current scope's copy", async () => {
      const scoped = await open();
      const scopeA = scoped("scope-a");
      const scopeB = scoped("scope-b");
      const orphan: TaskDependency = {
        dependsOnId: id("orphan-dep"),
        taskId: id("orphan-task"),
      };
      await scopeA.commit({ putDependencies: [orphan] });
      await scopeB.commit({ putDependencies: [orphan] });

      expect(
        await scopeA.dependenciesOf([orphan.taskId]),
        "deduplicated across scopes"
      ).toEqual([orphan]);

      await scopeA.commit({ deleteDependencies: [orphan] });

      expect(await scopeA.listDependencies(), "deleted from scope-a").toEqual(
        []
      );
      expect(await scopeB.listDependencies(), "preserved in scope-b").toEqual([
        orphan,
      ]);
    });

    test("refuses duplicate (scope, path) for distinct tasks while allowing same path across scopes or after delete", async () => {
      const scoped = await open();
      const scopeA = scoped("scope-a");
      const scopeB = scoped("scope-b");
      const first = task("path-first", { path: "000001", scope: "scope-a" });
      const duplicate = task("path-dup", { path: "000001", scope: "scope-a" });
      const otherScope = task("path-other-scope", {
        path: "000001",
        scope: "scope-b",
      });

      await scopeA.commit({ putTasks: [first] });
      await expect(
        scopeA.commit({ putTasks: [duplicate] }),
        "duplicate (scope, path) against existing task"
      ).rejects.toBeInstanceOf(TaskConflictError);
      await expect(
        scopeA.commit({
          putTasks: [
            task("batch-a", { path: "000002", scope: "scope-a" }),
            task("batch-b", { path: "000002", scope: "scope-a" }),
          ],
        }),
        "duplicate (scope, path) within one write"
      ).rejects.toBeInstanceOf(TaskConflictError);
      expect(await scopeA.list(), "store unchanged after conflict").toEqual([
        first,
      ]);

      await scopeB.commit({ putTasks: [otherScope] });
      expect(
        await scopeB.get(otherScope.id),
        "same path in another scope allowed"
      ).toEqual(otherScope);

      await scopeA.commit({
        deleteTasks: [first.id],
        putTasks: [duplicate],
      });
      expect(
        await scopeA.list(),
        "reusing path of deleted task in same commit allowed"
      ).toEqual([duplicate]);

      const swapA = task("swap-a", { path: "000003", scope: "scope-a" });
      const swapB = task("swap-b", { path: "000004", scope: "scope-a" });
      await scopeA.commit({ putTasks: [swapA, swapB] });
      await scopeA.commit({
        putTasks: [
          { ...swapA, path: swapB.path },
          { ...swapB, path: swapA.path },
        ],
      });
      expect(
        (await scopeA.get(swapA.id))?.path,
        "same-commit path swap updates first task"
      ).toBe("000004");
      expect(
        (await scopeA.get(swapB.id))?.path,
        "same-commit path swap updates second task"
      ).toBe("000003");

      await scopeA.commit({
        putTasks: [
          { ...swapA, path: "000005" },
          { ...swapB, path: "000005" },
          { ...swapA, path: "000006" },
        ],
      });
      expect(
        [
          (await scopeA.get(swapA.id))?.path,
          (await scopeA.get(swapB.id))?.path,
        ],
        "duplicate id in putTasks applies last entry"
      ).toEqual(["000006", "000005"]);
    });
  });
}

const REFUSAL = /refused: .*use the view/;

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function transactionOf(
  store: TaskStore
): NonNullable<TaskStore["transaction"]> {
  const { transaction } = store;
  if (transaction === undefined) {
    throw new Error("the store has no transaction(work)");
  }
  return transaction.bind(store);
}

function id(value: string): TaskId {
  return value as TaskId;
}

const BASE_TIME = 1_793_491_200_000;

function task(name: string, overrides: Partial<Task> = {}): Task {
  const path = overrides.path ?? fixturePath(name);
  return {
    createdAt: BASE_TIME,
    depth: overrides.depth ?? path.length / 6 - 1,
    description: null,
    id: id(name),
    metadata: {},
    parentId: null,
    path,
    revision: INITIAL_REVISION,
    scope: "scope-a",
    settledAt: null,
    status: "open",
    tags: [],
    title: name,
    updatedAt: BASE_TIME,
    ...overrides,
  };
}

function dependency(from: Task, on: Task): TaskDependency {
  return { dependsOnId: on.id, taskId: from.id };
}

class ClassEvent {
  readonly at = new Date(0).toISOString();
  readonly dependencies = { added: [], removed: [] };
  readonly id = "event-class";
  readonly tasks = [];
  readonly type = "tasks.changed";
}

const UNPLAIN_EVENTS: readonly (readonly [string, () => TaskEvent])[] = [
  ["a class instance", () => new ClassEvent() as unknown as TaskEvent],
  [
    "a Date",
    () =>
      ({
        at: new Date(0),
        dependencies: { added: [], removed: [] },
        id: "event-date",
        tasks: [],
        type: "tasks.changed",
      }) as unknown as TaskEvent,
  ],
];

function callerWrite(kept: Task) {
  const added = task("added", { metadata: { list: ["x"] }, tags: ["t"] });
  const edge = dependency(added, kept);
  return {
    deleteDependencies: [] as TaskDependency[],
    deleteTasks: [] as TaskId[],
    events: [
      {
        at: toIsoString(added.createdAt),
        dependencies: { added: [{ ...edge }], removed: [] },
        id: "event-added",
        tasks: [
          {
            id: added.id,
            kind: "created" as const,
            revision: added.revision,
            status: added.status,
          },
        ],
        type: "tasks.changed",
      } satisfies TaskEvent,
    ],
    putDependencies: [edge],
    putTasks: [added],
  };
}

function storedAfter(write: ReturnType<typeof callerWrite>, kept: Task) {
  return structuredClone({
    dependencies: write.putDependencies,
    tasks: [kept, ...write.putTasks],
  });
}

function scramble(write: ReturnType<typeof callerWrite>, kept: Task): void {
  for (const put of write.putTasks) {
    mutable(put).title = "changed";
    (put.metadata.list as string[]).push("changed");
    (put.tags as string[]).push("changed");
  }
  for (const edge of write.putDependencies) {
    mutable(edge).dependsOnId = id("changed");
  }
  for (const event of write.events) {
    mutable(event).type = "changed" as "tasks.changed";
  }
  write.putTasks.push(task("late"));
  write.putDependencies.push(dependency(kept, kept));
  write.deleteTasks.push(kept.id);
  write.deleteDependencies.push(...write.putDependencies);
}

function unreadable(): Task["metadata"] {
  return Object.defineProperty({}, "value", {
    enumerable: true,
    get() {
      throw new Error("unreadable metadata");
    },
  });
}

function mutable<T>(value: T | null | undefined): {
  -readonly [K in keyof T]: T[K];
} {
  if (value === null || value === undefined) {
    throw new Error("expected a value");
  }
  return value;
}
