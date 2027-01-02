import { SQLITE_D1_MAX_PARAMETERS } from "@foundry/lib/sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DatabaseDeliveryStore,
  type DatabaseDeliveryStoreOptions,
} from "~/database/changes";
import type { StoreDatabase } from "~/database/types";
import { DELIVERY_POLL_MS, Delivery } from "~/lib/events";
import { TASKS } from "~/lib/events/source";
import {
  ABANDONED_DELIVERY_ERROR,
  MemoryDeliveryStore,
} from "~/lib/events/store";
import { ManualClock } from "./helpers/clock";
import {
  type DeliveryStoreHarness,
  describeDeliveryStore,
} from "./helpers/delivery-store";
import type { TestMachine } from "./helpers/records";
import { testMachine } from "./helpers/records";

let machine: TestMachine;
let scopeCounter = 0;

beforeAll(async () => {
  machine = await testMachine();
});

afterAll(() => {
  machine.close();
});

describeDeliveryStore("MemoryDeliveryStore", () => {
  const store = new MemoryDeliveryStore();
  return {
    forScope: (scope, options) => store.forScope(scope, options),
  };
});

describeDeliveryStore(
  "DatabaseDeliveryStore",
  async (): Promise<DeliveryStoreHarness> => {
    const isolated = await testMachine();
    return {
      close: () => {
        isolated.close();
      },
      forScope: (scope, options) =>
        new DatabaseDeliveryStore({
          database: isolated.database.database,
          ...(options?.onWake === undefined ? {} : { onWake: options.onWake }),
          ...(options?.ownerId === undefined
            ? {}
            : { ownerId: options.ownerId }),
          scope,
        }),
    };
  }
);

describe("DatabaseDeliveryStore batch-only and D1 parameter guards", () => {
  it("never opens an interactive transaction and stays within D1 parameter limits", async () => {
    const raw = machine.database.database;
    const noTransactions = new Proxy(raw, {
      get(target, property) {
        if (property === "transaction") {
          return () => {
            throw new Error(
              "interactive transaction is forbidden in DeliveryStore"
            );
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as StoreDatabase;

    scopeCounter += 1;
    const scope = `batch-only-${String(scopeCounter)}`;
    const receiverScope = `batch-receiver-${String(scopeCounter)}`;
    const options: DatabaseDeliveryStoreOptions = {
      database: noTransactions,
      maxParameters: SQLITE_D1_MAX_PARAMETERS,
      scope,
    };
    const store = new DatabaseDeliveryStore(options);
    const receiver = new DatabaseDeliveryStore({
      ...options,
      scope: receiverScope,
    });

    const observers = Array.from({ length: 30 }, (_, index) => ({
      name: `obs-${String(index)}`,
      source: "tasks",
      types: null,
    }));
    const events = Array.from({ length: 20 }, (_, index) => ({
      data: { index },
      id: `ev-${String(index)}`,
      scope,
      timestamp: new Date(0).toISOString(),
      type: "tasks.changed",
    }));

    expect((await store.claimLease(1000, 10_000)).kind).toBe("claimed");
    expect(await store.renewLease(2000, 10_000)).not.toBeNull();
    expect(await store.syncObservers(observers, 2000)).toBe(true);
    expect(await store.record("tasks", events, [scope], 2000)).toEqual([scope]);

    const claimed = await store.claimNext(
      { name: "obs-0", source: "tasks" },
      2000
    );
    expect(claimed).toMatchObject({ id: "ev-0", kind: "claimed" });
    expect(
      await store.addReceiver({ id: "ev-0", scope }, receiverScope, 2100)
    ).toBe(true);
    expect(
      await store.releaseClaim(
        { name: "obs-0", source: "tasks" },
        { id: "ev-0", scope },
        1,
        2200
      )
    ).toBe(true);
    const claimedAgain = await store.claimNext(
      { name: "obs-0", source: "tasks" },
      2200
    );
    expect(claimedAgain).toMatchObject({ id: "ev-0", kind: "claimed" });
    expect(
      await store.recordOutcome(
        { name: "obs-0", source: "tasks" },
        { id: "ev-0", scope },
        { error: "nope", failedAt: 2300, kind: "failed" },
        2300
      )
    ).toBe(true);

    expect(await store.observers()).toHaveLength(30);
    expect(await store.failed()).toHaveLength(1);
    expect((await store.status()).observers).toHaveLength(30);
    expect(await store.pruneFailed(1000, 2400)).toBe(0);

    expect((await receiver.claimLease(2500, 10_000)).kind).toBe("claimed");
    expect(
      await receiver.syncObservers(
        [{ name: "recv-obs", source: "tasks", types: null }],
        2500
      )
    ).toBe(true);
    expect(
      await receiver.claimNext({ name: "recv-obs", source: "tasks" }, 2500)
    ).toMatchObject({ id: "ev-0", kind: "claimed", scope });

    await receiver.releaseLease();
    await store.releaseLease();
  });
});

describe.each(["memory", "sqlite"] as const)(
  "Delivery lease heartbeat and expiry takeover (%s)",
  (backend) => {
    function openPair(scope: string) {
      if (backend === "memory") {
        const hub = new MemoryDeliveryStore();
        return {
          a: hub.forScope(scope, { ownerId: "worker-a" }),
          b: hub.forScope(scope, { ownerId: "worker-b" }),
          scope,
        };
      }
      scopeCounter += 1;
      const uniqueScope = `delivery-lease-${scope}-${String(scopeCounter)}`;
      return {
        a: new DatabaseDeliveryStore({
          database: machine.database.database,
          ownerId: "worker-a",
          scope: uniqueScope,
        }),
        b: new DatabaseDeliveryStore({
          database: machine.database.database,
          ownerId: "worker-b",
          scope: uniqueScope,
        }),
        scope: uniqueScope,
      };
    }

    it("renews lease while running and hands over after lease expiry without redelivering abandoned attempts", async () => {
      const clock = new ManualClock(10_000);
      const { a, b, scope: renewScope } = openPair("renew");
      const releaseLong = Promise.withResolvers<void>();
      const enteredLong = Promise.withResolvers<void>();
      const seenA: string[] = [];
      const seenB: string[] = [];
      let renewWaiter: (() => void) | undefined;
      let renewCount = 0;
      const originalRenew = a.renewLease.bind(a);
      a.renewLease = async (now, ttlMs) => {
        const result = await originalRenew(now, ttlMs);
        renewCount += 1;
        renewWaiter?.();
        renewWaiter = undefined;
        return result;
      };

      const dA = new Delivery({
        clock,
        leaseHeartbeatMs: 1000,
        leaseTtlMs: 3000,
        print: () => undefined,
        store: a,
      });
      dA.observe(
        TASKS,
        async (event) => {
          seenA.push(event.id);
          enteredLong.resolve();
          await releaseLong.promise;
        },
        { name: "worker", timeout: 60_000 }
      );
      const dB = new Delivery({
        clock,
        leaseTtlMs: 3000,
        print: () => undefined,
        store: b,
      });
      dB.observe(
        TASKS,
        (event) => {
          seenB.push(event.id);
        },
        { name: "worker" }
      );

      await dA.start();
      await dB.start();
      await a.record(
        "tasks",
        [
          {
            data: {},
            id: "long-1",
            scope: renewScope,
            timestamp: "2026-01-01T00:00:00.000Z",
            type: "tasks.changed",
          },
        ],
        [renewScope],
        clock.now()
      );
      dA.wake();
      await enteredLong.promise;

      for (let beat = 0; beat < 5; beat += 1) {
        const nextBeat = new Promise<void>((resolve) => {
          renewWaiter = resolve;
        });
        clock.advance(1000);
        await nextBeat;
        await dB.idle();
      }
      expect(renewCount).toBe(5);
      expect(
        seenB,
        "peer never takes over while heartbeat renews lease"
      ).toEqual([]);

      releaseLong.resolve();
      await dA.idle();
      expect(seenA).toEqual(["long-1"]);
      expect(await a.failed()).toEqual([]);

      await dA.stop();
      await dB.stop();

      const {
        a: stuckStore,
        b: successorStore,
        scope: stuckScope,
      } = openPair("expire");
      const stuckEntered = Promise.withResolvers<void>();
      const stuckRelease = Promise.withResolvers<void>();
      const successorSeen: string[] = [];

      const stuck = new Delivery({
        clock,
        leaseHeartbeatMs: 0,
        leaseTtlMs: 2000,
        print: () => undefined,
        store: stuckStore,
      });
      stuck.observe(
        TASKS,
        async () => {
          stuckEntered.resolve();
          await stuckRelease.promise;
        },
        { name: "worker", timeout: 60_000 }
      );
      const successor = new Delivery({
        clock,
        leaseTtlMs: 2000,
        print: () => undefined,
        store: successorStore,
      });
      successor.observe(
        TASKS,
        (event) => {
          successorSeen.push(event.id);
        },
        { name: "worker" }
      );

      await stuck.start();
      await successor.start();
      await stuckStore.record(
        "tasks",
        [
          {
            data: {},
            id: "abandoned-1",
            scope: stuckScope,
            timestamp: "2026-01-01T00:00:00.000Z",
            type: "tasks.changed",
          },
        ],
        [stuckScope],
        clock.now()
      );
      stuck.wake();
      await stuckEntered.promise;

      clock.advance(2000 + DELIVERY_POLL_MS);
      await successor.idle();

      expect(
        await successorStore.failed(),
        "abandoned attempt marked failed"
      ).toEqual([
        expect.objectContaining({
          attempts: 1,
          eventId: "abandoned-1",
          lastError: ABANDONED_DELIVERY_ERROR,
          observer: "worker",
        }),
      ]);

      stuckRelease.resolve();
      await stuckStore.record(
        "tasks",
        [
          {
            data: {},
            id: "after-takeover",
            scope: stuckScope,
            timestamp: "2026-01-01T00:00:00.000Z",
            type: "tasks.changed",
          },
        ],
        [stuckScope],
        clock.now()
      );
      successor.wake();
      await successor.idle();
      expect(successorSeen, "successor delivers only new events").toEqual([
        "after-takeover",
      ]);

      await stuck.stop({ grace: 0 });
      await successor.stop();
    });
  }
);
