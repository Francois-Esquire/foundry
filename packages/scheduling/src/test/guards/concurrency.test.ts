import {
  CursorConflictError,
  DispatchError,
  evaluateDueSchedules,
  type Occurrence,
  pauseSchedule,
  recordSettlement,
  registerSchedule,
  type ScheduleDispatchService,
  type SchedulerOwner,
  triggerScheduleNow,
} from "@foundry/scheduling";
import type { ScheduleStoreService } from "@foundry/scheduling/store";
import { makeMemoryScheduleStore } from "@foundry/scheduling/store/memory";
import { makeSqliteScheduleStore } from "@foundry/scheduling/store/sqlite";
import { Deferred, Effect, Fiber, Ref } from "effect";
import { describe, expect, it } from "vitest";
import {
  fakeDispatch,
  inTestContext,
  keys,
  target,
} from "../helpers/scheduler";
import { libsqlDatabases } from "../helpers/sqlite";

const sqlite = libsqlDatabases("memory");

const stores: readonly (readonly [
  string,
  () => Promise<ScheduleStoreService>,
])[] = [
  ["memory", () => Effect.runPromise(makeMemoryScheduleStore)],
  [
    "sqlite",
    async () =>
      makeSqliteScheduleStore({
        database: await sqlite.open(),
        scope: "behavior",
      }),
  ],
];

const every = (everyMs: number) => ({ everyMs, kind: "interval" }) as const;

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const claimedBy = (
  owner: SchedulerOwner,
  id: string,
  scheduledFor: number,
  claimedAt = 0
): Occurrence => ({
  id: `${id}:${scheduledFor}`,
  scheduledFor,
  scheduleId: id,
  state: {
    claimedAt,
    kind: "claimed",
    lease: { claimedAt, owner },
  },
});

describe.each(stores)("occurrence preconditions on the %s store", (_, open) => {
  it("does not overwrite an open dispatched occurrence when synthesizing misfires", async () => {
    const store = await open();
    const dispatch = await run(fakeDispatch);
    await run(
      registerSchedule(
        store,
        { cadence: every(1000), id: "sync", overlap: "allow", target },
        { now: 0 }
      )
    );
    await run(
      triggerScheduleNow(store, dispatch.service, "sync", { now: 1000 })
    );
    const result = await run(
      evaluateDueSchedules({ dispatch: dispatch.service, now: 3000, store })
    );
    expect(result.errors).toEqual([]);
    expect((await run(store.getOccurrence("sync:1000")))?.state).toEqual({
      dispatchedAt: 1000,
      jobId: "job:sync:1000",
      kind: "dispatched",
    });
    expect((await run(store.getOccurrence("sync:2000")))?.state).toMatchObject({
      kind: "skipped",
      reason: "misfire",
    });
    expect((await run(store.getOccurrence("sync:3000")))?.state).toMatchObject({
      jobId: "job:sync:3000",
      kind: "dispatched",
    });
  });

  it("never dispatches a schedule paused or edited during evaluation or before commit", async () => {
    const inner = await open();
    const dispatch = await run(fakeDispatch);
    for (const [id, extra] of [
      ["first", { cadence: every(500) }],
      ["paused-mid-loop", {}],
      ["paused-after-claim", {}],
      ["edited-after-claim", {}],
      ["paused-misfire-skip", { misfire: "skip" as const }],
    ] as const) {
      await run(
        registerSchedule(
          inner,
          { cadence: every(1000), id, target, ...extra },
          { now: 0 }
        )
      );
    }
    let pausedAfterClaim = false;
    let editedAfterClaim = false;
    let pausedBeforeCommit = false;
    const store: ScheduleStoreService = {
      ...inner,
      claim: (occurrence, replacing, exclusive) =>
        Effect.gen(function* () {
          const won = yield* inner.claim(occurrence, replacing, exclusive);
          if (
            won &&
            !pausedAfterClaim &&
            occurrence.scheduleId === "paused-after-claim"
          ) {
            pausedAfterClaim = true;
            yield* Effect.orDie(
              pauseSchedule(inner, "paused-after-claim", { now: 2500 })
            );
          }
          if (
            won &&
            !editedAfterClaim &&
            occurrence.scheduleId === "edited-after-claim"
          ) {
            editedAfterClaim = true;
            yield* Effect.orDie(
              registerSchedule(
                inner,
                {
                  cadence: every(1000),
                  id: "edited-after-claim",
                  target: { handler: { name: "sync-v2" }, input: null },
                },
                { now: 2500 }
              )
            );
          }
          return won;
        }),
      commit: (write) =>
        Effect.gen(function* () {
          if (
            !pausedBeforeCommit &&
            write.cursors?.some((c) => c.scheduleId === "paused-misfire-skip")
          ) {
            pausedBeforeCommit = true;
            yield* Effect.orDie(
              pauseSchedule(inner, "paused-misfire-skip", { now: 2500 })
            );
          }
          return yield* inner.commit(write);
        }),
    };
    const wrappedDispatch: ScheduleDispatchService = {
      ...dispatch.service,
      submit: (request) =>
        Effect.gen(function* () {
          if (request.scheduleId === "first") {
            yield* Effect.orDie(
              pauseSchedule(inner, "paused-mid-loop", { now: 2500 })
            );
          }
          return yield* dispatch.service.submit(request);
        }),
    };
    const result = await run(
      evaluateDueSchedules({ dispatch: wrappedDispatch, now: 2500, store })
    );
    const submitted = await run(Ref.get(dispatch.submitted));
    expect(result.errors).toEqual([]);
    expect(keys(submitted).sort()).toEqual([
      "edited-after-claim:2000",
      "first:2500",
    ]);
    expect(
      submitted.find((r) => r.scheduleId === "edited-after-claim")?.target
        .handler.name,
      "edited schedule dispatched with updated target"
    ).toBe("sync-v2");
    expect(
      await run(inner.listOccurrences({ scheduleId: "paused-mid-loop" }))
    ).toEqual([]);
    expect(
      await run(inner.listOccurrences({ scheduleId: "paused-after-claim" }))
    ).toEqual([]);
    expect(
      await run(inner.listOccurrences({ scheduleId: "paused-misfire-skip" }))
    ).toEqual([]);
    expect((await run(inner.getCursor("paused-misfire-skip")))?.nextDueAt).toBe(
      1000
    );
  });

  it("prevents concurrent settlements from overwriting a terminal occurrence or promoting a settled job", async () => {
    const inner = await open();
    const result = await inTestContext(
      Effect.gen(function* () {
        const dispatch = yield* fakeDispatch;
        yield* registerSchedule(
          inner,
          { cadence: every(1000), id: "allow", overlap: "allow", target },
          { now: 0 }
        );
        for (const now of [1000, 2000, 3000]) {
          yield* evaluateDueSchedules({
            dispatch: dispatch.service,
            now,
            store: inner,
          });
        }
        yield* recordSettlement(inner, "allow:2000", "complete", {
          settledAt: 3000,
        });

        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const gated = yield* Ref.make(true);
        const slowStore: ScheduleStoreService = {
          ...inner,
          commit: (write) =>
            Effect.gen(function* () {
              if (yield* Ref.getAndSet(gated, false)) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return yield* inner.commit(write);
            }),
        };
        const firstFiber = yield* Effect.forkChild(
          recordSettlement(slowStore, "allow:1000", "complete", {
            settledAt: 2500,
          })
        );
        yield* Deferred.await(entered);
        const second = yield* recordSettlement(inner, "allow:1000", "failed", {
          settledAt: 2500,
        });
        yield* Deferred.succeed(release, undefined);
        const first = yield* Fiber.join(firstFiber);

        yield* evaluateDueSchedules({
          dispatch: dispatch.service,
          now: 4000,
          store: inner,
        });
        const promoteGate = yield* Deferred.make<void>();
        const promoteRelease = yield* Deferred.make<void>();
        const promoteArmed = yield* Ref.make(true);
        const promoteStore: ScheduleStoreService = {
          ...inner,
          commit: (write) =>
            Effect.gen(function* () {
              if (yield* Ref.getAndSet(promoteArmed, false)) {
                yield* Deferred.succeed(promoteGate, undefined);
                yield* Deferred.await(promoteRelease);
              }
              return yield* inner.commit(write);
            }),
        };
        const settleLatest = yield* Effect.forkChild(
          recordSettlement(promoteStore, "allow:4000", "complete", {
            settledAt: 3500,
          })
        );
        yield* Deferred.await(promoteGate);
        yield* recordSettlement(inner, "allow:3000", "complete", {
          settledAt: 2900,
        });
        yield* Deferred.succeed(promoteRelease, undefined);
        yield* Fiber.join(settleLatest);

        return {
          cursor: yield* inner.getCursor("allow"),
          first,
          second,
          stored: yield* inner.getOccurrence("allow:1000"),
        };
      })
    );
    expect(result.second?.state).toMatchObject({
      kind: "settled",
      outcome: "failed",
    });
    expect(result.first).toBeUndefined();
    expect(result.stored?.state).toMatchObject({
      kind: "settled",
      outcome: "failed",
    });
    expect(
      result.cursor?.activeJobId,
      "no settled job promoted"
    ).toBeUndefined();
  });

  it("defers cancel-previous until submit and commit succeed, and retries failed cancellations on the next tick", async () => {
    const inner = await open();
    const dispatch = await run(fakeDispatch);
    await run(
      registerSchedule(
        inner,
        {
          cadence: every(1000),
          id: "replace",
          overlap: "cancel-previous",
          target,
        },
        { now: 0 }
      )
    );
    await run(
      evaluateDueSchedules({
        dispatch: dispatch.service,
        now: 1000,
        store: inner,
      })
    );

    await run(Ref.set(dispatch.failNext, 1));
    const failed = await run(
      evaluateDueSchedules({
        dispatch: dispatch.service,
        now: 2000,
        store: inner,
      })
    );
    expect(failed.errors.map((e) => e.error._tag)).toEqual(["DispatchError"]);
    expect(await run(Ref.get(dispatch.cancelled))).toEqual([]);
    expect((await run(inner.getCursor("replace")))?.activeJobId).toBe(
      "job:replace:1000"
    );

    let conflicted = false;
    const conflictingStore: ScheduleStoreService = {
      ...inner,
      commit: (write) => {
        if (!conflicted && (write.occurrences?.length ?? 0) > 0) {
          conflicted = true;
          return Effect.fail(
            new CursorConflictError({ scheduleId: "replace" })
          );
        }
        return inner.commit(write);
      },
    };
    const recovered = await run(
      evaluateDueSchedules({
        dispatch: dispatch.service,
        now: 3000,
        store: conflictingStore,
      })
    );
    expect(recovered.errors).toEqual([]);
    expect(await run(Ref.get(dispatch.cancelled))).toEqual([
      "job:replace:1000",
    ]);

    const failingCancel: ScheduleDispatchService = {
      ...dispatch.service,
      cancel: () => Effect.fail(new DispatchError({ cause: "cancel down" })),
    };
    const next = await run(
      evaluateDueSchedules({ dispatch: failingCancel, now: 4000, store: inner })
    );
    expect(next.errors).toEqual([]);
    expect((await run(inner.getCursor("replace")))?.activeJobId).toBe(
      "job:replace:4000"
    );
    expect(await run(Ref.get(dispatch.cancelled))).toEqual([
      "job:replace:1000",
    ]);

    const retried = await run(
      evaluateDueSchedules({
        dispatch: dispatch.service,
        now: 4500,
        store: inner,
      })
    );
    expect(retried.errors).toEqual([]);
    expect(await run(Ref.get(dispatch.cancelled))).toEqual([
      "job:replace:1000",
      "job:replace:3000",
    ]);

    const replaceFive = await run(
      evaluateDueSchedules({ dispatch: failingCancel, now: 5000, store: inner })
    );
    expect(replaceFive.errors).toEqual([]);
    await run(dispatch.settle("job:replace:5000", "complete", 5200));
    const afterReplacementSettled = await run(
      evaluateDueSchedules({
        dispatch: dispatch.service,
        now: 5500,
        store: inner,
      })
    );
    expect(afterReplacementSettled.errors).toEqual([]);
    expect(await run(Ref.get(dispatch.cancelled))).toEqual([
      "job:replace:1000",
      "job:replace:3000",
      "job:replace:4000",
    ]);

    const replaceSix = await run(
      evaluateDueSchedules({ dispatch: failingCancel, now: 6000, store: inner })
    );
    expect(replaceSix.errors).toEqual([]);
    const replaceSeven = await run(
      evaluateDueSchedules({ dispatch: failingCancel, now: 7000, store: inner })
    );
    expect(replaceSeven.errors).toEqual([]);
    await run(
      recordSettlement(inner, "replace:7000", "complete", { settledAt: 7200 })
    );
    const afterRecordedSettlement = await run(
      evaluateDueSchedules({
        dispatch: dispatch.service,
        now: 7500,
        store: inner,
      })
    );
    expect(afterRecordedSettlement.errors).toEqual([]);
    expect(await run(Ref.get(dispatch.cancelled))).toEqual([
      "job:replace:1000",
      "job:replace:3000",
      "job:replace:4000",
      "job:replace:6000",
    ]);
  });

  it("does not delete or misfire-skip a claim renewed under the same owner during stale misfire cleanup", async () => {
    const inner = await open();
    const dispatch = await run(fakeDispatch);
    const owner: SchedulerOwner = {
      instanceId: "worker-1",
      pid: 1,
      started: "boot",
    };
    const stale = claimedBy(owner, "sync", 1000, 0);
    const renewed: Occurrence = {
      id: "sync:1000",
      scheduledFor: 1000,
      scheduleId: "sync",
      state: {
        claimedAt: 1900,
        kind: "claimed",
        lease: { claimedAt: 1900, expiresAt: 61_900, owner },
      },
    };
    await run(
      registerSchedule(
        inner,
        { cadence: every(1000), id: "sync", target },
        { now: 0 }
      )
    );
    await run(inner.claim(stale));
    let injectedRenewal = false;
    const store: ScheduleStoreService = {
      ...inner,
      releaseClaim: (id, claimOwner, expected) =>
        Effect.gen(function* () {
          if (!injectedRenewal && id === "sync:1000") {
            injectedRenewal = true;
            yield* inner.claim(renewed, stale, true);
          }
          yield* inner.releaseClaim(id, claimOwner, expected);
        }),
    };
    await run(
      evaluateDueSchedules({
        claimTtlMs: 500,
        dispatch: dispatch.service,
        now: 2000,
        store,
      })
    );
    expect(injectedRenewal).toBe(true);
    expect(await run(inner.getOccurrence("sync:1000"))).toEqual(renewed);
    expect(await run(Ref.get(dispatch.submitted))).toEqual([]);
  });

  it("serializes delayed store.claim calls under concurrent shared-owner evaluations without cross-store interference", async () => {
    const inner = await open();
    const otherStore = await open();
    const owner: SchedulerOwner = { pid: 55, started: "boot-55" };
    const result = await inTestContext(
      Effect.gen(function* () {
        const dispatch = yield* fakeDispatch;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const armed = yield* Ref.make(true);
        const delayedStore: ScheduleStoreService = {
          ...inner,
          claim: (occurrence, replacing, exclusive) =>
            Effect.gen(function* () {
              const won = yield* inner.claim(occurrence, replacing, exclusive);
              if (won && (yield* Ref.getAndSet(armed, false))) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return won;
            }),
        };
        yield* registerSchedule(
          inner,
          { cadence: every(1000), id: "delayed", overlap: "allow", target },
          { now: 0 }
        );
        yield* registerSchedule(
          otherStore,
          { cadence: every(1000), id: "delayed", overlap: "allow", target },
          { now: 0 }
        );
        const firstFiber = yield* Effect.forkChild(
          evaluateDueSchedules({
            dispatch: dispatch.service,
            now: 1000,
            owner,
            store: delayedStore,
          })
        );
        yield* Deferred.await(entered);
        const sameStoreSecond = yield* evaluateDueSchedules({
          dispatch: dispatch.service,
          now: 1000,
          owner,
          store: delayedStore,
        });
        const independentStore = yield* evaluateDueSchedules({
          dispatch: dispatch.service,
          now: 1000,
          owner,
          store: otherStore,
        });
        yield* Deferred.succeed(release, undefined);
        const first = yield* Fiber.join(firstFiber);
        return {
          first,
          independentStore,
          sameStoreSecond,
          submitted: keys(yield* Ref.get(dispatch.submitted)),
        };
      })
    );
    expect(result.first.errors).toEqual([]);
    expect(result.sameStoreSecond.errors).toEqual([]);
    expect(result.independentStore.errors).toEqual([]);
    expect(result.independentStore.decided.map((o) => o.state.kind)).toEqual([
      "dispatched",
    ]);
    expect(result.submitted).toEqual(["delayed:1000", "delayed:1000"]);
  });
});

describe("concurrent evaluations sharing owner and claim takeovers", () => {
  it.each([
    ["with instanceId", { instanceId: "shared-worker", pid: 0, started: "0" }],
    ["without instanceId", { pid: 42, started: "boot-1" }],
  ] as const)(
    "never double-dispatches under concurrent evaluateDueSchedules calls sharing owner %s",
    async (_, sharedOwner) => {
      const result = await inTestContext(
        Effect.gen(function* () {
          const store = yield* makeMemoryScheduleStore;
          const dispatch = yield* fakeDispatch;
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const blocked = yield* Ref.make(true);
          const blockingDispatch: ScheduleDispatchService = {
            ...dispatch.service,
            submit: (request) =>
              Effect.gen(function* () {
                if (
                  request.scheduleId === "shared" &&
                  (yield* Ref.getAndSet(blocked, false))
                ) {
                  yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(release);
                }
                return yield* dispatch.service.submit(request);
              }),
          };
          yield* registerSchedule(
            store,
            { cadence: every(1000), id: "shared", overlap: "allow", target },
            { now: 0 }
          );
          yield* registerSchedule(
            store,
            {
              cadence: every(1000),
              id: "shared-excl",
              overlap: "skip",
              target,
            },
            { now: 0 }
          );
          const firstFiber = yield* Effect.forkChild(
            evaluateDueSchedules({
              dispatch: blockingDispatch,
              now: 1000,
              owner: sharedOwner,
              store,
            })
          );
          yield* Deferred.await(entered);
          const second = yield* evaluateDueSchedules({
            dispatch: blockingDispatch,
            now: 1000,
            owner: sharedOwner,
            store,
          });
          const mixed = yield* evaluateDueSchedules({
            dispatch: blockingDispatch,
            now: 1000,
            owner: { ...sharedOwner, instanceId: "mixed-peer" },
            store,
          });
          yield* Deferred.succeed(release, undefined);
          const first = yield* Fiber.join(firstFiber);
          return {
            first,
            mixed,
            second,
            submitted: keys(yield* Ref.get(dispatch.submitted)),
          };
        })
      );
      expect(result.first.errors).toEqual([]);
      expect(result.second.errors).toEqual([]);
      expect(result.mixed.errors).toEqual([]);
      expect(result.submitted.sort()).toEqual([
        "shared-excl:1000",
        "shared:1000",
      ]);
    }
  );

  it("serializes concurrent takeOver of an un-instanced abandoned claim at the same timestamp", async () => {
    const owner: SchedulerOwner = { pid: 77, started: "boot-77" };
    const result = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const dispatch = yield* fakeDispatch;
        yield* registerSchedule(
          store,
          { cadence: every(1000), id: "abandoned", overlap: "allow", target },
          { now: 0 }
        );
        yield* store.claim(claimedBy(owner, "abandoned", 1000, 1000));
        const [one, other] = yield* Effect.all(
          [
            evaluateDueSchedules({
              dispatch: dispatch.service,
              now: 1000,
              owner,
              store,
            }),
            evaluateDueSchedules({
              dispatch: dispatch.service,
              now: 1000,
              owner,
              store,
            }),
          ],
          { concurrency: "unbounded" }
        );
        return {
          one,
          other,
          submitted: keys(yield* Ref.get(dispatch.submitted)),
        };
      })
    );
    expect(result.one.errors).toEqual([]);
    expect(result.other.errors).toEqual([]);
    expect(result.submitted).toEqual(["abandoned:1000"]);
  });

  it("releases in-flight reservation when a claim takeover is interrupted so subsequent ticks recover", async () => {
    const owner: SchedulerOwner = { pid: 88, started: "boot-88" };
    const result = await inTestContext(
      Effect.gen(function* () {
        const inner = yield* makeMemoryScheduleStore;
        const dispatch = yield* fakeDispatch;
        const entered = yield* Deferred.make<void>();
        const blockOnce = yield* Ref.make(true);
        const store: ScheduleStoreService = {
          ...inner,
          claim: (occurrence, replacing, exclusive) =>
            Effect.gen(function* () {
              if (
                replacing !== undefined &&
                (yield* Ref.getAndSet(blockOnce, false))
              ) {
                yield* Deferred.succeed(entered, undefined);
                return yield* Effect.never;
              }
              return yield* inner.claim(occurrence, replacing, exclusive);
            }),
        };
        yield* registerSchedule(
          inner,
          { cadence: every(1000), id: "interrupted", overlap: "allow", target },
          { now: 0 }
        );
        yield* inner.claim(claimedBy(owner, "interrupted", 1000, 0));
        const stuck = yield* Effect.forkChild(
          evaluateDueSchedules({
            claimTtlMs: 500,
            dispatch: dispatch.service,
            now: 1000,
            owner,
            store,
          })
        );
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(stuck);
        const recovered = yield* evaluateDueSchedules({
          claimTtlMs: 500,
          dispatch: dispatch.service,
          now: 1_000_000,
          owner,
          store,
        });
        return {
          recovered,
          submitted: keys(yield* Ref.get(dispatch.submitted)),
        };
      })
    );
    expect(result.recovered.errors).toEqual([]);
    expect(result.submitted).toEqual(["interrupted:1000000"]);
  });

  it("preserves a peer takeover claim during cached-dispatch retry without cancelling an active claim, and cancels orphans replaced by skipped or different jobs", async () => {
    const inner = await Effect.runPromise(makeMemoryScheduleStore);
    const dispatch = await run(fakeDispatch);
    for (const id of ["stolen", "misfired", "replaced-job"]) {
      await run(
        registerSchedule(
          inner,
          { cadence: every(1000), id, target },
          { now: 0 }
        )
      );
    }
    const peerClaim = claimedBy(
      { instanceId: "peer-2", pid: 99, started: "peer" },
      "stolen",
      1000,
      1000
    );
    const misfiredRow: Occurrence = {
      id: "misfired:1000",
      scheduledFor: 1000,
      scheduleId: "misfired",
      state: { at: 1000, kind: "skipped", reason: "misfire" },
    };
    const otherJob = await run(
      dispatch.service.submit({
        idempotencyKey: "other:1000",
        scheduledFor: 1000,
        scheduleId: "replaced-job",
        target,
      })
    );
    const differentJobRow: Occurrence = {
      id: "replaced-job:1000",
      scheduledFor: 1000,
      scheduleId: "replaced-job",
      state: {
        dispatchedAt: 1000,
        jobId: otherJob.jobId,
        kind: "dispatched",
      },
    };
    const replacements = new Map<string, Occurrence>([
      ["stolen:1000", peerClaim],
      ["misfired:1000", misfiredRow],
      ["replaced-job:1000", differentJobRow],
    ]);
    const intercepted = new Set<string>();
    const store: ScheduleStoreService = {
      ...inner,
      commit: (write) => {
        const hit = (write.occurrences ?? []).find(
          (o) =>
            o.state.kind === "dispatched" &&
            replacements.has(o.id) &&
            !intercepted.has(o.id)
        );
        if (hit !== undefined) {
          intercepted.add(hit.id);
          const replacement = replacements.get(hit.id);
          return Effect.andThen(
            inner.commit({
              occurrences: replacement === undefined ? [] : [replacement],
            }),
            Effect.fail(new CursorConflictError({ scheduleId: hit.scheduleId }))
          );
        }
        return inner.commit(write);
      },
    };
    await run(
      evaluateDueSchedules({ dispatch: dispatch.service, now: 1000, store })
    );
    expect(await run(inner.getOccurrence("stolen:1000"))).toEqual(peerClaim);
    expect(await run(inner.getOccurrence("misfired:1000"))).toEqual(
      misfiredRow
    );
    expect(await run(inner.getOccurrence("replaced-job:1000"))).toEqual(
      differentJobRow
    );
    expect((await run(Ref.get(dispatch.cancelled))).slice().sort()).toEqual([
      "job:misfired:1000",
      "job:replaced-job:1000",
    ]);
  });
});
