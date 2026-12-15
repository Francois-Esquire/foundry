import { INITIAL_REVISION } from "@foundry/lib/revision";
import {
  TaskConflictError,
  TaskRevisionConflictError,
  Tasks,
} from "@foundry/tasks";
import type { TaskStore } from "@foundry/tasks/store";
import { MemoryTaskStore } from "@foundry/tasks/store/memory";
import { SqliteTaskStore } from "@foundry/tasks/store/sqlite";
import { describe, expect, it } from "vitest";
import { steppingClock } from "../helpers/clock";
import { libsqlDatabases } from "../helpers/sqlite";

const sqlite = libsqlDatabases("memory");

const stores: readonly (readonly [string, () => Promise<TaskStore>])[] = [
  ["memory", () => Promise.resolve(new MemoryTaskStore())],
  [
    "sqlite",
    async () =>
      new SqliteTaskStore({ database: await sqlite.open(), scope: "tasks" }),
  ],
];

const AT = Date.parse("2026-10-29T00:00:00.000Z");

interface NonTransactionalHooks {
  readonly afterList?: (
    query: Parameters<TaskStore["list"]>[0]
  ) => Promise<void>;
  readonly beforeCommit?: () => Promise<void>;
}

function withoutTransactions(
  store: TaskStore,
  hooks: NonTransactionalHooks = {}
): TaskStore {
  return {
    children: (parentId) => store.children(parentId),
    commit: async (write) => {
      await hooks.beforeCommit?.();
      return store.commit(write);
    },
    dependenciesOf: (taskIds) => store.dependenciesOf(taskIds),
    get: (id) => store.get(id),
    list: async (query) => {
      const rows = await store.list(query);
      await hooks.afterList?.(query);
      return rows;
    },
    listDependencies: (scope) => store.listDependencies(scope),
    ...(store.scope === undefined ? {} : { scope: store.scope }),
  };
}

function twoPartyBarrier(): () => Promise<void> {
  let arrived = 0;
  const ready = Promise.withResolvers<void>();
  return async () => {
    arrived += 1;
    if (arrived === 2) {
      ready.resolve();
    }
    if (arrived <= 2) {
      await ready.promise;
    }
  };
}

describe.each(stores)(
  "integrity and concurrency guards on the %s store",
  (_storeName, open) => {
    it("never persists duplicate (scope, path) rows on racing creates or multi-move path reuse", async () => {
      const backing = await open();
      const racingStore = withoutTransactions(backing, {
        beforeCommit: twoPartyBarrier(),
      });
      const left = new Tasks({ clock: steppingClock(AT), store: racingStore });
      const right = new Tasks({ clock: steppingClock(AT), store: racingStore });

      const [first, second] = await Promise.all([
        left.create({ title: "Left sibling" }),
        right.create({ title: "Right sibling" }),
      ]);

      expect(first.path).not.toBe(second.path);
      const stored = await backing.list();
      expect(new Set(stored.map((t) => t.path)).size).toBe(2);

      const [parent, mover, child] = await left.create([
        { key: "p", title: "Parent" },
        { title: "Mover" },
        { parentId: "p", title: "Old child" },
      ]);
      const moved = await left.update([
        { id: child?.id ?? "", parentId: null },
        { id: mover?.id ?? "", parentId: parent?.id ?? null },
      ]);
      expect(moved[0]?.parentId, "old child moved to root").toBeNull();
      expect(moved[1]?.parentId, "mover took vacated slot").toBe(parent?.id);
      expect(moved[1]?.path, "reused vacated path").toBe(child?.path);
    });

    it("bumps dependent revisions and blocks concurrent 2-node, 3-node, mixed-snapshot, and readiness races", async () => {
      const backing = await open();
      const writer = new Tasks({ clock: steppingClock(AT), store: backing });
      const a = await writer.create({ title: "A" });
      const b = await writer.create({ title: "B" });

      await writer.addDependency(a.id, b.id);
      const aAfterAdd = await writer.get(a.id);
      expect(aAfterAdd?.revision, "addDependency bumps task revision").toBe(
        a.revision + 1
      );
      expect(
        (await writer.get(b.id))?.revision,
        "target revision untouched"
      ).toBe(b.revision);

      await writer.removeDependency(a.id, b.id);
      const aAfterRemove = await writer.get(a.id);
      expect(
        aAfterRemove?.revision,
        "removeDependency bumps task revision"
      ).toBe((aAfterAdd?.revision ?? 0) + 1);

      const createdWithDep = await writer.create({
        dependsOn: [b.id],
        title: "C",
      });
      expect(
        createdWithDep.revision,
        "create with dependsOn starts at initial revision"
      ).toBe(INITIAL_REVISION);
      expect(
        (await writer.get(b.id))?.revision,
        "create with dependsOn keeps target revision"
      ).toBe(b.revision);

      // 2-node reciprocal addDependency race
      const racingDepsStore = withoutTransactions(backing, {
        beforeCommit: twoPartyBarrier(),
      });
      const leftDep = new Tasks({
        clock: steppingClock(AT),
        store: racingDepsStore,
      });
      const rightDep = new Tasks({
        clock: steppingClock(AT),
        store: racingDepsStore,
      });
      const cycleRace = await Promise.allSettled([
        leftDep.addDependency(a.id, b.id),
        rightDep.addDependency(b.id, a.id),
      ]);
      expect(
        cycleRace.map((r) => r.status).sort(),
        "only one reciprocal dependency commits"
      ).toEqual(["fulfilled", "rejected"]);
      const rejectedCycle = cycleRace.find((r) => r.status === "rejected");
      expect(
        rejectedCycle?.status === "rejected" ? rejectedCycle.reason : undefined
      ).toBeInstanceOf(TaskRevisionConflictError);

      // Mixed-snapshot interleaving: Writer B commits m2 -> m1 between Writer A's
      // task read and dependency read on a non-transactional store
      const m1 = await writer.create({ title: "M1" });
      const m2 = await writer.create({ title: "M2" });
      let interleaved = false;
      const interleavedStore = withoutTransactions(backing, {
        afterList: async (query) => {
          if (!interleaved && query?.scope !== undefined) {
            interleaved = true;
            await writer.addDependency(m2.id, m1.id);
          }
        },
      });
      const writerA = new Tasks({
        clock: steppingClock(AT),
        store: interleavedStore,
      });
      await expect(
        writerA.addDependency(m1.id, m2.id),
        "sequential load detects cycle written between task and edge reads"
      ).rejects.toMatchObject({ code: "cycle" });
      expect(
        (await writer.dependencies(m1.id)).dependsOn,
        "no cycle persisted after mixed-snapshot interleaving"
      ).toEqual([]);

      // 3-node cycle race (existing e3 -> e1; racing e1 -> e2 vs e2 -> e3)
      const [e1, e2, e3] = await writer.create([
        { key: "e1", title: "E1" },
        { key: "e2", title: "E2" },
        { dependsOn: ["e1"], key: "e3", title: "E3" },
      ]);
      const threeNodeStore = withoutTransactions(backing, {
        beforeCommit: twoPartyBarrier(),
      });
      const w1 = new Tasks({ clock: steppingClock(AT), store: threeNodeStore });
      const w2 = new Tasks({ clock: steppingClock(AT), store: threeNodeStore });
      const threeNodeRace = await Promise.allSettled([
        w1.addDependency(e1?.id ?? "", e2?.id ?? ""),
        w2.addDependency(e2?.id ?? "", e3?.id ?? ""),
      ]);
      expect(
        threeNodeRace.map((r) => r.status).sort(),
        "only one edge in 3-node cycle race commits"
      ).toEqual(["fulfilled", "rejected"]);

      // start({ requireReady: true }) vs addDependency
      const d = await writer.create({ title: "D" });
      const racingStartStore = withoutTransactions(backing, {
        beforeCommit: twoPartyBarrier(),
      });
      const starter = new Tasks({
        clock: steppingClock(AT),
        store: racingStartStore,
      });
      const blocker = new Tasks({
        clock: steppingClock(AT),
        store: racingStartStore,
      });
      const startRace = await Promise.allSettled([
        starter.start(d.id, { requireReady: true }),
        blocker.addDependency(d.id, b.id),
      ]);
      expect(
        startRace.map((r) => r.status).sort(),
        "start({ requireReady: true }) cannot commit alongside concurrent addDependency"
      ).toEqual(["fulfilled", "rejected"]);
      const rejectedStart = startRace.find((r) => r.status === "rejected");
      expect(
        rejectedStart?.status === "rejected" ? rejectedStart.reason : undefined
      ).toBeInstanceOf(TaskRevisionConflictError);

      // start({ requireReady: true }) vs reopen(blocker)
      const doneBlocker = await writer.create({
        status: "completed",
        title: "Done blocker",
      });
      const readyDependent = await writer.create({
        dependsOn: [doneBlocker.id],
        title: "Ready dependent",
      });
      const reopenRaceStore = withoutTransactions(backing, {
        beforeCommit: twoPartyBarrier(),
      });
      const startDep = new Tasks({
        clock: steppingClock(AT),
        store: reopenRaceStore,
      });
      const reopenBlocker = new Tasks({
        clock: steppingClock(AT),
        store: reopenRaceStore,
      });
      const reopenRace = await Promise.allSettled([
        startDep.start(readyDependent.id, { requireReady: true }),
        reopenBlocker.reopen(doneBlocker.id),
      ]);
      expect(
        reopenRace.map((r) => r.status).sort(),
        "start({ requireReady: true }) cannot commit alongside concurrent blocker reopen"
      ).toEqual(["fulfilled", "rejected"]);

      // start({ requireReady: true }) vs reopen(parent) under parentGate: true
      const activeParent = await writer.create({
        status: "active",
        title: "Active parent",
      });
      const gatedChild = await writer.create({
        parentId: activeParent.id,
        title: "Gated child",
      });
      const gateRaceStore = withoutTransactions(backing, {
        beforeCommit: twoPartyBarrier(),
      });
      const startGated = new Tasks({
        clock: steppingClock(AT),
        parentGate: true,
        store: gateRaceStore,
      });
      const reopenParent = new Tasks({
        clock: steppingClock(AT),
        parentGate: true,
        store: gateRaceStore,
      });
      const gateRace = await Promise.allSettled([
        startGated.start(gatedChild.id, { requireReady: true }),
        reopenParent.reopen(activeParent.id),
      ]);
      expect(
        gateRace.map((r) => r.status).sort(),
        "parent-gated start cannot commit alongside concurrent parent reopen"
      ).toEqual(["fulfilled", "rejected"]);
    });

    it("bumps parent and dependent revisions on child/delete changes and blocks move(p) vs create(c under p) races", async () => {
      const backing = await open();
      const writer = new Tasks({ clock: steppingClock(AT), store: backing });
      const parent = await writer.create({ title: "Parent" });
      const target = await writer.create({ title: "Target parent" });

      // Concurrent move(parent, target) vs create({ parentId: parent.id })
      const raceStore = withoutTransactions(backing, {
        beforeCommit: twoPartyBarrier(),
      });
      const mover = new Tasks({ clock: steppingClock(AT), store: raceStore });
      const creator = new Tasks({ clock: steppingClock(AT), store: raceStore });
      const race = await Promise.allSettled([
        mover.move(parent.id, target.id),
        creator.create({ parentId: parent.id, title: "Racing child" }),
      ]);
      expect(
        race.map((r) => r.status).sort(),
        "move(p) and concurrent create(c under p) cannot both commit"
      ).toEqual(["fulfilled", "rejected"]);
      const rejected = race.find((r) => r.status === "rejected");
      expect(
        rejected?.status === "rejected" ? rejected.reason : undefined
      ).toBeInstanceOf(TaskRevisionConflictError);

      const latestParent = await writer.get(parent.id);
      for (const child of await writer.children(parent.id)) {
        expect(
          child.path.startsWith(latestParent?.path ?? ""),
          "every child path matches its parent path prefix"
        ).toBe(true);
      }

      // Parent revision bumps on create, reparent move (both old and new parent), and child delete
      const p1 = await writer.create({ title: "P1" });
      const p2 = await writer.create({ title: "P2" });
      const c = await writer.create({ parentId: p1.id, title: "Child" });
      const p1AfterCreate = await writer.get(p1.id);
      expect(p1AfterCreate?.revision, "create child bumps parent").toBe(
        p1.revision + 1
      );

      await writer.move(c.id, p2.id);
      const p1AfterMove = await writer.get(p1.id);
      const p2AfterMove = await writer.get(p2.id);
      expect(p1AfterMove?.revision, "move out bumps old parent").toBe(
        (p1AfterCreate?.revision ?? 0) + 1
      );
      expect(p2AfterMove?.revision, "move in bumps new parent").toBe(
        p2.revision + 1
      );

      // Dependent task revision bumps when a dependency target is deleted
      const dependent = await writer.create({
        dependsOn: [c.id],
        title: "Dependent",
      });
      await writer.delete(c.id);
      expect(
        (await writer.get(p2.id))?.revision,
        "delete child bumps parent"
      ).toBe((p2AfterMove?.revision ?? 0) + 1);
      expect(
        (await writer.get(dependent.id))?.revision,
        "delete target bumps dependent task revision"
      ).toBe(dependent.revision + 1);

      // Concurrent delete(dep) vs update(dependent) conflicts via revision check
      const dep2 = await writer.create({ title: "Dep2" });
      const dependent2 = await writer.create({
        dependsOn: [dep2.id],
        title: "Dependent2",
      });
      const delRaceStore = withoutTransactions(backing, {
        beforeCommit: twoPartyBarrier(),
      });
      const deleter = new Tasks({
        clock: steppingClock(AT),
        store: delRaceStore,
      });
      const updater = new Tasks({
        clock: steppingClock(AT),
        store: delRaceStore,
      });
      const delRace = await Promise.allSettled([
        deleter.delete(dep2.id),
        updater.update(dependent2.id, { title: "Updated" }),
      ]);
      expect(
        delRace.map((r) => r.status).sort(),
        "delete(dep) and concurrent update(dependent) cannot both commit"
      ).toEqual(["fulfilled", "rejected"]);
      const rejectedDel = delRace.find((r) => r.status === "rejected");
      expect(
        rejectedDel?.status === "rejected" ? rejectedDel.reason : undefined
      ).toBeInstanceOf(TaskRevisionConflictError);
    });

    it("retries generated ID collisions outside snapshot and against later explicit batch IDs", async () => {
      const store = await open();
      const setup = new Tasks({ clock: steppingClock(AT), store });
      const parent = await setup.create({ title: "Parent" });
      await setup.create({
        id: "tk-11111111",
        parentId: parent.id,
        title: "Existing under parent",
      });

      let emittedCollision = false;
      const tasks = new Tasks({
        clock: steppingClock(AT),
        id: () => {
          if (!emittedCollision) {
            emittedCollision = true;
            return "11111111-ceea-467a-9a3b-6c1d2e3f4a5b";
          }
          return "22222222-ceea-467a-9a3b-6c1d2e3f4a5b";
        },
        store,
      });

      const created = await tasks.create({ title: "Recovered root" });
      expect(created.id, "retried past out-of-snapshot collision").toBe(
        "tk-22222222"
      );

      await expect(
        tasks.create({ id: "tk-11111111", title: "Explicit clash" }),
        "explicit duplicate id still fails immediately"
      ).rejects.toBeInstanceOf(TaskConflictError);

      let batchClash = false;
      const batchTasks = new Tasks({
        clock: steppingClock(AT),
        id: () => {
          if (!batchClash) {
            batchClash = true;
            return "44444444-ceea-467a-9a3b-6c1d2e3f4a5b";
          }
          return "55555555-ceea-467a-9a3b-6c1d2e3f4a5b";
        },
        store,
      });
      const [autoTask, explicitTask] = await batchTasks.create([
        { title: "Auto first" },
        { id: "tk-44444444", title: "Explicit second" },
      ]);
      expect(autoTask?.id, "auto ID skips later explicit batch ID").toBe(
        "tk-55555555"
      );
      expect(explicitTask?.id, "explicit batch ID preserved").toBe(
        "tk-44444444"
      );
    });

    it("enforces maximum tree depth on create and subtree moves", async () => {
      const tasks = new Tasks({
        clock: steppingClock(AT),
        store: await open(),
      });
      const chain = await tasks.create(
        Array.from({ length: 65 }, (_, depth) => ({
          key: `n${depth}`,
          ...(depth === 0 ? {} : { parentId: `n${depth - 1}` }),
          title: `Depth ${depth}`,
        }))
      );
      const [depth62, depth63, depth64] = chain.slice(-3);
      expect(depth64?.depth, "depth 64 allowed").toBe(64);

      await expect(
        tasks.create({ parentId: depth64?.id, title: "Too deep" }),
        "create past max depth refused"
      ).rejects.toMatchObject({ code: "invalid_placement" });

      const [subRoot, subChild] = await tasks.create([
        { key: "sub-root", title: "Subtree root" },
        { parentId: "sub-root", title: "Subtree child" },
      ]);
      await expect(
        tasks.move(subRoot?.id ?? "", depth63?.id ?? null),
        "move pushing descendant past max depth refused"
      ).rejects.toMatchObject({ code: "invalid_placement" });
      expect(
        (await tasks.get(subRoot?.id ?? ""))?.parentId,
        "failed move leaves subtree at root"
      ).toBeNull();
      expect((await tasks.get(subChild?.id ?? ""))?.depth).toBe(1);

      const moved = await tasks.move(subRoot?.id ?? "", depth62?.id ?? null);
      expect(moved.depth, "move landing at depth 63 allowed").toBe(63);
      expect(
        (await tasks.get(subChild?.id ?? ""))?.depth,
        "descendant landing at depth 64 allowed"
      ).toBe(64);
    });

    it("validates runtime id, status, and field inputs without corrupting state", async () => {
      const tasks = new Tasks({
        clock: steppingClock(AT),
        store: await open(),
      });
      const valid = await tasks.create({ title: "Valid" });

      const invalidCreates: [string, unknown, string][] = [
        ["empty id", { id: "", title: "x" }, "invalid_operation"],
        ["whitespace id", { id: "   ", title: "x" }, "invalid_operation"],
        ["non-string id", { id: 123, title: "x" }, "invalid_operation"],
        ["null id", { id: null, title: "x" }, "invalid_operation"],
        ["unknown status", { status: "bogus", title: "x" }, "invalid_status"],
        ["non-string status", { status: 42, title: "x" }, "invalid_status"],
        ["null status", { status: null, title: "x" }, "invalid_status"],
        ["non-string title", { title: 123 }, "invalid_operation"],
        ["missing title", {}, "invalid_operation"],
        ["empty parentId", { parentId: "", title: "x" }, "invalid_operation"],
        [
          "non-string parentId",
          { parentId: 123, title: "x" },
          "invalid_operation",
        ],
        [
          "non-string description",
          { description: 123, title: "x" },
          "invalid_operation",
        ],
        ["non-array tags", { tags: "a", title: "x" }, "invalid_operation"],
        ["non-string tag", { tags: [123], title: "x" }, "invalid_operation"],
        [
          "non-array dependsOn",
          { dependsOn: "a", title: "x" },
          "invalid_operation",
        ],
        [
          "empty dependsOn entry",
          { dependsOn: [""], title: "x" },
          "invalid_operation",
        ],
        ["null metadata", { metadata: null, title: "x" }, "invalid_operation"],
        ["whitespace key", { key: "   ", title: "x" }, "invalid_operation"],
      ];
      for (const [label, input, code] of invalidCreates) {
        await expect(
          tasks.create(input as never),
          `create ${label}`
        ).rejects.toMatchObject({ code });
      }

      const invalidUpdates: [string, () => Promise<unknown>, string][] = [
        [
          "empty id",
          () => tasks.update("", { title: "x" }),
          "invalid_operation",
        ],
        [
          "whitespace id",
          () => tasks.update("   ", { title: "x" }),
          "invalid_operation",
        ],
        [
          "non-string id",
          () => tasks.update(123 as never, { title: "x" }),
          "invalid_operation",
        ],
        [
          "null patch",
          () => tasks.update(valid.id, null as never),
          "invalid_operation",
        ],
        [
          "undefined patch",
          () => tasks.update(valid.id, undefined as never),
          "invalid_operation",
        ],
        [
          "unknown status",
          () => tasks.update(valid.id, { status: "bogus" as never }),
          "invalid_status",
        ],
        [
          "non-string status",
          () => tasks.update(valid.id, { status: 99 as never }),
          "invalid_status",
        ],
        [
          "empty parentId",
          () => tasks.update(valid.id, { parentId: "" }),
          "invalid_operation",
        ],
        [
          "non-string parentId",
          () => tasks.update(valid.id, { parentId: 123 as never }),
          "invalid_operation",
        ],
        [
          "move undefined parentId",
          () => tasks.move(valid.id, undefined as never),
          "invalid_operation",
        ],
        [
          "null expectedRevision",
          () => tasks.update(valid.id, { expectedRevision: null as never }),
          "invalid_operation",
        ],
        [
          "non-positive expectedRevision",
          () => tasks.update(valid.id, { expectedRevision: 0 }),
          "invalid_operation",
        ],
        [
          "non-numeric expectedRevision",
          () => tasks.update(valid.id, { expectedRevision: "1" as never }),
          "invalid_operation",
        ],
        [
          "non-boolean requireReady",
          () => tasks.update(valid.id, { requireReady: "yes" as never }),
          "invalid_operation",
        ],
        [
          "non-object dependsOn",
          () => tasks.update(valid.id, { dependsOn: "bad" as never }),
          "invalid_operation",
        ],
        [
          "empty dependsOn.add",
          () => tasks.update(valid.id, { dependsOn: { add: [""] } }),
          "invalid_operation",
        ],
        [
          "non-string dependsOn.remove",
          () =>
            tasks.update(valid.id, { dependsOn: { remove: [123 as never] } }),
          "invalid_operation",
        ],
        [
          "non-string title",
          () => tasks.update(valid.id, { title: 123 as never }),
          "invalid_operation",
        ],
        [
          "non-string description",
          () => tasks.update(valid.id, { description: 123 as never }),
          "invalid_operation",
        ],
        [
          "non-string tag",
          () => tasks.update(valid.id, { tags: [123 as never] }),
          "invalid_operation",
        ],
        ["delete empty id", () => tasks.delete(""), "invalid_operation"],
        [
          "delete non-string id",
          () => tasks.delete(123 as never),
          "invalid_operation",
        ],
        [
          "delete null expectedRevision",
          () => tasks.delete(valid.id, { expectedRevision: null as never }),
          "invalid_operation",
        ],
      ];
      for (const [label, run, code] of invalidUpdates) {
        await expect(run(), `update ${label}`).rejects.toMatchObject({ code });
      }

      expect(
        await tasks.list(),
        "store untouched after invalid inputs"
      ).toMatchObject({
        items: [valid],
      });
    });
  }
);
