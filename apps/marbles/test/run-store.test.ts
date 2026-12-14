import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Job, Run } from "@foundry/queue";
import { afterEach, describe, expect, it } from "vitest";
import { initializeDatabase } from "~/database/open";
import { DatabaseRunStore } from "~/database/runs";
import { stateDatabase } from "~/layout";
import { linksOf } from "~/lib/executions/record";
import { readRun, runStoreEffect } from "~/lib/runs/records";
import type { RecordedScope } from "~/lib/runs/scope";
import { MemoryRunStore, openRunStore, type RunStore } from "~/lib/runs/store";
import { NotStorableError } from "~/state/json";
import { putRun } from "./helpers/queue-runs";
import { testMachine } from "./helpers/records";

interface RunStoreFixture {
  close(): Promise<void>;
  store(): RunStore;
}

const SCOPE: RecordedScope = {
  ledger: { "flow|agents.session|0": { id: "s-1" } },
  literals: { flow: { n: 1 } },
  session: { id: "run-session" },
};

function describeRunStore(
  name: string,
  open: () => Promise<RunStoreFixture>,
  { shared }: { readonly shared: boolean }
): void {
  describe(name, () => {
    let fixture: RunStoreFixture | undefined;
    const made: RunStore[] = [];
    const store = async () => {
      fixture ??= await open();
      const runs = fixture.store();
      made.push(runs);
      return runs;
    };

    afterEach(async () => {
      for (const runs of made.splice(0)) {
        await runs.close().catch(() => undefined);
      }
      await fixture?.close();
      fixture = undefined;
    });

    it("files what a Run's scope recorded in the commit that puts it, and only for Runs it records", async () => {
      const runs = await store();
      const workflows = await openRunStore(runs, (runId) =>
        runId === "rn-held" ? SCOPE : undefined
      );
      await putRun(workflows, "rn-held");
      await putRun(workflows, "rn-other");

      expect(await runs.recorded("rn-held")).toEqual({
        ledger: SCOPE.ledger,
        literals: SCOPE.literals,
        session: "run-session",
      });
      expect(await runs.recorded("rn-other")).toEqual({ ledger: {} });
      expect(await runs.recorded("rn-unknown")).toEqual({ ledger: {} });
    });

    it("gives back a recording its caller can change without changing what is kept", async () => {
      const runs = await store();
      const workflows = await openRunStore(runs, () => SCOPE);
      await putRun(workflows, "rn-1");

      const first = await runs.recorded("rn-1");
      (first.ledger["flow|agents.session|0"] as { id: string }).id = "changed";
      (first.literals?.flow as Record<string, unknown>).n = 2;

      expect(await runs.recorded("rn-1")).toEqual({
        ledger: SCOPE.ledger,
        literals: SCOPE.literals,
        session: "run-session",
      });
    });

    it("keeps nothing of a commit that fails as it is filed", async () => {
      const runs = await store();
      const workflows = await openRunStore(runs, (runId) =>
        runId === "rn-2" ? { ...SCOPE, ledger: { cost: Number.NaN } } : SCOPE
      );
      await putRun(workflows, "rn-1");
      await expect(putRun(workflows, "rn-2")).rejects.toThrow(NotStorableError);
      expect(await readRun(workflows, "rn-2")).toBeNull();
      expect(await runs.recorded("rn-2")).toEqual({ ledger: {} });
      expect((await runs.recorded("rn-1")).session).toBe("run-session");
    });

    it("refuses, whole, a commit whose recording JSON would not give back as it is", async () => {
      for (const [ledger, literals] of [
        [{ cost: Number.NaN }, {}],
        [{ at: new Date(0) }, {}],
        [{}, { flow: { list: [1, undefined] } }],
        [{}, { flow: { n: Number.POSITIVE_INFINITY } }],
      ] as const) {
        const runs = await store();
        const workflows = await openRunStore(runs, () => ({
          ledger: ledger as Record<string, unknown>,
          literals: literals as Record<string, Record<string, unknown>>,
          session: { id: "run-session" },
        }));
        await expect(putRun(workflows, "rn-1")).rejects.toThrow(
          NotStorableError
        );
        expect(await readRun(workflows, "rn-1")).toBeNull();
        expect(await runs.recorded("rn-1")).toEqual({ ledger: {} });
      }
    });

    it("keeps a recording in the form JSON gives back: -0 as 0, a property holding undefined left out", async () => {
      const runs = await store();
      const workflows = await openRunStore(runs, () => ({
        ledger: { entry: { n: -0 } },
        literals: { flow: { n: -0, optional: undefined } },
        session: { id: "run-session" },
      }));
      await putRun(workflows, "rn-1");
      const recorded = await runs.recorded("rn-1");
      expect(recorded).toEqual({
        ledger: { entry: { n: 0 } },
        literals: { flow: { n: 0 } },
        session: "run-session",
      });
      expect(Object.is(recorded.literals?.flow?.n, 0)).toBe(true);
      expect(Object.hasOwn(recorded.literals?.flow ?? {}, "optional")).toBe(
        false
      );
    });

    it("removes a Run and what was recorded beside it in one write", async () => {
      const runs = await store();
      const workflows = await openRunStore(runs, () => SCOPE);
      await putRun(workflows, "rn-1", "complete");
      await putRun(workflows, "rn-2", "complete");

      await runStoreEffect(
        workflows.commit({ deleteJobs: ["jb-rn-1"], deleteRuns: ["rn-1"] })
      );

      expect(await readRun(workflows, "rn-1")).toBeNull();
      expect(await readRun(workflows, "rn-2")).not.toBeNull();
      expect(await runs.recorded("rn-1")).toEqual({ ledger: {} });
      expect((await runs.recorded("rn-2")).session).toBe("run-session");
    });

    it("refuses every call once closed, the workflow records' too", async () => {
      const runs = await store();
      const workflows = await openRunStore(runs, () => undefined);
      await runs.close();
      await expect(runs.recorded("rn-1")).rejects.toThrow();
      if (runs.durable) {
        await expect(readRun(workflows, "rn-1")).rejects.toThrow();
      }
    });

    it("waits, closing, for a call already under way", async () => {
      const runs = await store();
      const workflows = await openRunStore(runs, () => SCOPE);
      let landed = false;
      const putting = putRun(workflows, "rn-1").then(() => {
        landed = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      await runs.close();
      expect(landed).toBe(true);
      await putting;
      if (shared) {
        const next = await store();
        expect((await next.recorded("rn-1")).session).toBe("run-session");
      }
    });
  });
}

describeRunStore(
  "MemoryRunStore",
  () =>
    Promise.resolve({
      close: () => Promise.resolve(),
      store: () => new MemoryRunStore(),
    }),
  { shared: false }
);

describeRunStore(
  "DatabaseRunStore",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "marbles-run-store-"));
    const opened = await initializeDatabase(stateDatabase(root));
    return {
      close() {
        opened.close();
        rmSync(root, { force: true, recursive: true });
        return Promise.resolve();
      },
      store: () =>
        new DatabaseRunStore({ database: opened.database, scope: "ws" }),
    };
  },
  { shared: true }
);

it("refuses a run ID already used by another workspace in the same database", async () => {
  const machine = await testMachine();
  try {
    const queues = await Promise.all(
      ["a", "b"].map((scope) =>
        new DatabaseRunStore({
          database: machine.database.database,
          scope,
        }).open(() => undefined)
      )
    );
    const outcomes = await Promise.allSettled(
      queues.map((queue) => putRun(queue, "rn-shared"))
    );
    expect(
      outcomes.filter(({ status }) => status === "fulfilled")
    ).toHaveLength(1);
    expect(outcomes).toContainEqual({
      reason: expect.any(Error),
      status: "rejected",
    });
    const stored = await Promise.all(
      queues.map((queue) => readRun(queue, "rn-shared"))
    );
    expect(stored.filter(Boolean)).toHaveLength(1);
  } finally {
    machine.close();
  }
});

it("records RUNS events for a workflow's runs and none for a host task's", async () => {
  const machine = await testMachine();
  try {
    const state = machine.workspace();
    const scope = basename(state);
    const records = machine.records(state);
    await records.claimDelivery();
    await records.deliveries.syncObservers(
      [{ name: "runs-watch", source: "runs", types: null }],
      Date.now()
    );
    const { changes } = records;
    const store = await new DatabaseRunStore({
      changes,
      database: machine.database.database,
      scope,
    }).open(() => undefined);
    for (const [id, kind] of [
      ["rn-task", "task"],
      ["rn-flow", "workflow"],
    ] as const) {
      const job: Job = {
        createdAt: 1,
        handler: { name: kind },
        id: `jb-${id}`,
        input: null,
        links: linksOf({ kind }),
        policy: {},
        pool: "marbles",
        state: { kind: "pending" },
      };
      const run: Run = {
        attempt: 1,
        id,
        jobId: job.id,
        pool: "marbles",
        revision: 0,
        state: { availableAt: 1, kind: "queued", queuedAt: 1 },
      };
      await runStoreEffect(
        store.commit({
          events: [
            { at: 1, id: `ev-${id}-job`, job, type: "job.submitted" },
            { at: 1, id: `ev-${id}-run`, run, type: "run.queued" },
          ],
          jobs: [job],
          runs: [run],
        })
      );
    }
    const logged = await machine.deliveries(state, "runs");
    expect(
      logged.map(
        (delivery) => (delivery.event.data as { readonly runId?: string }).runId
      )
    ).toEqual(["rn-flow"]);
    await records.close();
  } finally {
    machine.close();
  }
});
