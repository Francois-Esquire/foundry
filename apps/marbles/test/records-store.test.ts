import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Task,
  TaskConflictError,
  type TaskEvent,
  type TaskStore,
  type TaskStoreWrite,
  Tasks,
  taskId,
} from "@foundry/tasks";
import { MemoryTaskStore } from "@foundry/tasks/store/memory";
import { describeTaskStore } from "@foundry/tasks/testing";
import { afterAll, describe, expect, it } from "vitest";
import { openWorkspaceRecords } from "~/database/managed";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import type { WorkspaceRecords } from "~/lib/events/records";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import type { DomainEvent } from "~/lib/events/source";
import type { TestMachine } from "./helpers/records";
import { testMachine } from "./helpers/records";

const opened: WorkspaceRecords[] = [];
const machines: TestMachine[] = [];

afterAll(async () => {
  await Promise.all(opened.splice(0).map((records) => records.close()));
  for (const machine of machines.splice(0)) {
    machine.close();
  }
});

function perScope(
  make: (scope: string) => WorkspaceRecords
): (scope: string) => WorkspaceRecords {
  const records = new Map<string, WorkspaceRecords>();
  return (scope) => {
    let found = records.get(scope);
    if (found === undefined) {
      found = make(scope);
      records.set(scope, found);
      opened.push(found);
    }
    return found;
  };
}

const KINDS: readonly {
  readonly name: string;
  readonly open: () => Promise<(scope: string) => WorkspaceRecords>;
}[] = [
  {
    name: "MemoryWorkspaceRecords",
    open: () => {
      const store = new MemoryTaskStore();
      return Promise.resolve(
        perScope((scope) => new MemoryWorkspaceRecords({ scope, store }))
      );
    },
  },
  {
    name: "DatabaseWorkspaceRecords",
    async open() {
      const machine = await testMachine();
      machines.push(machine);
      return perScope(
        (scope) =>
          new DatabaseWorkspaceRecords({
            database: machine.database.database,
            scope,
          })
      );
    },
  },
  {
    name: "openWorkspaceRecords",
    open() {
      const state = mkdtempSync(join(tmpdir(), "marbles-managed-"));
      return Promise.resolve(
        perScope((workspaceId) =>
          openWorkspaceRecords({ marblesDir: state, workspaceId })
        )
      );
    },
  },
];

for (const kind of KINDS) {
  describeTaskStore(kind.name, async () => {
    const records = await kind.open();
    return (scope): TaskStore => records(scope).taskStore;
  });
}

function creating(title: string): TaskStoreWrite & { events: TaskEvent[] } {
  const at = 1_794_614_400_000;
  const task: Task = {
    createdAt: at,
    depth: 0,
    description: null,
    id: taskId("tk-00000001"),
    metadata: {},
    parentId: null,
    path: "000001",
    revision: 1,
    scope: "ws",
    settledAt: null,
    status: "open",
    tags: [],
    title,
    updatedAt: at,
  };
  return {
    events: [
      {
        at: new Date(task.createdAt).toISOString(),
        dependencies: { added: [], removed: [] },
        id: `event-${task.id}`,
        tasks: [
          {
            id: task.id,
            kind: "created" as const,
            revision: task.revision,
            status: task.status,
          },
        ],
        type: "tasks.changed",
      },
    ],
    putTasks: [task],
  };
}

function tamper(write: TaskStoreWrite & { events: TaskEvent[] }): void {
  const [task] = write.putTasks ?? [];
  if (task !== undefined) {
    (task as { title: string }).title = "Changed";
  }
  const [delta] = write.events[0]?.tasks ?? [];
  if (delta) {
    Object.assign(delta, { id: "changed" });
  }
}

async function observeTasks(records: WorkspaceRecords): Promise<void> {
  await records.claimDelivery();
  await records.deliveries.syncObservers(
    [{ name: "probe", source: "tasks", types: null }],
    Date.now()
  );
}

async function drainTaskEvents(
  records: WorkspaceRecords
): Promise<DomainEvent<TaskEvent>[]> {
  const seen: DomainEvent<TaskEvent>[] = [];
  for (;;) {
    const claimed = await records.deliveries.claimNext(
      { name: "probe", source: "tasks" },
      Date.now()
    );
    if (claimed.kind !== "claimed") {
      return seen;
    }
    seen.push(claimed.event as DomainEvent<TaskEvent>);
    await records.deliveries.recordOutcome(
      { name: "probe", source: "tasks" },
      { id: claimed.id, scope: claimed.scope },
      { kind: "succeeded" },
      Date.now()
    );
  }
}

async function kept(records: WorkspaceRecords) {
  const tasks = await records.taskStore.list();
  const events = await drainTaskEvents(records);
  return {
    changes: events.map((event) => event.data.tasks[0]?.id),
    tasks: tasks.map((task) => task.title),
  };
}

const AS_CALLED = { changes: ["tk-00000001"], tasks: ["Kept"] };

describe("records own a write from the call", () => {
  for (const kind of KINDS) {
    describe(kind.name, () => {
      it("keeps the write as called though the caller changes it at once", async () => {
        const records = (await kind.open())("ws");
        await observeTasks(records);
        const write = creating("Kept");
        const committed = records.taskStore.commit(write);
        tamper(write);
        await committed;
        expect(await kept(records)).toEqual(AS_CALLED);
      });

      it("keeps the write as called though it waits behind a transaction", async () => {
        const records = (await kind.open())("ws");
        await observeTasks(records);
        const { transaction } = records.taskStore;
        if (transaction === undefined) {
          throw new Error("the store offers no transaction");
        }
        let release: () => void = () => undefined;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        let entered: () => void = () => undefined;
        const inside = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const holding = transaction(async () => {
          entered();
          await held;
        });
        await inside;
        const write = creating("Kept");
        const committed = records.taskStore.commit(write);
        tamper(write);
        release();
        await holding;
        await committed;
        expect(await kept(records)).toEqual(AS_CALLED);
      });

      it("keeps a write through a transaction's view as called", async () => {
        const records = (await kind.open())("ws");
        await observeTasks(records);
        const { transaction } = records.taskStore;
        if (transaction === undefined) {
          throw new Error("the store offers no transaction");
        }
        await transaction(async (view) => {
          const write = creating("Kept");
          const committed = view.commit(write);
          tamper(write);
          await committed;
        });
        expect(await kept(records)).toEqual(AS_CALLED);
      });
    });
  }
});

describe("MemoryWorkspaceRecords scope validation", () => {
  it.each(["", "\u0000", "\uD800"])(
    "rejects invalid scope %j with RangeError",
    (scope) => {
      expect(() => new MemoryWorkspaceRecords({ scope })).toThrow(RangeError);
    }
  );
});

describe("cross-workspace task changes record events in the task's workspace", () => {
  for (const kind of KINDS) {
    it(`routes cross-workspace updates, dependency changes, deletes, and mixed batches on ${kind.name}`, async () => {
      const open = await kind.open();
      const recordsB = open("ws-b");
      const recordsC = open("ws-c");
      const tasksB = new Tasks({ store: recordsB.taskStore });
      const tasksC = new Tasks({ store: recordsC.taskStore });

      const firstC = await tasksC.create({ id: "c-1", title: "C one" });
      const secondC = await tasksC.create({ id: "c-2", title: "C two" });
      const taskB = await tasksB.create({ id: "b-1", title: "B one" });

      expect(await tasksB.get(firstC.id), "get from B sees C task").toEqual(
        firstC
      );
      expect(
        (await tasksB.list()).items.map((t) => t.id),
        "list in B stays scoped to B"
      ).toEqual(["b-1"]);
      await expect(
        tasksB.create({ id: firstC.id, title: "Dup" }),
        "duplicate id across workspaces rejected"
      ).rejects.toBeInstanceOf(TaskConflictError);

      await observeTasks(recordsB);
      await observeTasks(recordsC);

      const updated = await tasksB.update(firstC.id, {
        status: "active",
        title: "C one from B",
      });
      expect(updated.scope, "updated task keeps C scope").toBe("ws-c");
      await tasksB.addDependency(secondC.id, firstC.id);
      await tasksB.removeDependency(secondC.id, firstC.id);
      await tasksB.delete(secondC.id);

      expect(
        await drainTaskEvents(recordsB),
        "B received no events for C changes"
      ).toEqual([]);
      const cChanges = await drainTaskEvents(recordsC);
      expect(
        cChanges,
        "C received all four cross-workspace changes"
      ).toHaveLength(4);
      const cEvents = cChanges.map((event) => event.data);
      expect(cEvents[0]?.tasks[0], "update recorded in C").toMatchObject({
        changed: ["title", "status"],
        id: firstC.id,
        kind: "updated",
      });
      expect(
        cEvents[1]?.dependencies.added,
        "dependency add recorded in C"
      ).toEqual([{ dependsOnId: firstC.id, taskId: secondC.id }]);
      expect(
        cEvents[2]?.dependencies.removed,
        "dependency remove recorded in C"
      ).toEqual([{ dependsOnId: firstC.id, taskId: secondC.id }]);
      expect(cEvents[3]?.tasks[0]?.kind, "delete recorded in C").toBe(
        "deleted"
      );

      await expect(
        tasksB.update([
          { id: taskB.id, title: "B batch" },
          { id: firstC.id, title: "C batch" },
        ]),
        "multi-scope batch rejected"
      ).rejects.toMatchObject({ code: "invalid_operation" });
      expect(
        await drainTaskEvents(recordsB),
        "rejected batch records nothing in B"
      ).toEqual([]);
      expect(
        await drainTaskEvents(recordsC),
        "rejected batch records nothing in C"
      ).toEqual([]);
    });
  }
});
