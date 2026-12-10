import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DatabaseActivityStore } from "~/database/activities";
import { initializeDatabase } from "~/database/open";
import { marblesMonitorStates } from "~/database/tables";
import { stateDatabase } from "~/layout";
import { otherWorkspaces } from "~/workspace/others";
import { seedWorkspace } from "./helpers/registry";
import { seedRuns, seedSchedules } from "./helpers/stored-runs";
import { temporaryDirectory } from "./helpers/temporary";

const SEEN = "2026-11-01T00:00:00.000Z";

async function machine() {
  const state = temporaryDirectory("marbles-others-");
  for (const id of ["ws1", "ws2"]) {
    await seedWorkspace(state, {
      config: null,
      firstSeen: SEEN,
      hosted: false,
      id,
      lastSeen: SEEN,
      root: `/repo/${id === "ws1" ? "one" : "two"}`,
    });
  }
  await seedRuns(state, "ws1", [
    { createdAt: 1, id: "rn-own", owner: null, status: "complete" },
  ]);
  await seedRuns(state, "ws2", [
    { createdAt: 2, id: "rn-two", owner: null, status: "failed" },
    { createdAt: 3, id: "rn-newer", owner: null, status: "complete" },
  ]);
  await seedSchedules(state, "ws2", [
    {
      key: "watch",
      kind: "monitor",
      label: "watch docs",
      last: { outcome: "complete", settledAt: SEEN },
      nextDue: "2026-11-01T01:00:00.000Z",
      owner: null,
    },
  ]);
  return state;
}

describe("other workspaces on the dashboard", () => {
  it("lists another workspace's runs and triggers, each carrying its owner", async () => {
    const state = await machine();
    const opened = await initializeDatabase(stateDatabase(state));
    try {
      const { database } = opened;
      await database.insert(marblesMonitorStates).values({
        key: "watch",
        observed: {},
        pending: { input: null, workflow: "refresh" },
        scope: "ws2",
      });
      const ws2Activities = new DatabaseActivityStore({
        database,
        scope: "ws2",
      });
      await ws2Activities.put("act-task", {
        event: {
          actions: ["stop"],
          agentId: "writer",
          command: "bun run build",
          harness: "claude-code",
          id: "act-task",
          kind: "task",
          lifetime: "session",
          revision: 1,
          sessionId: "session-2",
          startedAt: 1_700_000_000_000,
          status: "running",
          stop: { available: true },
          title: "Build docs",
        },
        source: { definition: "guides", path: ["guides"], runId: "rn-newer" },
      });
      await ws2Activities.put("act-schedule", {
        event: {
          actions: [],
          agentId: "writer",
          harness: "claude-code",
          id: "act-schedule",
          kind: "schedule",
          lifetime: "sandbox",
          prompt: "Check docs drift",
          revision: 1,
          schedule: "*/15 * * * *",
          sessionId: "session-2",
          status: "waiting",
          stop: {
            available: false,
            reason:
              "Claude Code native schedules cannot be stopped from Marbles.",
          },
          title: "Docs drift check",
        },
        source: { definition: "guides", path: ["guides"], runId: "rn-newer" },
      });
      const read = otherWorkspaces({ database, workspace: "ws1" });
      const { runs, triggers } = await read(Date.now());
      expect(runs.map((run) => run.id)).toEqual(["rn-newer", "rn-two"]);
      expect(runs[0]).toMatchObject({
        activities: expect.arrayContaining([
          expect.objectContaining({
            actions: [],
            command: "bun run build",
            id: "act-task",
            startedAt: 1_700_000_000_000,
            status: "running",
            stop: {
              available: false,
              reason: "Switch to this workspace to control its activities.",
            },
            title: "Build docs",
          }),
          expect.objectContaining({
            actions: [],
            id: "act-schedule",
            prompt: "Check docs drift",
            schedule: "*/15 * * * *",
            status: "waiting",
            stop: {
              available: false,
              reason:
                "Claude Code native schedules cannot be stopped from Marbles.",
            },
            title: "Docs drift check",
          }),
        ]),
        definitionId: "guides",
        name: "guides · two",
        workspace: { id: "ws2", name: "two" },
      });
      expect(runs[1]).toMatchObject({ status: "failed" });
      expect(triggers).toEqual([
        expect.objectContaining({
          description: "monitor in two · a launch of refresh waits",
          id: "watch",
          kind: "monitor",
          name: "watch docs · two",
          status: "watching",
          targetId: "refresh",
          workspace: { id: "ws2", name: "two" },
        }),
      ]);
      const fromTwo = await otherWorkspaces({
        database,
        workspace: "ws2",
      })(Date.now());
      expect(fromTwo.runs.map((run) => run.id)).toEqual(["rn-own"]);
      expect(fromTwo.triggers).toEqual([]);
    } finally {
      opened.close();
    }
  });

  it("caps the runs it lists per workspace", async () => {
    const state = await machine();
    await seedRuns(
      state,
      "ws2",
      Array.from({ length: 120 }, (_, index) => ({
        createdAt: 100 + index,
        id: `rn-newer-${String(index)}`,
        owner: null,
        status: "complete" as const,
      }))
    );
    const opened = await initializeDatabase(stateDatabase(state));
    try {
      const { runs } = await otherWorkspaces({
        database: opened.database,
        workspace: "ws1",
      })(Date.now());
      expect(runs).toHaveLength(100);
    } finally {
      opened.close();
    }
  });

  it("shows a monitor whose launch waits before any of its runs ended, as a monitor", async () => {
    const state = await machine();
    await seedSchedules(state, "ws2", [{ key: "first", kind: "monitor" }]);
    const opened = await initializeDatabase(stateDatabase(state));
    try {
      const { database } = opened;
      await database.insert(marblesMonitorStates).values({
        key: "first",
        observed: {},
        pending: { input: null, workflow: "refresh" },
        scope: "ws2",
      });
      const { triggers } = await otherWorkspaces({
        database,
        workspace: "ws1",
      })(Date.now());
      expect(triggers.find((trigger) => trigger.id === "first")).toMatchObject({
        description: "monitor in two · a launch of refresh waits",
        kind: "monitor",
        name: "first · two",
        status: "watching",
        targetId: "refresh",
      });
    } finally {
      opened.close();
    }
  });

  it("excludes runs and triggers from workspaces whose state directory links outside the state root", async () => {
    const state = await machine();
    const outside = temporaryDirectory("marbles-others-outside-");
    await seedWorkspace(state, {
      config: null,
      firstSeen: SEEN,
      hosted: false,
      id: "ws-linked",
      lastSeen: SEEN,
      root: "/repo/linked",
    });
    await seedRuns(state, "ws-linked", [
      { createdAt: 10, id: "rn-linked", owner: null, status: "complete" },
    ]);
    await seedSchedules(state, "ws-linked", [
      { key: "linked-watch", kind: "monitor", label: "linked docs" },
    ]);
    symlinkSync(outside, join(state, "ws-linked"));
    const opened = await initializeDatabase(stateDatabase(state));
    try {
      const { runs, triggers } = await otherWorkspaces({
        database: opened.database,
        state,
        workspace: "ws1",
      })(Date.now());
      expect(runs.map((run) => run.id)).toEqual(["rn-newer", "rn-two"]);
      expect(triggers.map((trigger) => trigger.id)).toEqual(["watch"]);
    } finally {
      opened.close();
    }
  });
});
