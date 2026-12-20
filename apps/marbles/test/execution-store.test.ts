import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseExecutionStore } from "~/database/executions";
import { initializeDatabase } from "~/database/open";
import { stateDatabase } from "~/layout";
import {
  type ExecutionStore,
  MemoryExecutionStore,
} from "~/lib/executions/store";

interface ExecutionStoreFixture {
  close(): Promise<void>;
  store(): ExecutionStore;
}

const AT = "2026-11-01T09:00:01.000Z";
const LATER = "2026-11-01T09:00:09.000Z";

function describeExecutionStore(
  name: string,
  open: () => Promise<ExecutionStoreFixture>
): void {
  describe(name, () => {
    let fixture: ExecutionStoreFixture | undefined;
    const made: ExecutionStore[] = [];
    const store = async () => {
      fixture ??= await open();
      const executions = fixture.store();
      made.push(executions);
      return executions;
    };

    afterEach(async () => {
      for (const executions of made.splice(0)) {
        await executions.close().catch(() => undefined);
      }
      await fixture?.close();
      fixture = undefined;
    });

    it("records removals in the retention gaps it holds", async () => {
      const executions = await store();
      const removal = { scope: "save", through: AT };
      expect(await executions.remove(["rn-a"], [removal], LATER)).toMatchObject(
        [{ removed: 1, scope: "save" }]
      );
      await executions.remove(
        ["rn-b"],
        [{ scope: "save", through: LATER }],
        LATER
      );
      expect(await executions.gaps()).toEqual([
        { removed: 2, scope: "save", through: LATER, updatedAt: LATER },
      ]);
    });

    it("refuses every call once closed", async () => {
      const executions = await store();
      await executions.close();
      await expect(executions.gaps()).rejects.toThrow("closed");
    });
  });
}

describeExecutionStore("MemoryExecutionStore", () =>
  Promise.resolve({
    close: () => Promise.resolve(),
    store: () => new MemoryExecutionStore(),
  })
);

async function database() {
  const root = mkdtempSync(join(tmpdir(), "marbles-execution-store-"));
  const opened = await initializeDatabase(stateDatabase(root));
  return {
    close() {
      opened.close();
      rmSync(root, { force: true, recursive: true });
      return Promise.resolve();
    },
    store: (scope = "ws") =>
      new DatabaseExecutionStore({ database: opened.database, scope }),
  };
}

describeExecutionStore("DatabaseExecutionStore", database);

it("keeps one workspace's gaps apart from another's", async () => {
  const opened = await database();
  try {
    const one = opened.store("one");
    const other = opened.store("other");
    const at = "2026-11-01T09:00:00.000Z";
    await one.remove([], [{ scope: "save", through: at }], at);
    expect(await other.gaps()).toEqual([]);
    expect(await one.gaps()).toEqual([
      { removed: 1, scope: "save", through: at, updatedAt: at },
    ]);
  } finally {
    await opened.close();
  }
});
