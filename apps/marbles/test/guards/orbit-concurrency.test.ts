import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initializeDatabase, openDatabase } from "~/database/open";
import { DatabaseOrbits } from "~/database/orbits";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import { WorkspaceRegistry } from "~/database/workspaces";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import { stateDatabase } from "~/layout";
import { Delivery } from "~/lib/events";
import type { PropagateInput, PropagateResult } from "~/lib/events/orbit";
import { MemoryOrbits, workspaceOf } from "~/lib/events/orbit";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import { TASKS } from "~/lib/events/source";
import { insideState, workspaceState } from "~/state/workspace";
import { ManualClock } from "../helpers/clock";
import {
  createDatabaseOrbitWorld,
  createMemoryOrbitWorld,
  firstTitle,
  makeDir,
} from "../helpers/orbits";

interface ChildExit {
  readonly code: number | null;
  readonly output: string;
}

describe("concurrent propagation conflict guards", () => {
  const cleanupDirs: string[] = [];

  function scratch(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanupDirs.push(dir);
    return realpathSync(dir);
  }

  afterEach(() => {
    for (const dir of cleanupDirs.splice(0)) {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("deduplicates concurrent propagation across two database handles on one file without throwing or consuming an extra outer position", async () => {
    const stateRoot = scratch("marbles-conflict-handles-state-");
    const base = scratch("marbles-conflict-handles-code-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "repo");
    const file = stateDatabase(stateRoot);

    const handleA = await initializeDatabase(file);
    const handleB = await openDatabase(file);
    if (handleB === undefined) {
      handleA.close();
      throw new Error("expected second handle on existing database");
    }

    const outerWs = workspaceState(stateRoot, outerRoot);
    const innerWs = workspaceState(stateRoot, innerRoot);
    const outerRecords = new DatabaseWorkspaceRecords({
      database: handleA.database,
      liveness: NODE_OWNER_LIVENESS,
      scope: outerWs.id,
    });

    try {
      const registry = new WorkspaceRegistry({
        acceptWorkspace: (id) => insideState(stateRoot, id),
        database: handleA.database,
      });
      await registry.touch(outerWs, null, { hosted: true });
      await registry.touch(innerWs, null, { hosted: true });
      await outerRecords.log.declare(
        { name: "outer-listener", source: "tasks" },
        1000,
        "inner"
      );

      const orbitsA = new DatabaseOrbits({
        acceptWorkspace: (id) => insideState(stateRoot, id),
        database: handleA.database,
      });
      const orbitsB = new DatabaseOrbits({
        acceptWorkspace: (id) => insideState(stateRoot, id),
        database: handleB.database,
      });

      const from = workspaceOf(innerWs.id, innerWs.root);
      const input: PropagateInput = {
        fact: {
          at: new Date(1000).toISOString(),
          id: "conflict-fact-1",
          type: "tasks.changed",
        },
        fromPosition: 1,
        fromWorkspace: from,
        origin: { position: 1, workspace: from },
        recordedAt: 1000,
        runId: null,
        source: "tasks",
      };

      const [first, second] = await Promise.all([
        orbitsA.propagate(input),
        orbitsB.propagate(input),
      ]);

      expect(first.propagated, "first handle succeeded").toBe(true);
      expect(second.propagated, "second handle succeeded").toBe(true);
      const outcomes = [first, second].filter((item) => item.propagated);
      expect(
        outcomes.map((item) => item.deduplicated).sort(),
        "one created and one deduplicated"
      ).toEqual([false, true]);
      expect(
        outcomes.map((item) => item.position),
        "both point to outer position 1"
      ).toEqual([1, 1]);
      expect(
        await outerRecords.log.head(),
        "outer counter advanced only once"
      ).toBe(1);
      const stored = await outerRecords.log.read({
        after: 0,
        from: "inner",
        source: "tasks",
      });
      expect(stored, "only one propagated change stored").toHaveLength(1);
    } finally {
      await outerRecords.close();
      handleB.close();
      handleA.close();
    }
  });

  it("deduplicates concurrent propagation across two separate processes on one database file", async () => {
    const stateRoot = scratch("marbles-conflict-proc-state-");
    const base = scratch("marbles-conflict-proc-code-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "repo");
    const goFile = join(base, "go");
    const file = stateDatabase(stateRoot);

    const outerWs = workspaceState(stateRoot, outerRoot);
    const innerWs = workspaceState(stateRoot, innerRoot);
    const opened = await initializeDatabase(file);
    const setupOuterRecords = new DatabaseWorkspaceRecords({
      database: opened.database,
      liveness: NODE_OWNER_LIVENESS,
      scope: outerWs.id,
    });
    try {
      const registry = new WorkspaceRegistry({
        acceptWorkspace: (id) => insideState(stateRoot, id),
        database: opened.database,
      });
      await registry.touch(outerWs, null, { hosted: true });
      await registry.touch(innerWs, null, { hosted: true });
      await setupOuterRecords.log.declare(
        { name: "outer-listener", source: "tasks" },
        1000,
        "inner"
      );
    } finally {
      await setupOuterRecords.close();
      opened.close();
    }

    const children = Array.from({ length: 2 }, () =>
      spawn(
        "bun",
        [
          "--no-env-file",
          resolve("test/fixtures/orbit-propagator.ts"),
          stateRoot,
          innerWs.id,
          innerWs.root,
          "proc-conflict-fact",
          goFile,
        ],
        { cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"] }
      )
    );
    const ready = children.map(
      (child) =>
        new Promise<void>((settle) => {
          child.stdout.on("data", (chunk: Buffer) => {
            if (chunk.toString().includes("ready")) {
              settle();
            }
          });
        })
    );
    const exits = children.map(
      (child) =>
        new Promise<ChildExit>((settle) => {
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => {
            output += chunk.toString();
          });
          child.stderr.on("data", (chunk: Buffer) => {
            output += chunk.toString();
          });
          child.once("exit", (code) => settle({ code, output }));
        })
    );

    await Promise.race([Promise.all(ready), Promise.all(exits)]);
    writeFileSync(goFile, "");
    const results = await Promise.all(exits);

    for (const exit of results) {
      expect(exit.code, exit.output).toBe(0);
    }
    const parsed = results.map((exit) => {
      const line = exit.output
        .split("\n")
        .find((entry) => entry.startsWith("RESULT:"));
      return JSON.parse(
        (line ?? "").slice("RESULT:".length)
      ) as PropagateResult;
    });
    expect(
      parsed
        .filter((item) => item.propagated)
        .map((item) => item.deduplicated)
        .sort(),
      "one process inserted and one deduplicated"
    ).toEqual([false, true]);
    expect(
      parsed.filter((item) => item.propagated).map((item) => item.position),
      "both reference position 1"
    ).toEqual([1, 1]);

    const verify = await initializeDatabase(file);
    const outerRecords = new DatabaseWorkspaceRecords({
      database: verify.database,
      liveness: NODE_OWNER_LIVENESS,
      scope: outerWs.id,
    });
    try {
      expect(await outerRecords.log.head(), "outer log head is 1").toBe(1);
    } finally {
      await outerRecords.close();
      verify.close();
    }
  });

  it("deduplicates concurrent propagation in MemoryOrbits without consuming an extra outer position", async () => {
    const orbits = new MemoryOrbits();
    const outer = new MemoryWorkspaceRecords({ workspaceId: "mem-outer" });
    const inner = new MemoryWorkspaceRecords({ workspaceId: "mem-inner" });
    orbits.register({ id: "mem-outer", root: "/code" }, outer.log);
    orbits.register({ id: "mem-inner", root: "/code/repo" }, inner.log);

    try {
      await outer.log.declare(
        { name: "outer-listener", source: "tasks" },
        1000,
        "inner"
      );
      const from = workspaceOf("mem-inner", "/code/repo");
      const input: PropagateInput = {
        fact: {
          at: new Date(1000).toISOString(),
          id: "mem-conflict-1",
          type: "tasks.changed",
        },
        fromPosition: 1,
        fromWorkspace: from,
        origin: { position: 1, workspace: from },
        recordedAt: 1000,
        runId: null,
        source: "tasks",
      };

      const [first, second] = await Promise.all([
        orbits.propagate(input),
        orbits.propagate(input),
      ]);

      expect(first.propagated, "first write succeeded").toBe(true);
      expect(second.propagated, "second write succeeded").toBe(true);
      const outcomes = [first, second].filter((item) => item.propagated);
      expect(
        outcomes.map((item) => item.deduplicated).sort(),
        "one appended and one deduplicated"
      ).toEqual([false, true]);
      expect(
        outcomes.map((item) => item.position),
        "both reference position 1"
      ).toEqual([1, 1]);
      expect(await outer.log.head(), "outer log advanced once").toBe(1);
    } finally {
      await Promise.all([outer.close(), inner.close()]);
    }
  });

  it("admits listener checks and appends atomically when an outer memory observer switches to local concurrently", async () => {
    const orbits = new MemoryOrbits();
    const outer = new MemoryWorkspaceRecords({ workspaceId: "mem-outer" });
    const inner = new MemoryWorkspaceRecords({ workspaceId: "mem-inner" });
    orbits.register({ id: "mem-outer", root: "/code" }, outer.log);
    orbits.register({ id: "mem-inner", root: "/code/repo" }, inner.log);

    try {
      await outer.log.declare(
        { name: "outer-listener", source: "tasks" },
        1000,
        "inner"
      );
      const from = workspaceOf("mem-inner", "/code/repo");
      const factOf = (id: string, position: number): PropagateInput => ({
        fact: {
          at: new Date(1000).toISOString(),
          id,
          type: "tasks.changed",
        },
        fromPosition: position,
        fromWorkspace: from,
        origin: { position, workspace: from },
        recordedAt: 1000,
        runId: null,
        source: "tasks",
      });

      const firstPropagate = orbits.propagate(factOf("fact-1", 1));
      const optOut = outer.log.declare(
        { name: "outer-listener", source: "tasks" },
        1000,
        "local"
      );
      const headAtOptOut = optOut.then(() => outer.log.head());
      const secondPropagate = orbits.propagate(factOf("fact-2", 2));

      const [firstResult, headAfterOptOut, secondResult] = await Promise.all([
        firstPropagate,
        headAtOptOut,
        secondPropagate,
      ]);

      expect(
        firstResult,
        "first propagation ran atomically before opt-out"
      ).toEqual({
        deduplicated: false,
        position: 1,
        propagated: true,
        target: workspaceOf("mem-outer", "/code"),
      });
      expect(
        headAfterOptOut,
        "first propagation had already landed before opt-out completed"
      ).toBe(1);
      expect(
        secondResult,
        "propagation queued after opt-out sees local and appends nothing"
      ).toEqual({
        propagated: false,
        reason: "no-listener",
      });
      expect(
        await outer.log.head(),
        "no write landed after opt-out completed"
      ).toBe(headAfterOptOut);
    } finally {
      await Promise.all([outer.close(), inner.close()]);
    }
  });

  it.each([
    { create: createDatabaseOrbitWorld, label: "sqlite" },
    { create: createMemoryOrbitWorld, label: "memory" },
  ])(
    "wakes an in-process outer Delivery immediately on propagation without advancing the poll timer ($label)",
    async ({ create }) => {
      const world = await create();
      try {
        const base = world.scratchDir("marbles-orbit-wake-");
        const outerRoot = makeDir(base, "code");
        const innerRoot = makeDir(outerRoot, "repo");

        const outer = await world.createWorkspace(outerRoot);
        const inner = await world.createWorkspace(innerRoot);

        const clock = new ManualClock();
        const outerDelivery = new Delivery({
          clock,
          orbits: world.orbits,
          print: () => undefined,
          records: outer.records,
          workspace: workspaceOf(outer.id, outer.root),
        });
        const innerDelivery = new Delivery({
          clock,
          orbits: world.orbits,
          print: () => undefined,
          records: inner.records,
          workspace: workspaceOf(inner.id, inner.root),
        });

        const received: string[] = [];
        innerDelivery.observe(
          TASKS,
          async (_fact, context) => {
            await context.propagate();
          },
          { name: "inner-up" }
        );
        outerDelivery.observe(
          TASKS,
          (fact) => {
            received.push(firstTitle(fact));
          },
          { from: "inner", name: "outer-down" }
        );

        const unwatch =
          world.orbits.watch?.(outer.id, () => outerDelivery.wake()) ??
          (() => undefined);

        try {
          await outerDelivery.start();
          await innerDelivery.start();

          await inner.tasks.create({ title: "Immediate wake" });
          innerDelivery.wake();
          await innerDelivery.idle();
          await outerDelivery.idle();

          expect(
            received,
            "outer delivered before any poll interval elapsed"
          ).toEqual(["Immediate wake"]);
        } finally {
          unwatch();
          await innerDelivery.stop();
          await outerDelivery.stop();
        }
      } finally {
        await world.close();
      }
    }
  );
});
