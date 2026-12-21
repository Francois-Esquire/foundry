import { describe, expect, it } from "vitest";
import type { MarblesEvent } from "~/lib/events/source";
import type { DeliveryStore } from "~/lib/events/store";
import { ABANDONED_DELIVERY_ERROR } from "~/lib/events/store";

export interface DeliveryStoreHarness {
  close?(): Promise<void> | void;
  forScope(
    scope: string,
    options?: {
      readonly onWake?: (receiver: string) => void;
      readonly ownerId?: string;
    }
  ): DeliveryStore;
}

function makeEvent(
  id: string,
  scope: string,
  type = "tasks.changed",
  data: Readonly<Record<string, unknown>> = {}
): MarblesEvent {
  return {
    data,
    id,
    scope,
    timestamp: new Date(0).toISOString(),
    type,
  };
}

export function describeDeliveryStore(
  name: string,
  open: () => Promise<DeliveryStoreHarness> | DeliveryStoreHarness
): void {
  describe(`${name} conformance`, () => {
    it("claims, renews, expires, takes over, and fences delivery leases across owners and scopes", async () => {
      const harness = await open();
      try {
        const ownerA = harness.forScope("ws-lease", { ownerId: "owner-a" });
        const ownerB = harness.forScope("ws-lease", { ownerId: "owner-b" });
        const otherScope = harness.forScope("ws-other", { ownerId: "owner-b" });

        await expect(ownerA.claimLease(1000, 0)).rejects.toThrow(RangeError);
        await expect(ownerA.claimLease(1000, Number.NaN)).rejects.toThrow(
          RangeError
        );
        expect(
          await ownerA.renewLease(1000, 5000),
          "renew before claim"
        ).toBeNull();
        expect(
          await ownerA.syncObservers([], 1000),
          "sync refused before claim"
        ).toBe(false);
        expect(
          await ownerA.claimNext({ name: "obs", source: "tasks" }, 1000),
          "claimNext refused before claim"
        ).toEqual({ kind: "unclaimed" });

        const claimedA = await ownerA.claimLease(1000, 5000);
        expect(claimedA, "first owner claims lease").toEqual({
          kind: "claimed",
          lease: {
            claimedAt: 1000,
            expiresAt: 6000,
            leaseId: expect.any(String),
            ownerId: "owner-a",
          },
        });
        expect(
          await ownerB.claimLease(2000, 5000),
          "second owner sees active holder"
        ).toEqual({
          expiresAt: 6000,
          holder: "owner-a",
          kind: "held",
        });
        expect(
          (await otherScope.claimLease(2000, 5000)).kind,
          "other scope claims independently"
        ).toBe("claimed");

        const renewed = await ownerA.renewLease(4000, 5000);
        expect(renewed, "owner renews before expiry").toMatchObject({
          expiresAt: 9000,
          ownerId: "owner-a",
        });
        expect(
          await ownerB.claimLease(7000, 5000),
          "still held after renewal"
        ).toEqual({
          expiresAt: 9000,
          holder: "owner-a",
          kind: "held",
        });

        expect(
          await ownerA.renewLease(9000, 5000),
          "renewal refused at exact expiry"
        ).toBeNull();
        expect(
          await ownerA.syncObservers(
            [{ name: "obs", source: "tasks", types: null }],
            9000
          ),
          "sync refused after expiry"
        ).toBe(false);

        const reclaimedA = await ownerA.claimLease(9000, 1000);
        expect(reclaimedA.kind, "reclaim succeeds after expiry").toBe(
          "claimed"
        );
        expect(
          await ownerA.syncObservers(
            [{ name: "obs", source: "tasks", types: null }],
            9000
          )
        ).toBe(true);
        await ownerA.record(
          "tasks",
          [makeEvent("ev-1", "ws-lease")],
          ["ws-lease"],
          9000
        );

        const takenB = await ownerB.claimLease(10_000, 5000);
        expect(takenB.kind, "second owner takes over expired lease").toBe(
          "claimed"
        );
        expect(
          await ownerA.claimNext({ name: "obs", source: "tasks" }, 10_000),
          "stale owner fenced on claimNext"
        ).toEqual({ kind: "unclaimed" });
        expect(
          await ownerA.releaseClaim(
            { name: "obs", source: "tasks" },
            { id: "ev-1", scope: "ws-lease" },
            1,
            10_000
          ),
          "stale owner fenced on releaseClaim"
        ).toBe(false);
        expect(
          await ownerA.recordOutcome(
            { name: "obs", source: "tasks" },
            { id: "ev-1", scope: "ws-lease" },
            { kind: "succeeded" },
            10_000
          ),
          "stale owner fenced on recordOutcome"
        ).toBe(false);
        expect(
          await ownerA.addReceiver(
            { id: "ev-1", scope: "ws-lease" },
            "ws-other",
            10_000
          ),
          "stale owner fenced on addReceiver"
        ).toBe(false);

        await ownerA.releaseLease();
        expect(
          await ownerB.renewLease(11_000, 5000),
          "stale release never drops current owner's lease"
        ).not.toBeNull();
        await ownerB.releaseLease();
        expect(
          (await ownerA.claimLease(11_000, 5000)).kind,
          "reclaim succeeds immediately after release"
        ).toBe("claimed");
        await ownerA.releaseLease();
        await otherScope.releaseLease();
      } finally {
        await harness.close?.();
      }
    });

    it("delivers in recordedAt and sequence order, steps aside on retry, releases unrun claims, and deletes or retains on settlement", async () => {
      const harness = await open();
      try {
        const woken: string[] = [];
        const storeA = harness.forScope("ws-a", {
          onWake: (receiver) => woken.push(receiver),
        });
        const storeB = harness.forScope("ws-b", {
          onWake: (receiver) => woken.push(receiver),
        });
        expect((await storeA.claimLease(100, 10_000)).kind).toBe("claimed");
        expect((await storeB.claimLease(100, 10_000)).kind).toBe("claimed");
        await storeA.syncObservers(
          [
            { name: "alpha", source: "tasks", types: ["tasks.wanted"] },
            { name: "beta", source: "tasks", types: null },
          ],
          100
        );
        await storeB.syncObservers(
          [{ name: "obs-b", source: "tasks", types: null }],
          100
        );

        expect(
          await storeA.record(
            "tasks",
            [
              makeEvent("e1", "ws-a", "tasks.wanted", { n: 1 }),
              makeEvent("e2", "ws-a", "tasks.wanted", { n: 2 }),
              makeEvent("e3", "ws-a", "tasks.other", { n: 3 }),
            ],
            ["ws-a", "ws-b"],
            200
          ),
          "record wakes matching receivers"
        ).toEqual(["ws-a", "ws-b"]);
        expect(woken).toEqual(["ws-a", "ws-b"]);

        const firstAlpha = await storeA.claimNext(
          { name: "alpha", source: "tasks" },
          200
        );
        expect(firstAlpha, "first claimed in sequence order").toMatchObject({
          attempts: 1,
          id: "e1",
          kind: "claimed",
          scope: "ws-a",
        });

        expect(
          await storeA.releaseClaim(
            { name: "alpha", source: "tasks" },
            { id: "e1", scope: "ws-a" },
            1,
            210
          )
        ).toBe(true);
        const reclaimedFirst = await storeA.claimNext(
          { name: "alpha", source: "tasks" },
          220
        );
        expect(
          reclaimedFirst,
          "released first attempt restored to pending with attempt 1"
        ).toMatchObject({
          attempts: 1,
          id: "e1",
          kind: "claimed",
        });

        expect(
          await storeA.recordOutcome(
            { name: "alpha", source: "tasks" },
            { id: "e1", scope: "ws-a" },
            { error: "temp", kind: "retry", retryAt: 500 },
            230
          )
        ).toBe(true);

        const secondAlpha = await storeA.claimNext(
          { name: "alpha", source: "tasks" },
          240
        );
        expect(
          secondAlpha,
          "steps aside to e2 while e1 waits for retry"
        ).toMatchObject({
          attempts: 1,
          id: "e2",
          kind: "claimed",
        });
        await storeA.recordOutcome(
          { name: "alpha", source: "tasks" },
          { id: "e2", scope: "ws-a" },
          { kind: "succeeded" },
          250
        );
        expect(
          await storeA.claimNext({ name: "alpha", source: "tasks" }, 260),
          "idle returns soonest nextRetryAt and skips unmatched e3"
        ).toEqual({ kind: "idle", nextRetryAt: 500 });

        const retryAlpha = await storeA.claimNext(
          { name: "alpha", source: "tasks" },
          500
        );
        expect(retryAlpha, "retry claimed when due").toMatchObject({
          attempts: 2,
          id: "e1",
          kind: "claimed",
        });
        expect(
          await storeA.releaseClaim(
            { name: "alpha", source: "tasks" },
            { id: "e1", scope: "ws-a" },
            2,
            510
          )
        ).toBe(true);
        const retryAgain = await storeA.claimNext(
          { name: "alpha", source: "tasks" },
          510
        );
        expect(
          retryAgain,
          "released retry restores attempt count and remains due"
        ).toMatchObject({
          attempts: 2,
          id: "e1",
          kind: "claimed",
        });
        await storeA.recordOutcome(
          { name: "alpha", source: "tasks" },
          { id: "e1", scope: "ws-a" },
          { error: "permanent", failedAt: 520, kind: "failed" },
          520
        );
        await storeA.recordOutcome(
          { name: "alpha", source: "tasks" },
          { id: "e1", scope: "ws-a" },
          { kind: "succeeded" },
          530
        );

        for (const expectedId of ["e1", "e2", "e3"]) {
          const item = await storeA.claimNext(
            { name: "beta", source: "tasks" },
            540
          );
          expect(item).toMatchObject({ id: expectedId, kind: "claimed" });
          await storeA.recordOutcome(
            { name: "beta", source: "tasks" },
            { id: expectedId, scope: "ws-a" },
            { kind: "succeeded" },
            550
          );
          const itemB = await storeB.claimNext(
            { name: "obs-b", source: "tasks" },
            560
          );
          expect(itemB).toMatchObject({ id: expectedId, kind: "claimed" });
          await storeB.recordOutcome(
            { name: "obs-b", source: "tasks" },
            { id: expectedId, scope: "ws-a" },
            { kind: "succeeded" },
            570
          );
        }

        expect(
          await storeA.status(),
          "status reports failure and zero pending"
        ).toEqual({
          failedDeliveries: [
            {
              attempts: 2,
              eventId: "e1",
              eventType: "tasks.wanted",
              failedAt: 520,
              lastError: "permanent",
              observer: "alpha",
              scope: "ws-a",
              source: "tasks",
            },
          ],
          observers: [
            {
              failed: 1,
              name: "alpha",
              pending: 0,
              source: "tasks",
              types: ["tasks.wanted"],
            },
            {
              failed: 0,
              name: "beta",
              pending: 0,
              source: "tasks",
              types: null,
            },
          ],
        });
        expect(await storeB.failed()).toEqual([]);
        expect(
          await storeA.addReceiver({ id: "e1", scope: "ws-a" }, "ws-late", 600),
          "addReceiver on terminal failed event is a no-op"
        ).toBe(true);
        const late = harness.forScope("ws-late");
        await late.claimLease(600, 10_000);
        await late.syncObservers(
          [{ name: "late-obs", source: "tasks", types: null }],
          600
        );
        expect(
          await late.claimNext({ name: "late-obs", source: "tasks" }, 600),
          "terminal failed event never reopens for new receiver"
        ).toEqual({ kind: "idle", nextRetryAt: null });

        await storeA.releaseLease();
        await storeB.releaseLease();
        await late.releaseLease();
      } finally {
        await harness.close?.();
      }
    });

    it("handles propagation across never-synced, synced, and zero-observer scopes, observer reconciliation, and scoped retention pruning", async () => {
      const harness = await open();
      try {
        const woken: string[] = [];
        const inner = harness.forScope("ws-inner", {
          onWake: (receiver) => woken.push(receiver),
        });
        const neverSynced = harness.forScope("ws-never");
        const zeroParent = harness.forScope("ws-zero");
        const offlineExpire = harness.forScope("ws-offline");
        const activeOuter = harness.forScope("ws-active");

        await inner.claimLease(100, 100_000);
        await zeroParent.claimLease(100, 100_000);
        await activeOuter.claimLease(100, 100_000);
        await inner.syncObservers(
          [
            { name: "keep", source: "tasks", types: null },
            { name: "drop", source: "tasks", types: null },
          ],
          100
        );
        await zeroParent.syncObservers([], 100);
        await activeOuter.syncObservers(
          [{ name: "outer-obs", source: "tasks", types: null }],
          100
        );

        await inner.record(
          "tasks",
          [
            makeEvent("ev-prop", "ws-inner"),
            makeEvent("ev-abandoned", "ws-inner"),
          ],
          ["ws-inner"],
          200
        );

        const c1 = await inner.claimNext(
          { name: "keep", source: "tasks" },
          200
        );
        expect(c1).toMatchObject({ id: "ev-prop", kind: "claimed" });
        await inner.addReceiver(
          { id: "ev-prop", scope: "ws-inner" },
          "ws-never",
          210
        );
        await inner.addReceiver(
          { id: "ev-prop", scope: "ws-inner" },
          "ws-never",
          215
        );
        await inner.addReceiver(
          { id: "ev-prop", scope: "ws-inner" },
          "ws-zero",
          220
        );
        await inner.addReceiver(
          { id: "ev-prop", scope: "ws-inner" },
          "ws-offline",
          225
        );
        await inner.addReceiver(
          { id: "ev-prop", scope: "ws-inner" },
          "ws-active",
          230
        );
        expect(
          woken,
          "woke only synced receiver with matching observer"
        ).toContain("ws-active");
        expect(woken).not.toContain("ws-never");
        expect(woken).not.toContain("ws-zero");

        const outerClaimed = await activeOuter.claimNext(
          { name: "outer-obs", source: "tasks" },
          240
        );
        expect(
          outerClaimed,
          "active outer claims propagated event"
        ).toMatchObject({
          id: "ev-prop",
          kind: "claimed",
          scope: "ws-inner",
        });

        await inner.recordOutcome(
          { name: "keep", source: "tasks" },
          { id: "ev-prop", scope: "ws-inner" },
          { kind: "succeeded" },
          250
        );
        const c2 = await inner.claimNext(
          { name: "keep", source: "tasks" },
          260
        );
        expect(c2).toMatchObject({ id: "ev-abandoned", kind: "claimed" });

        await inner.syncObservers(
          [{ name: "keep", source: "tasks", types: null }],
          300
        );
        expect(
          await inner.failed(),
          "sync marks running attempt abandoned and drops removed observer pending rows"
        ).toEqual([
          {
            attempts: 1,
            eventId: "ev-abandoned",
            eventType: "tasks.changed",
            failedAt: 300,
            lastError: ABANDONED_DELIVERY_ERROR,
            observer: "keep",
            scope: "ws-inner",
            source: "tasks",
          },
        ]);

        await neverSynced.claimLease(350, 100_000);
        await neverSynced.syncObservers(
          [{ name: "late-parent", source: "tasks", types: null }],
          350
        );
        const neverClaimed = await neverSynced.claimNext(
          { name: "late-parent", source: "tasks" },
          360
        );
        expect(
          neverClaimed,
          "never-synced scope receives held event on first sync"
        ).toMatchObject({
          id: "ev-prop",
          kind: "claimed",
          scope: "ws-inner",
        });
        await neverSynced.recordOutcome(
          { name: "late-parent", source: "tasks" },
          { id: "ev-prop", scope: "ws-inner" },
          { kind: "succeeded" },
          370
        );

        await zeroParent.syncObservers(
          [{ name: "added-later", source: "tasks", types: null }],
          380
        );
        expect(
          await zeroParent.claimNext(
            { name: "added-later", source: "tasks" },
            390
          ),
          "zero-observer scope accepted immediately and never replays history"
        ).toEqual({ kind: "idle", nextRetryAt: null });

        expect(
          await activeOuter.pruneFailed(1000, 2000),
          "other workspace pruning never deletes inner's failed event or its own running delivery"
        ).toBe(0);
        expect(await inner.failed()).toHaveLength(1);

        expect(
          await inner.pruneFailed(250, 2000),
          "prunes expired offline receiver without dropping active outer or newer failure"
        ).toBe(1);
        expect(await inner.failed()).toHaveLength(1);

        await activeOuter.recordOutcome(
          { name: "outer-obs", source: "tasks" },
          { id: "ev-prop", scope: "ws-inner" },
          { kind: "succeeded" },
          2100
        );
        await offlineExpire.claimLease(2200, 100_000);
        await offlineExpire.syncObservers(
          [{ name: "too-late", source: "tasks", types: null }],
          2200
        );
        expect(
          await offlineExpire.claimNext(
            { name: "too-late", source: "tasks" },
            2200
          ),
          "expired offline receiver dropped before it ever started"
        ).toEqual({ kind: "idle", nextRetryAt: null });

        expect(
          await inner.pruneFailed(300, 2300),
          "prunes expired failed event"
        ).toBe(1);
        expect(await inner.failed()).toEqual([]);

        await inner.releaseLease();
        await neverSynced.releaseLease();
        await zeroParent.releaseLease();
        await offlineExpire.releaseLease();
        await activeOuter.releaseLease();
      } finally {
        await harness.close?.();
      }
    });

    it("preserves special prototype property names as scopes and observer names", async () => {
      const harness = await open();
      try {
        const proto = harness.forScope("__proto__");
        await proto.claimLease(10, 10_000);
        await proto.syncObservers(
          [
            { name: "__proto__", source: "tasks", types: null },
            { name: "constructor", source: "tasks", types: null },
          ],
          10
        );
        await proto.record(
          "tasks",
          [makeEvent("ev-proto", "__proto__")],
          ["__proto__"],
          20
        );
        const claimed = await proto.claimNext(
          { name: "constructor", source: "tasks" },
          20
        );
        expect(claimed).toMatchObject({
          id: "ev-proto",
          kind: "claimed",
          scope: "__proto__",
        });
        await proto.recordOutcome(
          { name: "constructor", source: "tasks" },
          { id: "ev-proto", scope: "__proto__" },
          { error: "boom", failedAt: 30, kind: "failed" },
          30
        );
        expect(await proto.failed()).toEqual([
          expect.objectContaining({
            observer: "constructor",
            scope: "__proto__",
          }),
        ]);
        await proto.releaseLease();
      } finally {
        await harness.close?.();
      }
    });
  });
}
