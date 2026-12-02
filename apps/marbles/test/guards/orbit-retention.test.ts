import { Tasks } from "@foundry/tasks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Delivery } from "~/lib/events";
import {
  APPEND_PRUNE_LIMIT,
  CHANGE_RETENTION_MS,
  MemoryChangeLog,
} from "~/lib/events/log";
import type { PropagateResult } from "~/lib/events/orbit";
import { workspaceOf } from "~/lib/events/orbit";
import type { WorkspaceRecords } from "~/lib/events/records";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import { TASKS } from "~/lib/events/source";
import { ManualClock } from "../helpers/clock";
import type { OrbitWorld } from "../helpers/orbits";
import {
  createDatabaseOrbitWorld,
  createMemoryOrbitWorld,
  firstTitle,
  makeDir,
} from "../helpers/orbits";

const DAY = 24 * 60 * 60 * 1000;

describe.each([
  { create: createDatabaseOrbitWorld, label: "sqlite" },
  { create: createMemoryOrbitWorld, label: "memory" },
])(
  "propagation retention, liveness, and key reclamation guards ($label)",
  ({ create }) => {
    let world: OrbitWorld;

    beforeEach(async () => {
      world = await create();
    });

    afterEach(async () => {
      await world.close();
    });

    it("honors a 30-day target retention policy across unhosted propagation without pruning 7-to-30-day rows", async () => {
      const base = world.scratchDir("marbles-30d-retention-");
      const outerRoot = makeDir(base, "code");
      const innerRoot = makeDir(outerRoot, "repo");

      const outer = await world.createWorkspace(outerRoot);
      const inner = await world.createWorkspace(innerRoot);

      const clock = new ManualClock(Date.now());
      const outerRetention = 30 * DAY;

      const initialOuter = new Delivery({
        clock,
        orbits: world.orbits,
        print: () => undefined,
        records: outer.records,
        retention: outerRetention,
        workspace: workspaceOf(outer.id, outer.root),
      });
      initialOuter.observe(TASKS, () => undefined, {
        from: "inner",
        name: "outer-30d",
      });
      await initialOuter.start();
      await initialOuter.stop();

      const innerDelivery = new Delivery({
        clock,
        orbits: world.orbits,
        print: () => undefined,
        records: inner.records,
        retention: outerRetention,
        workspace: workspaceOf(inner.id, inner.root),
      });
      const results: PropagateResult[] = [];
      innerDelivery.observe(
        TASKS,
        async (_fact, context) => {
          results.push(await context.propagate());
        },
        { name: "inner-up" }
      );

      try {
        await innerDelivery.start();

        await inner.tasks.create({ title: "Day 0 fact" });
        innerDelivery.wake();
        await innerDelivery.idle();

        clock.advance(15 * DAY);
        await inner.tasks.create({ title: "Day 15 fact" });
        innerDelivery.wake();
        await innerDelivery.idle();

        expect(
          results.every((item) => item.propagated),
          "both propagations admitted while within 30-day retention"
        ).toBe(true);
        expect(
          (
            await outer.records.log.read({
              after: 0,
              from: "inner",
              source: "tasks",
            })
          ).map((change) => change.position),
          "15-day-old row survived propagation under 30-day retention"
        ).toEqual([1, 2]);

        const resumedSeen: string[] = [];
        const resumedOuter = new Delivery({
          clock,
          orbits: world.orbits,
          print: () => undefined,
          records: outer.records,
          retention: outerRetention,
          workspace: workspaceOf(outer.id, outer.root),
        });
        resumedOuter.observe(
          TASKS,
          (fact) => {
            resumedSeen.push(firstTitle(fact));
          },
          { from: "inner", name: "outer-30d" }
        );
        await resumedOuter.start();
        try {
          resumedOuter.wake();
          await resumedOuter.idle();
          expect(resumedSeen, "resumed outer received both facts").toEqual([
            "Day 0 fact",
            "Day 15 fact",
          ]);
          expect(
            (await outer.records.log.observers())[0]?.missed,
            "observer was not treated as stale"
          ).toBeNull();
        } finally {
          await resumedOuter.stop();
        }
      } finally {
        await innerDelivery.stop();
      }
    });

    it("returns no-listener once a removed observer's liveness expires past target retention", async () => {
      const base = world.scratchDir("marbles-listener-liveness-");
      const outerRoot = makeDir(base, "code");
      const innerRoot = makeDir(outerRoot, "repo");

      const outer = await world.createWorkspace(outerRoot);
      const inner = await world.createWorkspace(innerRoot);

      const clock = new ManualClock(Date.now());
      const outerRetention = 10_000;

      const firstOuter = new Delivery({
        clock,
        orbits: world.orbits,
        print: () => undefined,
        records: outer.records,
        retention: outerRetention,
        workspace: workspaceOf(outer.id, outer.root),
      });
      firstOuter.observe(TASKS, () => undefined, {
        from: "inner",
        name: "removed-listener",
      });
      await firstOuter.start();
      await firstOuter.stop();

      const innerDelivery = new Delivery({
        clock,
        orbits: world.orbits,
        print: () => undefined,
        records: inner.records,
        retention: 60_000,
        workspace: workspaceOf(inner.id, inner.root),
      });
      const results: PropagateResult[] = [];
      innerDelivery.observe(
        TASKS,
        async (_fact, context) => {
          results.push(await context.propagate());
        },
        { name: "inner-up" }
      );

      const outerWithoutListener = new Delivery({
        clock,
        orbits: world.orbits,
        print: () => undefined,
        records: outer.records,
        retention: outerRetention,
        workspace: workspaceOf(outer.id, outer.root),
      });

      try {
        await outerWithoutListener.start();
        await innerDelivery.start();

        clock.advance(5000);
        await inner.tasks.create({
          title: "While listener still within window",
        });
        innerDelivery.wake();
        await innerDelivery.idle();

        expect(results[0], "recently seen listener still queues").toMatchObject(
          {
            deduplicated: false,
            position: 1,
            propagated: true,
          }
        );

        clock.advance(6000);
        await inner.tasks.create({ title: "After listener liveness expired" });
        innerDelivery.wake();
        await innerDelivery.idle();

        expect(
          results[1],
          "expired removed observer yields no-listener"
        ).toEqual({
          propagated: false,
          reason: "no-listener",
        });
        expect(await outer.records.log.head(), "outer log stayed at 1").toBe(1);
      } finally {
        await innerDelivery.stop();
        await outerWithoutListener.stop();
      }
    });

    it("prunes expired rows in bounded chunks on propagated append in an unhosted outer workspace with a live listener", async () => {
      const base = world.scratchDir("marbles-bounded-prune-");
      const outerRoot = makeDir(base, "code");
      const innerRoot = makeDir(outerRoot, "repo");

      const outer = await world.createWorkspace(outerRoot);
      const inner = await world.createWorkspace(innerRoot);

      const clock = new ManualClock(Date.now());
      const initialOuter = new Delivery({
        clock,
        orbits: world.orbits,
        print: () => undefined,
        records: outer.records,
        workspace: workspaceOf(outer.id, outer.root),
      });
      initialOuter.observe(TASKS, () => undefined, {
        from: "inner",
        name: "outer-inbox",
      });
      const unwatchOuter =
        world.orbits.watch?.(outer.id, () => initialOuter.wake()) ??
        (() => undefined);

      const innerDelivery = new Delivery({
        clock,
        orbits: world.orbits,
        print: () => undefined,
        records: inner.records,
        retention: 30 * DAY,
        workspace: workspaceOf(inner.id, inner.root),
      });
      innerDelivery.observe(
        TASKS,
        async (_fact, context) => {
          await context.propagate();
        },
        { name: "inner-up" }
      );

      const expiredCount = APPEND_PRUNE_LIMIT + 10;

      try {
        await initialOuter.start();
        await innerDelivery.start();

        for (let index = 0; index < expiredCount; index += 1) {
          await inner.tasks.create({ title: `Expired ${String(index)}` });
        }
        innerDelivery.wake();
        await innerDelivery.idle();
        await initialOuter.idle();

        clock.advance(4 * DAY);
        await initialOuter.idle();
        unwatchOuter();
        await initialOuter.stop();

        clock.advance(CHANGE_RETENTION_MS - 4 * DAY + 1000);
        await inner.tasks.create({ title: "Fresh 1" });
        innerDelivery.wake();
        await innerDelivery.idle();

        const afterFirstFresh = await outer.records.log.read({
          after: 0,
          from: "inner",
          limit: expiredCount + 10,
          source: "tasks",
        });
        expect(
          afterFirstFresh,
          "first fresh append pruned exactly APPEND_PRUNE_LIMIT expired rows"
        ).toHaveLength(expiredCount - APPEND_PRUNE_LIMIT + 1);

        await inner.tasks.create({ title: "Fresh 2" });
        innerDelivery.wake();
        await innerDelivery.idle();

        const afterSecondFresh = await outer.records.log.read({
          after: 0,
          from: "inner",
          limit: expiredCount + 10,
          source: "tasks",
        });
        expect(
          afterSecondFresh.map((change) => change.position),
          "second fresh append drained remaining expired rows"
        ).toEqual([expiredCount + 1, expiredCount + 2]);
      } finally {
        unwatchOuter();
        await innerDelivery.stop();
        await initialOuter.stop();
      }
    });

    it("retains dedupe keys while an origin or intermediate row survives, supports multi-hop after origin compaction, and prunes keys once all source copies compact", async () => {
      const base = world.scratchDir("marbles-dedupe-prune-");
      const orgRoot = makeDir(base, "org");
      const teamRoot = makeDir(orgRoot, "team");
      const appRoot = makeDir(teamRoot, "app");

      const org = await world.createWorkspace(orgRoot);
      const team = await world.createWorkspace(teamRoot);
      const app = await world.createWorkspace(appRoot);

      const clock = new ManualClock(Date.now());
      const orgDelivery = new Delivery({
        clock,
        orbits: world.orbits,
        print: () => undefined,
        records: org.records,
        retention: 1000,
        workspace: workspaceOf(org.id, org.root),
      });
      const teamDelivery = new Delivery({
        clock,
        orbits: world.orbits,
        print: () => undefined,
        records: team.records,
        retention: 60_000,
        workspace: workspaceOf(team.id, team.root),
      });
      const appDelivery = new Delivery({
        clock,
        orbits: world.orbits,
        print: () => undefined,
        records: app.records,
        retention: 10_000,
        workspace: workspaceOf(app.id, app.root),
      });

      const unwatchTeam =
        world.orbits.watch?.(team.id, () => teamDelivery.wake()) ??
        (() => undefined);
      const unwatchOrg =
        world.orbits.watch?.(org.id, () => orgDelivery.wake()) ??
        (() => undefined);

      const teamForwardGate: { failOnce: boolean } = { failOnce: true };
      const orgSeen: string[] = [];

      appDelivery.observe(
        TASKS,
        async (_fact, context) => {
          await context.propagate();
        },
        { name: "app-up" }
      );
      teamDelivery.observe(
        TASKS,
        async (_fact, context) => {
          if (teamForwardGate.failOnce) {
            teamForwardGate.failOnce = false;
            throw new Error("hold team relay until app compacts");
          }
          await context.propagate();
        },
        { from: "inner", name: "team-relay" }
      );
      orgDelivery.observe(
        TASKS,
        (fact) => {
          orgSeen.push(firstTitle(fact));
        },
        { from: "inner", name: "org-sink" }
      );

      try {
        await orgDelivery.start();
        await teamDelivery.start();
        await appDelivery.start();

        await app.tasks.create({ title: "Chain fact" });
        appDelivery.wake();
        await appDelivery.idle();
        await teamDelivery.idle();

        clock.advance(11_000);
        await appDelivery.idle();

        expect(
          await app.records.log.read({ after: 0, source: "tasks" }),
          "app origin row compacted before team relayed"
        ).toEqual([]);

        teamDelivery.wake();
        await teamDelivery.idle();
        await orgDelivery.idle();

        expect(
          orgSeen,
          "team relayed its retained copy after origin compacted"
        ).toEqual(["Chain fact"]);
        expect(
          await world.propagationKeys(),
          "org key stays while team still retains its copy"
        ).toEqual([{ originPosition: 1, originScope: app.id, scope: org.id }]);

        clock.advance(2000);
        await orgDelivery.idle();
        expect(
          await org.records.log.read({
            after: 0,
            from: "inner",
            source: "tasks",
          }),
          "org row compacted"
        ).toEqual([]);
        expect(
          await world.propagationKeys(),
          "org key still retained while team holds its intermediate copy"
        ).toEqual([{ originPosition: 1, originScope: app.id, scope: org.id }]);

        clock.advance(60_000);
        await teamDelivery.idle();
        expect(
          await team.records.log.read({
            after: 0,
            from: "inner",
            source: "tasks",
          }),
          "team intermediate row compacted"
        ).toEqual([]);
        expect(
          await world.propagationKeys(),
          "org key pruned once team copy compacted"
        ).toEqual([]);

        await expect(
          world.orbits.propagate({
            fact: {
              at: new Date(clock.now()).toISOString(),
              id: "stale-team-relay",
              type: "tasks.changed",
            },
            fromPosition: 1,
            fromWorkspace: workspaceOf(team.id, team.root),
            origin: {
              position: 1,
              workspace: workspaceOf(app.id, app.root),
            },
            recordedAt: clock.now(),
            runId: null,
            source: "tasks",
          }),
          "team cannot propagate its compacted intermediate copy"
        ).rejects.toThrow(
          `cannot propagate change 1 from workspace ${team.id}: fact is no longer retained`
        );
      } finally {
        unwatchOrg();
        unwatchTeam();
        await appDelivery.stop();
        await teamDelivery.stop();
        await orgDelivery.stop();
      }
    });
  }
);

describe("memory stalled-observer compaction performance guard", () => {
  it("returns before scanning retained changes when a stalled observer pins the memory compaction window", async () => {
    const log = new MemoryChangeLog("outer");
    const start = Date.now();
    await log.declare({ name: "stalled", source: "tasks" }, start, "inner");

    const from = workspaceOf("inner", "/code/repo");
    const total = 10_000;
    const begun = performance.now();
    for (let index = 1; index <= total; index += 1) {
      const outcome = await log.propagate({
        fact: {
          at: new Date(start).toISOString(),
          id: `fact-${String(index)}`,
          type: "tasks.changed",
        },
        fromPosition: index,
        fromWorkspace: from,
        origin: { position: index, workspace: from },
        recordedAt: start,
        runId: null,
        source: "tasks",
      });
      expect(outcome.kind).toBe("propagated");
    }
    const elapsedMs = performance.now() - begun;

    const compacted = await log.compact({
      before: start + CHANGE_RETENTION_MS,
      now: start,
      registered: [],
      seenSince: start - CHANGE_RETENTION_MS,
    });
    expect(compacted, "stalled observer pins window at 0").toEqual({
      done: true,
      removed: 0,
    });
    expect(await log.head(), "all facts recorded").toBe(total);
    expect(
      elapsedMs,
      "10,000 appends with a stalled observer avoid quadratic scanning"
    ).toBeLessThan(2000);
  });
});

describe("retention persistence startup guards", () => {
  function flakyRetentionRecords() {
    const inner = new MemoryWorkspaceRecords({ workspaceId: "flaky-ws" });
    let attempts = 0;
    const persisted: number[] = [];
    const log: WorkspaceRecords["log"] = {
      compact: (bound) => inner.log.compact(bound),
      declare: (key, now, from) => inner.log.declare(key, now, from),
      fail: (key, failure) => inner.log.fail(key, failure),
      head: () => inner.log.head(),
      move: (key, move) => inner.log.move(key, move),
      observers: () => inner.log.observers(),
      propagate: (input) => inner.log.propagate(input),
      read: (query) => inner.log.read(query),
      setRetention: async (retention) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("SQLITE_BUSY");
        }
        await inner.log.setRetention(retention);
        persisted.push(retention);
      },
      unstick: (key) => inner.log.unstick(key),
    };
    const records: WorkspaceRecords = {
      claimDelivery: () => inner.claimDelivery(),
      close: () => inner.close(),
      log,
      releaseDelivery: () => inner.releaseDelivery(),
      taskStore: inner.taskStore,
      watch: (listener) => inner.watch(listener),
    };
    return {
      attempts: () => attempts,
      persisted,
      records,
    };
  }

  it("starts and delivers when setRetention rejects once, prints the failure, persists retention on a later compaction tick, and allows zero-observer startup", async () => {
    const withObserver = flakyRetentionRecords();
    const clock = new ManualClock(1_000_000);
    const lines: string[] = [];
    const seen: string[] = [];
    const delivery = new Delivery({
      clock,
      print: (line) => lines.push(line),
      records: withObserver.records,
      retention: 10_000,
      workspace: workspaceOf("flaky-ws", "/code/flaky"),
    });
    delivery.observe(
      TASKS,
      (fact) => {
        seen.push(firstTitle(fact));
      },
      { name: "listener" }
    );

    try {
      await delivery.start();
      await delivery.idle();

      expect(lines, "initial retention failure printed").toEqual([
        "[observe] retention: Error: SQLITE_BUSY",
      ]);
      expect(withObserver.attempts(), "tried once at startup").toBe(1);
      expect(withObserver.persisted, "not yet persisted at startup").toEqual(
        []
      );

      const tasks = new Tasks({ store: withObserver.records.taskStore });
      await tasks.create({ title: "Delivered after retention error" });
      delivery.wake();
      await delivery.idle();

      expect(
        seen,
        "observer delivered despite initial retention failure"
      ).toEqual(["Delivered after retention error"]);

      clock.advance(5000);
      await delivery.idle();

      expect(
        withObserver.attempts(),
        "retried setRetention on compaction tick"
      ).toBe(2);
      expect(
        withObserver.persisted,
        "retention persisted on compaction tick"
      ).toEqual([10_000]);

      clock.advance(5000);
      await delivery.idle();
      expect(
        withObserver.attempts(),
        "stops retrying once retention is persisted"
      ).toBe(2);
    } finally {
      await delivery.stop();
      await withObserver.records.close();
    }

    const zeroObserver = flakyRetentionRecords();
    const zeroClock = new ManualClock(1_000_000);
    const zeroLines: string[] = [];
    const zeroDelivery = new Delivery({
      clock: zeroClock,
      print: (line) => zeroLines.push(line),
      records: zeroObserver.records,
      retention: 10_000,
      workspace: workspaceOf("zero-ws", "/code/zero"),
    });

    try {
      await zeroDelivery.start();
      await zeroDelivery.idle();

      expect(
        zeroLines,
        "zero-observer startup prints retention failure"
      ).toEqual(["[observe] retention: Error: SQLITE_BUSY"]);
      expect(zeroObserver.attempts(), "zero-observer tried once at start").toBe(
        1
      );
      expect(zeroObserver.persisted, "not persisted before tick").toEqual([]);

      zeroClock.advance(5000);
      await zeroDelivery.idle();

      expect(
        zeroObserver.persisted,
        "zero-observer persists retention on later compaction tick"
      ).toEqual([10_000]);
    } finally {
      await zeroDelivery.stop();
      await zeroObserver.records.close();
    }
  });

  it("resets phase from starting if startup fails so a subsequent start can succeed", async () => {
    const inner = new MemoryWorkspaceRecords({ workspaceId: "retry-start" });
    let declares = 0;
    const records: WorkspaceRecords = {
      claimDelivery: () => inner.claimDelivery(),
      close: () => inner.close(),
      log: {
        compact: (bound) => inner.log.compact(bound),
        declare: (key, now, from) => {
          declares += 1;
          if (declares === 1) {
            return Promise.reject(new Error("SQLITE_BUSY"));
          }
          return inner.log.declare(key, now, from);
        },
        fail: (key, failure) => inner.log.fail(key, failure),
        head: () => inner.log.head(),
        move: (key, move) => inner.log.move(key, move),
        observers: () => inner.log.observers(),
        propagate: (input) => inner.log.propagate(input),
        read: (query) => inner.log.read(query),
        setRetention: (retention) => inner.log.setRetention(retention),
        unstick: (key) => inner.log.unstick(key),
      },
      releaseDelivery: () => inner.releaseDelivery(),
      taskStore: inner.taskStore,
      watch: (listener) => inner.watch(listener),
    };
    const clock = new ManualClock(1_000_000);
    const seen: string[] = [];
    const delivery = new Delivery({
      clock,
      print: () => undefined,
      records,
      workspace: workspaceOf("retry-start", "/code/retry-start"),
    });
    delivery.observe(
      TASKS,
      (fact) => {
        seen.push(firstTitle(fact));
      },
      { name: "listener" }
    );

    try {
      await expect(
        delivery.start(),
        "first start fails on declare"
      ).rejects.toThrow("SQLITE_BUSY");

      await delivery.start();
      const tasks = new Tasks({ store: records.taskStore });
      await tasks.create({ title: "Delivered after retry start" });
      delivery.wake();
      await delivery.idle();

      expect(
        seen,
        "second start succeeds instead of staying wedged in starting"
      ).toEqual(["Delivered after retry start"]);
    } finally {
      await delivery.stop();
      await records.close();
    }
  });
});
