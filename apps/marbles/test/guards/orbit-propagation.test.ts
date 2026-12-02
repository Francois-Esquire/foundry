import { Tasks } from "@foundry/tasks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Delivery } from "~/lib/events";
import type { PropagateResult } from "~/lib/events/orbit";
import { MemoryOrbits, workspaceOf } from "~/lib/events/orbit";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import { TASKS } from "~/lib/events/source";
import { ManualClock } from "../helpers/clock";
import type { OrbitWorld, ReceivedFact } from "../helpers/orbits";
import {
  createDatabaseOrbitWorld,
  createMemoryOrbitWorld,
  firstTitle,
  makeDir,
  snapshotContext,
} from "../helpers/orbits";

describe.each([
  { create: createDatabaseOrbitWorld, label: "sqlite" },
  { create: createMemoryOrbitWorld, label: "memory" },
])("propagation lifecycle guards ($label)", ({ create }) => {
  let world: OrbitWorld;

  beforeEach(async () => {
    world = await create();
  });

  afterEach(async () => {
    await world.close();
  });

  it("never delivers a workspace's own fact as a propagated fact through Delivery", async () => {
    const base = world.scratchDir("marbles-self-delivery-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "repo");

    await world.createWorkspace(outerRoot);
    const inner = await world.createWorkspace(innerRoot);

    const clock = new ManualClock();
    const delivery = new Delivery({
      clock,
      orbits: world.orbits,
      print: () => undefined,
      records: inner.records,
      workspace: workspaceOf(inner.id, inner.root),
    });

    const innerSeen: ReceivedFact[] = [];
    const allSeen: ReceivedFact[] = [];

    delivery.observe(
      TASKS,
      async (_fact, context) => {
        await context.propagate();
      },
      { name: "forward" }
    );
    delivery.observe(
      TASKS,
      (fact, context) => {
        innerSeen.push({
          context: snapshotContext(context),
          title: firstTitle(fact),
        });
      },
      { from: "inner", name: "inner-only" }
    );
    delivery.observe(
      TASKS,
      (fact, context) => {
        allSeen.push({
          context: snapshotContext(context),
          title: firstTitle(fact),
        });
      },
      { from: "all", name: "all-origins" }
    );

    await delivery.start();
    try {
      await inner.tasks.create({ title: "Own task" });
      delivery.wake();
      await delivery.idle();

      expect(innerSeen, "inner-only never sees own local fact").toEqual([]);
      expect(allSeen, "all sees own fact once").toHaveLength(1);
      expect(allSeen[0]?.context.propagated, "own fact is not propagated").toBe(
        false
      );
      expect(allSeen[0]?.context.workspace.id, "origin is self").toBe(inner.id);
    } finally {
      await delivery.stop();
    }
  });

  it("keeps propagation idempotent under handler redelivery and compacts propagated rows once outer observers complete them", async () => {
    const base = world.scratchDir("marbles-retry-compact-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "repo");

    const outer = await world.createWorkspace(outerRoot);
    const inner = await world.createWorkspace(innerRoot);

    const clock = new ManualClock(1_000_000);
    const outerDelivery = new Delivery({
      clock,
      orbits: world.orbits,
      print: () => undefined,
      records: outer.records,
      retention: 1000,
      workspace: workspaceOf(outer.id, outer.root),
    });
    const innerDelivery = new Delivery({
      clock,
      orbits: world.orbits,
      print: () => undefined,
      records: inner.records,
      workspace: workspaceOf(inner.id, inner.root),
    });

    const unwatchOrbits =
      world.orbits.watch?.(outer.id, () => outerDelivery.wake()) ??
      (() => undefined);
    const unwatchOuterRecords = outer.records.watch(() => outerDelivery.wake());

    let innerAttempts = 0;
    const propagateResults: PropagateResult[] = [];
    const outerSeen: string[] = [];
    const gate: { holding: boolean } = { holding: true };

    innerDelivery.observe(
      TASKS,
      async (_fact, context) => {
        innerAttempts += 1;
        propagateResults.push(await context.propagate());
        if (innerAttempts === 1) {
          throw new Error("crash after propagate");
        }
      },
      { name: "flaky-forwarder" }
    );
    outerDelivery.observe(TASKS, () => undefined, { name: "outer-local" });
    outerDelivery.observe(
      TASKS,
      (fact) => {
        if (gate.holding) {
          throw new Error("outer not ready");
        }
        outerSeen.push(firstTitle(fact));
      },
      { from: "inner", name: "outer-inner" }
    );

    try {
      await outerDelivery.start();
      await innerDelivery.start();

      await inner.tasks.create({ title: "Retry and compact" });
      innerDelivery.wake();
      await innerDelivery.idle();
      await outerDelivery.idle();

      expect(innerAttempts, "first attempt threw after propagate").toBe(1);
      expect(
        outerSeen,
        "outer woke immediately without poll tick and failed"
      ).toEqual([]);

      clock.advance(2000);
      innerDelivery.wake();
      await innerDelivery.idle();
      await outerDelivery.idle();

      expect(innerAttempts, "inner retried once").toBe(2);
      expect(
        propagateResults.map((result) =>
          result.propagated ? [result.deduplicated, result.position] : null
        ),
        "retry deduplicated at position 1"
      ).toEqual([
        [false, 1],
        [true, 1],
      ]);
      expect(
        await outer.records.log.read({
          after: 0,
          from: "inner",
          source: "tasks",
        }),
        "propagated row retained while outer observer is failing"
      ).toHaveLength(1);

      gate.holding = false;
      clock.advance(5000);
      outerDelivery.wake();
      await outerDelivery.idle();

      expect(outerSeen, "outer observer received once on retry").toEqual([
        "Retry and compact",
      ]);

      clock.advance(2000);
      await outerDelivery.idle();

      expect(
        await outer.records.log.read({
          after: 0,
          from: "inner",
          source: "tasks",
        }),
        "propagated row compacted after retention"
      ).toEqual([]);
      expect(await outer.records.log.head(), "outer log head stays at 1").toBe(
        1
      );
    } finally {
      unwatchOrbits();
      unwatchOuterRecords();
      await innerDelivery.stop();
      await outerDelivery.stop();
    }
  });

  it("blocks redelivery when an inner observer retries after the outer propagated row has been compacted", async () => {
    const base = world.scratchDir("marbles-post-compact-dedupe-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "repo");

    const outer = await world.createWorkspace(outerRoot);
    const inner = await world.createWorkspace(innerRoot);

    const clock = new ManualClock(1_000_000);
    const outerDelivery = new Delivery({
      clock,
      orbits: world.orbits,
      print: () => undefined,
      records: outer.records,
      retention: 1000,
      workspace: workspaceOf(outer.id, outer.root),
    });
    const innerDelivery = new Delivery({
      clock,
      orbits: world.orbits,
      print: () => undefined,
      records: inner.records,
      retention: 60_000,
      workspace: workspaceOf(inner.id, inner.root),
    });

    const unwatchOrbits =
      world.orbits.watch?.(outer.id, () => outerDelivery.wake()) ??
      (() => undefined);
    const unwatchOuterRecords = outer.records.watch(() => outerDelivery.wake());

    let innerAttempts = 0;
    const propagateResults: PropagateResult[] = [];
    const outerSeen: string[] = [];

    innerDelivery.observe(
      TASKS,
      async (_fact, context) => {
        innerAttempts += 1;
        propagateResults.push(await context.propagate());
        if (innerAttempts === 1) {
          throw new Error("crash after propagate");
        }
      },
      { name: "flaky-forwarder" }
    );
    outerDelivery.observe(
      TASKS,
      (fact) => {
        outerSeen.push(firstTitle(fact));
      },
      { from: "inner", name: "outer-inner" }
    );

    try {
      await outerDelivery.start();
      await innerDelivery.start();

      await inner.tasks.create({ title: "Compact before retry" });
      innerDelivery.wake();
      await innerDelivery.idle();
      await outerDelivery.idle();

      expect(innerAttempts, "first attempt threw after propagate").toBe(1);
      expect(outerSeen, "outer received first propagation").toEqual([
        "Compact before retry",
      ]);

      clock.advance(2000);
      await outerDelivery.idle();

      expect(
        await outer.records.log.read({
          after: 0,
          from: "inner",
          source: "tasks",
        }),
        "outer propagated row compacted"
      ).toEqual([]);
      expect(await outer.records.log.head(), "outer head is 1").toBe(1);

      innerDelivery.wake();
      await innerDelivery.idle();
      await outerDelivery.idle();

      expect(innerAttempts, "inner retried after outer compaction").toBe(2);
      expect(
        propagateResults.map((result) =>
          result.propagated ? [result.deduplicated, result.position] : null
        ),
        "post-compaction retry deduplicated at original position 1"
      ).toEqual([
        [false, 1],
        [true, 1],
      ]);
      expect(
        await outer.records.log.head(),
        "outer head did not advance on duplicate"
      ).toBe(1);
      expect(outerSeen, "outer observer was not called twice").toEqual([
        "Compact before retry",
      ]);
    } finally {
      unwatchOrbits();
      unwatchOuterRecords();
      await innerDelivery.stop();
      await outerDelivery.stop();
    }
  });

  it("refuses propagation from a paused handler after stop({ grace: 0 }) and origin compaction, and rejects compacted rows directly", async () => {
    const base = world.scratchDir("marbles-paused-compacted-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "repo");

    const outer = await world.createWorkspace(outerRoot);
    const inner = await world.createWorkspace(innerRoot);

    const clock = new ManualClock(Date.now());
    const outerDelivery = new Delivery({
      clock,
      orbits: world.orbits,
      print: () => undefined,
      records: outer.records,
      retention: 1000,
      workspace: workspaceOf(outer.id, outer.root),
    });
    const innerDelivery = new Delivery({
      clock,
      orbits: world.orbits,
      print: () => undefined,
      records: inner.records,
      retention: 1000,
      workspace: workspaceOf(inner.id, inner.root),
    });

    const unwatchOrbits =
      world.orbits.watch?.(outer.id, () => outerDelivery.wake()) ??
      (() => undefined);

    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const outerSeen: string[] = [];
    let resumedError: unknown;

    innerDelivery.observe(
      TASKS,
      async (_fact, context) => {
        const first = await context.propagate();
        expect(first, "initial propagation appended").toMatchObject({
          deduplicated: false,
          position: 1,
          propagated: true,
        });
        paused.resolve();
        await resume.promise;
        try {
          await context.propagate();
        } catch (error) {
          resumedError = error;
        }
      },
      { name: "pausing-forwarder" }
    );
    outerDelivery.observe(
      TASKS,
      (fact) => {
        outerSeen.push(firstTitle(fact));
      },
      { from: "inner", name: "outer-inbox" }
    );

    let replacement: Delivery | undefined;
    try {
      await outerDelivery.start();
      await innerDelivery.start();

      await inner.tasks.create({ title: "Paused fact" });
      innerDelivery.wake();
      await paused.promise;
      await outerDelivery.idle();

      expect(outerSeen, "outer delivered once").toEqual(["Paused fact"]);

      await innerDelivery.stop({ grace: 0 });

      replacement = new Delivery({
        clock,
        orbits: world.orbits,
        print: () => undefined,
        records: inner.records,
        retention: 1000,
        workspace: workspaceOf(inner.id, inner.root),
      });
      replacement.observe(TASKS, () => undefined, {
        name: "pausing-forwarder",
      });
      await replacement.start();
      await replacement.idle();

      clock.advance(2000);
      await outerDelivery.idle();
      await replacement.idle();

      expect(
        await world.propagationKeys(),
        "dedupe key pruned after origin compacted"
      ).toEqual([]);

      resume.resolve();
      await new Promise((settle) => setTimeout(settle, 0));

      expect(resumedError, "resumed paused handler rejected").toBeInstanceOf(
        Error
      );
      expect((resumedError as Error).message).toContain(inner.id);
      expect((resumedError as Error).message).toContain("1");
      expect(await outer.records.log.head(), "no duplicate row appended").toBe(
        1
      );
      expect(outerSeen, "outer observer not called twice").toEqual([
        "Paused fact",
      ]);

      await expect(
        world.orbits.propagate({
          fact: {
            at: new Date(clock.now()).toISOString(),
            id: "compacted-direct",
            type: "tasks.changed",
          },
          fromPosition: 1,
          fromWorkspace: workspaceOf(inner.id, inner.root),
          origin: {
            position: 1,
            workspace: workspaceOf(inner.id, inner.root),
          },
          recordedAt: clock.now(),
          runId: null,
          source: "tasks",
        }),
        "atomic ChangeLog.propagate rejects a compacted source row"
      ).rejects.toThrow(
        `cannot propagate change 1 from workspace ${inner.id}: fact is no longer retained`
      );
      expect(
        await outer.records.log.head(),
        "outer log stayed at position 1"
      ).toBe(1);
    } finally {
      resume.resolve();
      unwatchOrbits();
      await replacement?.stop();
      await innerDelivery.stop();
      await outerDelivery.stop();
    }
  });
});

describe("memory log generation parity guards", () => {
  it("does not swallow new facts at position 1 when an inner MemoryChangeLog is re-created", async () => {
    const orbits = new MemoryOrbits();
    const outer = new MemoryWorkspaceRecords({ workspaceId: "outer" });
    const innerFirst = new MemoryWorkspaceRecords({ workspaceId: "inner" });
    orbits.register({ id: "outer", root: "/code" }, outer.log);
    orbits.register({ id: "inner", root: "/code/repo" }, innerFirst.log);

    const clock = new ManualClock(Date.now());
    const outerDelivery = new Delivery({
      clock,
      orbits,
      print: () => undefined,
      records: outer,
      workspace: workspaceOf("outer", "/code"),
    });
    const innerFirstDelivery = new Delivery({
      clock,
      orbits,
      print: () => undefined,
      records: innerFirst,
      workspace: workspaceOf("inner", "/code/repo"),
    });

    const outerSeen: string[] = [];
    const results: PropagateResult[] = [];
    const unwatchOuter = orbits.watch("outer", () => outerDelivery.wake());

    outerDelivery.observe(
      TASKS,
      (fact) => {
        outerSeen.push(firstTitle(fact));
      },
      { from: "inner", name: "outer-inbox" }
    );
    innerFirstDelivery.observe(
      TASKS,
      async (_fact, context) => {
        results.push(await context.propagate());
      },
      { name: "inner-up" }
    );

    let innerSecond: MemoryWorkspaceRecords | undefined;
    let innerSecondDelivery: Delivery | undefined;

    try {
      await outerDelivery.start();
      await innerFirstDelivery.start();

      const firstTasks = new Tasks({ store: innerFirst.taskStore });
      await firstTasks.create({ title: "First generation task" });
      innerFirstDelivery.wake();
      await innerFirstDelivery.idle();
      await outerDelivery.idle();

      expect(results[0], "first generation appended at position 1").toEqual({
        deduplicated: false,
        position: 1,
        propagated: true,
        target: workspaceOf("outer", "/code"),
      });

      await innerFirstDelivery.stop();
      await innerFirst.close();

      innerSecond = new MemoryWorkspaceRecords({ workspaceId: "inner" });
      orbits.register({ id: "inner", root: "/code/repo" }, innerSecond.log);
      innerSecondDelivery = new Delivery({
        clock,
        orbits,
        print: () => undefined,
        records: innerSecond,
        workspace: workspaceOf("inner", "/code/repo"),
      });
      innerSecondDelivery.observe(
        TASKS,
        async (_fact, context) => {
          results.push(await context.propagate());
        },
        { name: "inner-up" }
      );
      await innerSecondDelivery.start();

      const secondTasks = new Tasks({ store: innerSecond.taskStore });
      await secondTasks.create({ title: "Second generation task" });
      innerSecondDelivery.wake();
      await innerSecondDelivery.idle();
      await outerDelivery.idle();

      expect(
        results[1],
        "re-created inner log at position 1 is not deduplicated against predecessor"
      ).toEqual({
        deduplicated: false,
        position: 2,
        propagated: true,
        target: workspaceOf("outer", "/code"),
      });
      expect(outerSeen, "outer received both facts").toEqual([
        "First generation task",
        "Second generation task",
      ]);
    } finally {
      unwatchOuter();
      await innerSecondDelivery?.stop();
      await innerSecond?.close();
      await innerFirstDelivery.stop();
      await outerDelivery.stop();
      await outer.close();
    }
  });
});
