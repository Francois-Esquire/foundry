import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Task,
  TaskEvent,
  TaskStore,
  TaskStoreWrite,
} from "@foundry/tasks";
import { taskId } from "@foundry/tasks";
import { describeTaskStore } from "@foundry/tasks/testing/store";
import { afterAll, describe, expect, it } from "vitest";
import { openWorkspaceRecords } from "~/database/managed";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import type { WorkspaceRecords } from "~/lib/events/records";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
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
    open: () => Promise.resolve(perScope(() => new MemoryWorkspaceRecords())),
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
            liveness: NODE_OWNER_LIVENESS,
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
        perScope((workspaceId) => openWorkspaceRecords({ state, workspaceId }))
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
        tasks: [{ after: structuredClone(task), before: null, id: task.id }],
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
  if (delta?.after) {
    (delta.after as { title: string }).title = "Changed";
  }
}

async function kept(records: WorkspaceRecords) {
  const tasks = await records.taskStore.list();
  const changes = await records.log.read({ after: 0, source: "tasks" });
  return {
    changes: changes.map(
      (change) => (change.fact as TaskEvent).tasks[0]?.after?.title
    ),
    tasks: tasks.map((task) => task.title),
  };
}

const AS_CALLED = { changes: ["Kept"], tasks: ["Kept"] };

describe("records own a write from the call", () => {
  for (const kind of KINDS) {
    describe(kind.name, () => {
      it("keeps the write as called though the caller changes it at once", async () => {
        const records = (await kind.open())("ws");
        const write = creating("Kept");
        const committed = records.taskStore.commit(write);
        tamper(write);
        await committed;
        expect(await kept(records)).toEqual(AS_CALLED);
      });

      it("keeps the write as called though it waits behind a transaction", async () => {
        const records = (await kind.open())("ws");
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
