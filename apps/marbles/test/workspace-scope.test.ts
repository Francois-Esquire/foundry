import { gc, sleep } from "bun";
import { describe, expect, it } from "vitest";
import { step } from "~/authoring/builder";
import { Catalog } from "~/authoring/catalog";
import { type Current, current } from "~/lib/runs/scope";
import {
  type DashboardSnapshot,
  resolveSelection,
  runSelection,
  selectionKey,
  triggerSelection,
} from "../src/tui/state/dashboard-model";
import { scopedRuns } from "../src/tui/state/dashboard-tree";
import { showsOthers, workspaceScoped } from "../src/tui/state/workspace-scope";
import { dashboardSnapshot } from "../stories/fixtures/snapshot";

const [first] = dashboardSnapshot.runs;
const [trigger] = dashboardSnapshot.triggers;
if (first === undefined || trigger === undefined) {
  throw new Error("the preview snapshot has a run and a trigger");
}
const docs = { id: "ws-docs", name: "docs" };
const snapshot: DashboardSnapshot = {
  ...dashboardSnapshot,
  runs: [
    ...dashboardSnapshot.runs,
    { ...first, id: "elsewhere", workspace: docs },
  ],
  triggers: [
    ...dashboardSnapshot.triggers,
    { ...trigger, id: "ws-docs:watch", workspace: docs },
  ],
};

describe("the dashboard's workspace scope", () => {
  it("shows this workspace's own runs and triggers, and every workspace's when asked", () => {
    const here = workspaceScoped(snapshot, false);
    expect(here.runs).toEqual(dashboardSnapshot.runs);
    expect(here.triggers).toEqual(dashboardSnapshot.triggers);
    expect(workspaceScoped(snapshot, true)).toBe(snapshot);
    expect(showsOthers(snapshot)).toBe(true);
    expect(showsOthers(dashboardSnapshot)).toBe(false);
  });

  it("distinguishes runs and triggers with the same IDs across workspaces", () => {
    const id = "recent:99";
    const mine = { ...first, id, status: "complete" as const, triggerId: id };
    const theirs = {
      ...first,
      id,
      status: "failed" as const,
      triggerId: id,
      workspace: docs,
    };
    const sharedTrigger: DashboardSnapshot = {
      ...dashboardSnapshot,
      runs: [mine, theirs],
      triggers: [
        { ...trigger, id },
        { ...trigger, id, workspace: docs },
      ],
    };
    const resolvedMine = resolveSelection(sharedTrigger, runSelection(mine));
    const resolvedTheirs = resolveSelection(
      sharedTrigger,
      runSelection(theirs)
    );
    expect(resolvedMine).toMatchObject({ run: { status: "complete" } });
    expect(resolvedTheirs).toMatchObject({ run: { status: "failed" } });
    expect(selectionKey(runSelection(mine))).not.toBe(
      selectionKey(runSelection(theirs))
    );
    expect(selectionKey({ id, kind: "run" })).toBe(
      selectionKey(runSelection(mine))
    );
    expect(selectionKey({ id, kind: "run", workspace: docs.id })).toBe(
      selectionKey(runSelection(theirs))
    );
    expect(
      resolveSelection(
        workspaceScoped(sharedTrigger, false),
        runSelection(theirs)
      )
    ).toMatchObject({ kind: "gone" });
    const [own, other] = sharedTrigger.triggers;
    if (own === undefined || other === undefined) {
      throw new Error("two triggers");
    }
    expect(
      resolveSelection(sharedTrigger, triggerSelection(other))
    ).toMatchObject({
      trigger: { workspace: docs },
    });
    expect(
      scopedRuns(sharedTrigger, triggerSelection(own)).map((run) => run.status)
    ).toEqual(["complete"]);
    expect(
      scopedRuns(sharedTrigger, triggerSelection(other)).map(
        (run) => run.status
      )
    ).toEqual(["failed"]);
  });
});

describe("scope retention", () => {
  async function collect(frames: readonly WeakRef<object>[]): Promise<void> {
    for (let pass = 0; pass < 100; pass += 1) {
      await sleep(10);
      gc(true);
      if (frames.every((frame) => frame.deref() === undefined)) {
        return;
      }
    }
  }

  function definitionsInRuns() {
    const frames: WeakRef<object>[] = [];
    const definitions: ReturnType<ReturnType<typeof step>["do"]>[] = [];
    for (let i = 0; i < 200; i += 1) {
      const frame = { bytes: new Uint8Array(10_000), i };
      frames.push(new WeakRef(frame));
      const store = {
        bindings: {
          context: { cwd: "/", environment: {}, workspaceId: "retention" },
        },
        frame,
      } as unknown as Current;
      definitions.push(
        current.run(store, () => step(`made-${String(i)}`).do(() => i))
      );
    }
    return { collected: Catalog.collect(definitions), frames };
  }

  it("keeps a definition made in a run answerable to its workspace without keeping the run", async () => {
    const { collected, frames } = definitionsInRuns();
    await collect(frames);
    expect(collected.definitions.size).toBe(200);
    expect(frames.filter((frame) => frame.deref() !== undefined)).toHaveLength(
      0
    );
  });
});
