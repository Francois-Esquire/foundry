import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { Sessions } from "@foundry/agents/session";
import { Tasks } from "@foundry/tasks";
import { describe, expect, it } from "vitest";
import { workspaceLines } from "~/cli/format/status";
import { initializeDatabase } from "~/database/open";
import { DatabaseRecoveryLog } from "~/database/recoveries";
import { DatabaseSessionStore } from "~/database/sessions";
import { marblesMonitorStates } from "~/database/tables";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import { SOCKET_FILE, stateDatabase } from "~/layout";
import { Channel, socketTransport } from "~/process/channel";
import { claimProcess } from "~/process/instance";
import { DAEMON_METHODS } from "~/process/protocol";
import { startedAt } from "~/process/spawned";
import { readStatus } from "~/process/status";
import { writeJson } from "~/state/json";
import { seedWorkspace } from "./helpers/registry";
import { seedRuns, seedSchedules } from "./helpers/stored-runs";
import { temporaryDirectory } from "./helpers/temporary";

async function layout() {
  const state = temporaryDirectory("marbles-status-");
  const dir = join(state, "ws1");
  await seedWorkspace(state, {
    config: "/repo/one/marbles.config.ts",
    firstSeen: "2026-09-10T00:00:00.000Z",
    hosted: false,
    id: "ws1",
    lastSeen: "2026-09-10T01:00:00.000Z",
    root: "/repo/one",
  });
  const database = await initializeDatabase(stateDatabase(state));
  try {
    const sessions = new Sessions({
      store: new DatabaseSessionStore({
        database: database.database,
        scope: "ws1",
      }),
    });
    await sessions.createSession({ id: "s1" });
    await sessions.createSession({ id: "s2" });
  } finally {
    database.close();
  }
  await seedSchedules(state, "ws1", [
    {
      key: "guides",
      last: { outcome: "complete", settledAt: "2026-09-10T01:00:00.000Z" },
      nextDue: "2026-09-10T01:30:00.000Z",
      owner: null,
    },
  ]);
  writeJson(join(dir, "sessions", "s3.json"), {});
  return { dir, state };
}

describe("readStatus", () => {
  it("returns no workspaces for a missing or empty root, and creates nothing", async () => {
    const state = temporaryDirectory("marbles-status-");
    expect(await readStatus(join(state, "nope"))).toEqual({
      generations: [],
      process: null,
      root: join(state, "nope"),
      workspaces: [],
    });
    expect((await readStatus(state)).workspaces).toEqual([]);
    expect(existsSync(join(state, "nope"))).toBe(false);
    expect(existsSync(join(state, "marbles.db"))).toBe(false);
  });

  it("reads workspace, schedules, runs and sessions", async () => {
    const { state, dir } = await layout();
    await seedRuns(
      state,
      "ws1",
      Array.from({ length: 7 }, (_, i) => ({
        createdAt: i,
        id: `rn-${String(i)}`,
        owner: null,
        status: "complete" as const,
      }))
    );
    mkdirSync(join(state, "stray"));
    expect(dir).toBe(join(state, "ws1"));

    const [workspace, ...rest] = (await readStatus(state)).workspaces;
    expect(rest).toEqual([]);
    expect(workspace).toMatchObject({
      alive: false,
      config: "/repo/one/marbles.config.ts",
      id: "ws1",
      lastSeen: "2026-09-10T01:00:00.000Z",
      pid: null,
      root: "/repo/one",
      schedules: [
        {
          lastFinish: "2026-09-10T01:00:00.000Z",
          lastStatus: "complete",
          name: "guides",
          nextDue: "2026-09-10T01:30:00.000Z",
          running: null,
        },
      ],
      sessions: 2,
    });
    expect(workspace?.runs.total).toBe(7);
    expect(workspace?.runs.recent.map((r) => r.id)).toEqual([
      "rn-6",
      "rn-5",
      "rn-4",
      "rn-3",
      "rn-2",
    ]);
  });

  it("reads persisted observers, pending counts, and permanently failed deliveries", async () => {
    const { state } = await layout();
    const database = await initializeDatabase(stateDatabase(state));
    const failedAt = Date.parse("2026-09-10T02:00:00.000Z");
    try {
      const records = new DatabaseWorkspaceRecords({
        database: database.database,
        liveness: NODE_OWNER_LIVENESS,
        scope: "ws1",
      });
      expect(await records.claimDelivery()).toBeUndefined();
      const now = Date.now();
      await records.deliveries.syncObservers(
        [
          { name: "steady", source: "tasks", types: null },
          { name: "flaky", source: "tasks", types: null },
        ],
        now
      );
      const tasks = new Tasks({ store: records.taskStore });
      await tasks.create({ title: "A" });
      await tasks.create({ title: "B" });
      const firstSteady = await records.deliveries.claimNext(
        { name: "steady", source: "tasks" },
        now
      );
      expect(firstSteady.kind).toBe("claimed");
      if (firstSteady.kind === "claimed") {
        await records.deliveries.recordOutcome(
          { name: "steady", source: "tasks" },
          { id: firstSteady.id, scope: firstSteady.scope },
          { kind: "succeeded" },
          now
        );
      }
      const secondSteady = await records.deliveries.claimNext(
        { name: "steady", source: "tasks" },
        now
      );
      if (secondSteady.kind === "claimed") {
        await records.deliveries.recordOutcome(
          { name: "steady", source: "tasks" },
          { id: secondSteady.id, scope: secondSteady.scope },
          { kind: "succeeded" },
          now
        );
      }
      const firstFlaky = await records.deliveries.claimNext(
        { name: "flaky", source: "tasks" },
        now
      );
      if (firstFlaky.kind === "claimed") {
        await records.deliveries.recordOutcome(
          { name: "flaky", source: "tasks" },
          { id: firstFlaky.id, scope: firstFlaky.scope },
          { error: "down", failedAt, kind: "failed" },
          failedAt
        );
      }
      await records.close();
    } finally {
      database.close();
    }

    const [workspace] = (await readStatus(state)).workspaces;
    expect(workspace?.observers).toEqual([
      { failed: 1, name: "flaky", pending: 1, source: "tasks", types: null },
      { failed: 0, name: "steady", pending: 0, source: "tasks", types: null },
    ]);
    expect(workspace?.failedDeliveries).toEqual([
      {
        attempts: 1,
        eventId: expect.any(String),
        eventType: "tasks.changed",
        failedAt,
        lastError: "down",
        observer: "flaky",
        scope: "ws1",
        source: "tasks",
      },
    ]);
  });

  it("marks a registered workspace alive only when confirmed ready by the live steward", async () => {
    const { state } = await layout();
    await seedWorkspace(state, {
      config: null,
      firstSeen: "2026-09-10T00:00:00.000Z",
      hosted: true,
      id: "ws2",
      lastSeen: "2026-09-10T01:00:00.000Z",
      root: "/repo/two",
    });
    await seedWorkspace(state, {
      config: null,
      firstSeen: "2026-09-10T00:00:00.000Z",
      hosted: true,
      id: "ws3",
      lastSeen: "2026-09-10T01:00:00.000Z",
      root: "/repo/three",
    });
    const workspaceById = async (id: string) =>
      (await readStatus(state)).workspaces.find(
        (workspace) => workspace.id === id
      );
    const socketPath = join(state, SOCKET_FILE);
    const claim = claimProcess(state, { host: "daemon", socket: socketPath });
    let failWorkspaceList = false;
    const activeChannels: Channel[] = [];
    const server: Server = createServer((socket) => {
      const channel = new Channel(socketTransport(socket), {
        request(method) {
          if (method === DAEMON_METHODS.status) {
            return Promise.resolve({
              generations: [
                {
                  id: "2",
                  pid: process.pid,
                  role: "current",
                  started: startedAt(process.pid) ?? null,
                },
              ],
              pid: process.pid,
              startedAt: claim.startedAt,
            });
          }
          if (method === "workspaces.list") {
            if (failWorkspaceList) {
              return Promise.reject(new Error("workspaces.list unavailable"));
            }
            return Promise.resolve({
              items: [
                { id: "ws2", pid: process.pid, state: "ready" },
                { id: "ws3", pid: process.pid, state: "failed" },
              ],
            });
          }
          return Promise.reject(new Error(`unexpected ${method}`));
        },
      });
      activeChannels.push(channel);
    });
    try {
      claim.updateGenerations([
        {
          id: "1",
          pid: spawnSync("true").pid,
          role: "current",
          started: "linux:never-this-start",
        },
      ]);
      expect(await workspaceById("ws2")).toMatchObject({
        alive: false,
        host: null,
        pid: null,
      });

      claim.updateGenerations([
        {
          id: "2",
          pid: process.pid,
          role: "current",
          started: startedAt(process.pid) ?? null,
        },
      ]);
      expect(await workspaceById("ws2")).toMatchObject({
        alive: false,
        host: null,
        pid: null,
      });
      expect((await readStatus(state)).generations).toEqual([
        { alive: true, number: 2, pid: process.pid, state: "current" },
      ]);

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => {
          server.off("error", reject);
          resolve();
        });
      });

      expect(await workspaceById("ws2")).toMatchObject({
        alive: true,
        host: "generation",
        pid: process.pid,
      });
      expect(await workspaceById("ws3")).toMatchObject({
        alive: false,
        host: null,
        pid: null,
      });
      expect(await workspaceById("ws1")).toMatchObject({
        alive: false,
        host: null,
        pid: null,
      });

      failWorkspaceList = true;
      expect(await workspaceById("ws2")).toMatchObject({
        alive: false,
        host: null,
        pid: null,
      });
    } finally {
      for (const channel of activeChannels) {
        channel.close();
      }
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      claim.release();
    }
  });

  it("drops retiring generations proved gone and shows one with no recorded start as cannot tell", async () => {
    const { state } = await layout();
    const claim = claimProcess(state, { host: "daemon" });
    try {
      const dead = spawnSync("true").pid;
      const unprovedPid = spawnSync("true").pid;
      claim.updateGenerations([
        {
          id: "3",
          pid: process.pid,
          role: "retiring",
          started: startedAt(process.pid) ?? null,
        },
        {
          id: "2",
          pid: unprovedPid,
          role: "retiring",
          started: null,
        },
        {
          id: "1",
          pid: dead,
          role: "retiring",
          started: "linux:never-this-start",
        },
      ]);

      expect((await readStatus(state)).generations).toEqual([
        { alive: true, number: 3, pid: process.pid, state: "retiring" },
        {
          alive: false,
          number: 2,
          pid: unprovedPid,
          state: "cannot tell",
        },
      ]);
    } finally {
      claim.release();
    }
  });

  it("reports an occurrence claimed by a live process as running, and ignores a dead one's", async () => {
    const { state } = await layout();
    await seedSchedules(state, "ws1", [
      { key: "fresh", owner: process.pid },
      { key: "stale", owner: spawnSync("true").pid },
    ]);
    const schedules = (await readStatus(state)).workspaces[0]?.schedules;
    expect(schedules).toEqual([
      expect.objectContaining({ name: "fresh", running: process.pid }),
      expect.objectContaining({ name: "guides", running: null }),
      expect.objectContaining({ name: "stale", running: null }),
    ]);
  });

  it("reports a stored monitor as a monitor, as the dashboard does, history or not", async () => {
    const { state } = await layout();
    await seedSchedules(state, "ws1", [{ key: "first", kind: "monitor" }]);
    const database = await initializeDatabase(stateDatabase(state));
    try {
      for (const key of ["first", "guides"]) {
        await database.database.insert(marblesMonitorStates).values({
          key,
          observed: {},
          pending: { input: null, workflow: "refresh" },
          scope: "ws1",
        });
      }
    } finally {
      database.close();
    }
    const schedules = (await readStatus(state)).workspaces[0]?.schedules;
    expect(schedules).toEqual([
      expect.objectContaining({
        kind: "monitor",
        lastStatus: null,
        name: "first",
      }),
      expect.objectContaining({ kind: null, name: "guides" }),
    ]);
  });

  it("flags an unsettled run whose pid is dead as orphaned", async () => {
    const { state } = await layout();
    const dead = spawnSync("true").pid;
    await seedRuns(state, "ws1", [
      { createdAt: 1, id: "rn-a", owner: dead, status: "running" },
      { createdAt: 2, id: "rn-b", owner: process.pid, status: "running" },
      { createdAt: 3, id: "rn-c", owner: null, status: "failed" },
    ]);

    const recent = (await readStatus(state)).workspaces[0]?.runs.recent;
    expect(recent?.map((r) => [r.id, r.orphaned])).toEqual([
      ["rn-c", false],
      ["rn-b", false],
      ["rn-a", true],
    ]);
  });

  it("skips corrupt files and old run files, and dirs the registry does not record", async () => {
    const { state, dir } = await layout();
    await seedRuns(state, "ws1", [
      { createdAt: 1, id: "rn-ok", owner: null, status: "complete" },
    ]);
    writeJson(join(dir, "runs", "rn-old.json"), { pid: 1 });
    writeFileSync(join(dir, "runs", "rn-bad.json"), "{ not json");
    writeJson(join(dir, "schedules", "old.json"), { lastStatus: "failed" });
    writeJson(join(state, "ws2", "workspace.json"), { id: "ws2", root: "/r" });
    mkdirSync(join(state, "ws3"));

    const { workspaces } = await readStatus(state);
    expect(workspaces.map((w) => w.id)).toEqual(["ws1"]);
    expect(workspaces[0]?.runs).toEqual({
      recent: [expect.objectContaining({ id: "rn-ok" })],
      total: 1,
    });
    expect(workspaces[0]?.schedules.map((s) => [s.name, s.lastStatus])).toEqual(
      [["guides", "complete"]]
    );
  });

  it("reads and formats a failing monitor's stage, error, count, and since", async () => {
    const { state } = await layout();
    const failure = {
      count: 3,
      error: "HTTP 503 from https://example.test",
      since: "2026-09-10T01:15:00.000Z",
      stage: "poll" as const,
    };
    await seedSchedules(state, "ws1", [
      {
        key: "health",
        kind: "monitor",
        last: { outcome: "failed", settledAt: "2026-09-10T01:20:00.000Z" },
        nextDue: "2026-09-10T01:25:00.000Z",
        owner: null,
      },
    ]);
    const database = await initializeDatabase(stateDatabase(state));
    try {
      await database.database.insert(marblesMonitorStates).values({
        failure,
        key: "health",
        observed: {},
        scope: "ws1",
      });
    } finally {
      database.close();
    }

    const [workspace] = (await readStatus(state)).workspaces;
    const monitor = workspace?.schedules.find(
      (entry) => entry.key === "health"
    );
    expect(monitor?.failure).toEqual(failure);
    const lines = workspace ? workspaceLines(workspace) : [];
    expect(lines).toContain("health monitor  [failing ×3]");
    expect(lines).toContain(
      "  poll failed ×3 since 2026-09-10T01:15:00.000Z: HTTP 503 from https://example.test"
    );

    const runningLines = workspace
      ? workspaceLines({
          ...workspace,
          schedules: workspace.schedules.map((entry) =>
            entry.key === "health" ? { ...entry, running: 4242 } : entry
          ),
        })
      : [];
    expect(runningLines).toContain("health monitor  [pid 4242]");
    expect(runningLines).toContain(
      "  poll failed ×3 since 2026-09-10T01:15:00.000Z: HTTP 503 from https://example.test"
    );

    const dirtyLines = workspace
      ? workspaceLines({
          ...workspace,
          schedules: workspace.schedules.map((entry) =>
            entry.key === "health"
              ? {
                  ...entry,
                  failure: {
                    ...failure,
                    error:
                      "HTTP 503 \u001b[31mBad\u001b[0m\r\n\u001b]0;pwned\u0007Gateway",
                  },
                }
              : entry
          ),
        })
      : [];
    expect(dirtyLines).toContain(
      "  poll failed ×3 since 2026-09-10T01:15:00.000Z: HTTP 503 Bad Gateway"
    );
  });
});

describe("the last recovery in readStatus", () => {
  it("is each workspace's last start's report, and none before one ran", async () => {
    const { state } = await layout();
    expect((await readStatus(state)).workspaces[0]?.recovery).toBeNull();
    const report = {
      at: "2026-09-10T02:00:00.000Z",
      steps: [
        { detail: "Error: busy", outcome: "failed", step: "runs" },
      ] as const,
    };
    const database = await initializeDatabase(stateDatabase(state));
    try {
      await new DatabaseRecoveryLog({
        database: database.database,
        scope: "ws1",
      }).record(report);
    } finally {
      database.close();
    }
    expect((await readStatus(state)).workspaces[0]?.recovery).toEqual(report);
  });
});
