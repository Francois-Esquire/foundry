import type {
  ConcurrencyPool,
  Job,
  JobId,
  QueueOwner,
  Run,
  RunId,
  Suspension,
  SuspensionId,
} from "@foundry/queue";
import {
  claimRun,
  deleteJob,
  enqueueJob,
  renewLease,
  saveRunCheckpoint,
  settleRun,
  yieldRun,
} from "@foundry/queue";
import type { QueueStoreService, QueueWrite } from "@foundry/queue/store";
import { Duration, Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, test } from "vitest";

type Open = () => QueueStoreService | Promise<QueueStoreService>;

export interface QueueStoreCapabilities {
  readonly watermark?: boolean;
}

export function describeQueueStore(
  name: string,
  open: Open,
  capabilities: QueueStoreCapabilities = {}
): void {
  const watermark = capabilities.watermark ?? true;
  describe(`${name} queue store conformance`, () => {
    describeReads(open, watermark);
    if (watermark) {
      describeWatermark(open);
    }
    describeRevisions(open);
    describeIdempotency(open);
    describeDeletes(open);
    describeRunEntries(open);
    describeYieldAndLeases(open);
  });
}

function describeReads(open: Open, watermark: boolean): void {
  test("an empty store holds no records and a zero watermark", async () => {
    const store = await open();
    const base = await read(
      Effect.all({
        job: store.getJob("jb-missing"),
        jobs: store.listJobs(),
        pools: store.listPools,
        run: store.getRun("rn-missing"),
        runs: store.listRuns(),
        suspension: store.getSuspension("su-missing"),
        suspensions: store.listSuspensions(),
      })
    );
    expect(base).toEqual({
      job: undefined,
      jobs: [],
      pools: [],
      run: undefined,
      runs: [],
      suspension: undefined,
      suspensions: [],
    });
    if (watermark) {
      expect(await read(store.watermark)).toBe(0);
    }
  });

  test("a commit puts jobs, runs, suspensions, and pools that reads return whole", async () => {
    const store = await open();
    await read(store.commit(SEEDED));

    expect(
      await read(
        Effect.all({
          job: store.getJob(KEYED_JOB.id),
          jobs: Effect.map(store.listJobs(), byId),
          pools: Effect.map(store.listPools, byName),
          run: store.getRun(DONE_RUN.id),
          runs: Effect.map(store.listRuns(), byId),
          suspension: store.getSuspension(PENDING_SUSPENSION.id),
          suspensions: Effect.map(store.listSuspensions(), byId),
        })
      )
    ).toEqual({
      job: KEYED_JOB,
      jobs: byId(SEEDED.jobs),
      pools: byName(SEEDED.pools),
      run: DONE_RUN,
      runs: byId(SEEDED.runs),
      suspension: PENDING_SUSPENSION,
      suspensions: byId(SEEDED.suspensions),
    });
  });

  test("a commit over a stored record replaces it", async () => {
    const store = await open();
    await read(store.commit(SEEDED));
    const settled = job("jb-pending", {
      state: { cancelledAt: 5, kind: "cancelled", reason: "stop" },
    });
    const resized: ConcurrencyPool = {
      limit: 4,
      name: "wide",
      state: "active",
    };
    await read(store.commit({ jobs: [settled], pools: [resized] }));

    expect(await read(store.getJob(settled.id))).toEqual(settled);
    expect(byName(await read(store.listPools))).toEqual(
      byName([resized, NARROW_POOL])
    );
  });

  test("list filters select jobs, runs, and suspensions by key, owner, and state", async () => {
    const store = await open();
    await read(store.commit(SEEDED));

    expect(
      await read(
        Effect.all({
          jobsByKey: store.listJobs({ idempotencyKey: "once" }),
          jobsByMissingKey: store.listJobs({ idempotencyKey: "never" }),
          jobsByState: store.listJobs({ state: "pending" }),
          runsByJob: store.listRuns({ jobId: KEYED_JOB.id }),
          runsByJobAndState: store.listRuns({
            jobId: KEYED_JOB.id,
            state: "complete",
          }),
          runsByState: store.listRuns({ state: "queued" }),
          suspensionsByRun: store.listSuspensions({ runId: DONE_RUN.id }),
          suspensionsByRunAndState: store.listSuspensions({
            runId: QUEUED_RUN.id,
            state: "resolved",
          }),
          suspensionsByState: store.listSuspensions({ state: "pending" }),
        })
      ).then((lists) =>
        Object.fromEntries(
          Object.entries(lists).map(([key, list]) => [key, ids(list)])
        )
      )
    ).toEqual({
      jobsByKey: [KEYED_JOB.id],
      jobsByMissingKey: [],
      jobsByState: [PENDING_JOB.id],
      runsByJob: [DONE_RUN.id, FAILED_RUN.id],
      runsByJobAndState: [DONE_RUN.id],
      runsByState: [QUEUED_RUN.id],
      suspensionsByRun: [RESOLVED_SUSPENSION.id],
      suspensionsByRunAndState: [],
      suspensionsByState: [PENDING_SUSPENSION.id],
    });
  });
}

function describeWatermark(open: Open): void {
  test("each commit raises the watermark, and a refused commit leaves it", async () => {
    const store = await open();
    const first = run("rn-1", "jb-1");
    await read(store.commit({ runs: [first] }));
    const afterFirst = await read(store.watermark);
    await read(store.commit({ jobs: [job("jb-1")] }));
    const afterSecond = await read(store.watermark);
    await refusal(
      store.commit({
        expected: { runs: [{ id: first.id, revision: null }] },
        runs: [{ ...first, revision: 1 }],
      })
    );

    expect(afterFirst).toBe(1);
    expect(afterSecond).toBe(2);
    expect(await read(store.watermark)).toBe(2);
  });
}

function describeRevisions(open: Open): void {
  test("a commit expecting a run revision the store holds lands", async () => {
    const store = await open();
    const fresh = run("rn-1", "jb-1");
    await read(
      store.commit({
        expected: { runs: [{ id: fresh.id, revision: null }] },
        runs: [fresh],
      })
    );
    const next = { ...fresh, revision: 1 };
    await read(
      store.commit({
        expected: { runs: [{ id: fresh.id, revision: 0 }] },
        runs: [next],
      })
    );

    expect(await read(store.getRun(fresh.id))).toEqual(next);
  });

  test("a commit expecting a run revision the store does not hold is refused and writes nothing", async () => {
    const store = await open();
    const stored = run("rn-1", "jb-1");
    await read(store.commit({ runs: [stored] }));

    const error = await refusal(
      store.commit({
        expected: { runs: [{ id: stored.id, revision: null }] },
        jobs: [job("jb-new")],
        runs: [{ ...stored, revision: 1 }],
      })
    );

    expect(error).toMatchObject({
      _tag: "WriteConflictError",
      id: stored.id,
      reason: "revision",
    });
    expect(await read(store.getRun(stored.id))).toEqual(stored);
    expect(await read(store.getJob("jb-new"))).toBeUndefined();
  });

  test("a commit expecting a suspension revision the store does not hold is refused and writes nothing", async () => {
    const store = await open();
    const stored = suspension("su-1", "rn-1");
    await read(store.commit({ suspensions: [stored] }));

    const error = await refusal(
      store.commit({
        expected: { suspensions: [{ id: stored.id, revision: 3 }] },
        runs: [run("rn-new", "jb-1")],
        suspensions: [
          {
            ...stored,
            revision: 4,
            state: { kind: "resolved", resolvedAt: 9, value: "late" },
          },
        ],
      })
    );

    expect(error).toMatchObject({
      _tag: "WriteConflictError",
      id: stored.id,
      reason: "revision",
    });
    expect(await read(store.getSuspension(stored.id))).toEqual(stored);
    expect(await read(store.getRun("rn-new"))).toBeUndefined();
  });

  test("a commit expecting a record to be absent is refused once it exists", async () => {
    const store = await open();
    const stored = suspension("su-1", "rn-1");
    await read(store.commit({ suspensions: [stored] }));

    const error = await refusal(
      store.commit({
        expected: { suspensions: [{ id: stored.id, revision: null }] },
        suspensions: [{ ...stored, reason: "again" }],
      })
    );

    expect(error).toMatchObject({
      _tag: "WriteConflictError",
      id: stored.id,
      reason: "revision",
    });
    expect(await read(store.getSuspension(stored.id))).toEqual(stored);
  });

  test("a commit with expected.poolCapacity refuses exceeding the pool limit or starting in a paused pool", async () => {
    const store = await open();
    const lease = {
      claimedAt: 0,
      owner: { instanceId: "w-1", pid: 1, started: "s" },
    };
    const first = run("rn-cap-1", "jb-cap-1", {
      pool: "solo",
      revision: 1,
      state: { kind: "running", lease },
    });
    const second = run("rn-cap-2", "jb-cap-2", {
      pool: "solo",
      revision: 1,
      state: { kind: "running", lease },
    });
    await read(
      store.commit({
        expected: { poolCapacity: [{ limit: 1, pool: "solo" }] },
        runs: [first],
      })
    );
    const overLimit = await refusal(
      store.commit({
        expected: { poolCapacity: [{ limit: 1, pool: "solo" }] },
        runs: [second],
      })
    );
    expect(overLimit).toMatchObject({
      _tag: "WriteConflictError",
      id: "solo",
      reason: "pool_capacity",
    });
    expect(await read(store.getRun(second.id))).toBeUndefined();

    await read(
      store.commit({
        pools: [{ limit: 5, name: "paused-pool", state: "paused" }],
      })
    );
    const pausedRun = run("rn-paused", "jb-paused", {
      pool: "paused-pool",
      revision: 1,
      state: { kind: "running", lease },
    });
    const paused = await refusal(
      store.commit({
        expected: { poolCapacity: [{ limit: 5, pool: "paused-pool" }] },
        runs: [pausedRun],
      })
    );
    expect(paused).toMatchObject({
      _tag: "WriteConflictError",
      id: "paused-pool",
    });
    expect(await read(store.getRun(pausedRun.id))).toBeUndefined();

    const pausedInSameWrite = await refusal(
      store.commit({
        expected: { poolCapacity: [{ limit: 5, pool: "same-commit" }] },
        pools: [{ limit: 5, name: "same-commit", state: "paused" }],
        runs: [
          run("rn-same-paused", "jb-same-paused", {
            pool: "same-commit",
            revision: 1,
            state: { kind: "running", lease },
          }),
        ],
      })
    );
    expect(pausedInSameWrite).toMatchObject({
      _tag: "WriteConflictError",
      id: "same-commit",
    });

    const invalidLimit = await refusal(
      store.commit({
        expected: {
          poolCapacity: [{ limit: Number.NaN, pool: "invalid-limit" }],
        },
        runs: [
          run("rn-nan", "jb-nan", {
            pool: "invalid-limit",
            revision: 1,
            state: { kind: "running", lease },
          }),
        ],
      })
    );
    expect(invalidLimit).toMatchObject({
      _tag: "WriteConflictError",
      id: "invalid-limit",
    });

    const existingPoolConflict = await refusal(
      store.commit({
        expected: { poolsAbsent: ["paused-pool"] },
        pools: [{ limit: 2, name: "paused-pool", state: "active" }],
      })
    );
    expect(existingPoolConflict).toMatchObject({
      _tag: "WriteConflictError",
      id: "paused-pool",
      reason: "revision",
    });
  });
}

function describeIdempotency(open: Open): void {
  test("a job whose idempotency key another job holds is refused and writes nothing", async () => {
    const store = await open();
    const holder = job("jb-1", { policy: { idempotencyKey: "once" } });
    await read(store.commit({ jobs: [holder] }));

    const error = await refusal(
      store.commit({
        jobs: [job("jb-2", { policy: { idempotencyKey: "once" } })],
        runs: [run("rn-2", "jb-2")],
      })
    );

    expect(error).toMatchObject({
      _tag: "WriteConflictError",
      id: "jb-2",
      reason: "idempotency",
    });
    expect(ids(await read(store.listJobs()))).toEqual([holder.id]);
    expect(await read(store.listRuns())).toEqual([]);
  });

  test("two jobs in one write sharing an idempotency key are refused", async () => {
    const store = await open();

    const error = await refusal(
      store.commit({
        jobs: [
          job("jb-1", { policy: { idempotencyKey: "once" } }),
          job("jb-2", { policy: { idempotencyKey: "once" } }),
        ],
      })
    );

    expect(error).toMatchObject({ _tag: "WriteConflictError" });
    expect(await read(store.listJobs())).toEqual([]);
  });

  test("a job rewritten under the idempotency key it holds lands", async () => {
    const store = await open();
    const holder = job("jb-1", { policy: { idempotencyKey: "once" } });
    await read(store.commit({ jobs: [holder] }));
    const settled = job("jb-1", {
      policy: { idempotencyKey: "once" },
      state: { cancelledAt: 1, kind: "cancelled" },
    });
    await read(store.commit({ jobs: [settled] }));

    expect(await read(store.listJobs({ idempotencyKey: "once" }))).toEqual([
      settled,
    ]);
  });
}

function describeDeletes(open: Open): void {
  test("deletes remove only the named jobs, runs, and suspensions, and missing ids are no-ops", async () => {
    const store = await open();
    await read(store.commit(SEEDED));
    await read(
      store.commit({
        deleteJobs: [PENDING_JOB.id, "jb-missing"],
        deleteRuns: [FAILED_RUN.id, "rn-missing"],
        deleteSuspensions: [PENDING_SUSPENSION.id, "su-missing"],
      })
    );

    expect(
      await read(
        Effect.all({
          deletedJob: store.getJob(PENDING_JOB.id),
          jobs: store.listJobs(),
          pools: Effect.map(store.listPools, byName),
          runs: Effect.map(store.listRuns(), byId),
          suspensions: store.listSuspensions(),
        })
      )
    ).toEqual({
      deletedJob: undefined,
      jobs: [KEYED_JOB],
      pools: byName(SEEDED.pools),
      runs: byId([DONE_RUN, QUEUED_RUN]),
      suspensions: [RESOLVED_SUSPENSION],
    });
  });
}

function describeRunEntries(open: Open): void {
  test("commits run entries atomically with a run, orders by position, updates existing entries, and deletes entries with the job", async () => {
    const store = await open();
    expect(
      await read(store.listRunEntries("rn-missing")),
      "empty store"
    ).toEqual([]);

    await read(
      store.commit({
        jobs: [KEYED_JOB, PENDING_JOB],
        runEntries: [
          { body: { step: "start" }, entryId: "e-1", runId: DONE_RUN.id },
          { body: { step: "mid" }, entryId: "e-2", runId: DONE_RUN.id },
          { body: "other", entryId: "e-other", runId: QUEUED_RUN.id },
        ],
        runs: [DONE_RUN, FAILED_RUN, QUEUED_RUN],
      })
    );

    expect(
      await read(store.listRunEntries(DONE_RUN.id)),
      "initial order"
    ).toEqual([
      {
        body: { step: "start" },
        entryId: "e-1",
        position: 1,
        runId: DONE_RUN.id,
      },
      {
        body: { step: "mid" },
        entryId: "e-2",
        position: 2,
        runId: DONE_RUN.id,
      },
    ]);

    await read(
      store.commit({
        runEntries: [
          { body: { step: "done" }, entryId: "e-1", runId: DONE_RUN.id },
          {
            body: { explicit: true },
            entryId: "e-0",
            position: 0,
            runId: DONE_RUN.id,
          },
          { body: "failed-log", entryId: "e-f", runId: FAILED_RUN.id },
        ],
      })
    );

    expect(await read(store.listRunEntries(DONE_RUN.id)), "reordered").toEqual([
      {
        body: { explicit: true },
        entryId: "e-0",
        position: 0,
        runId: DONE_RUN.id,
      },
      {
        body: { step: "mid" },
        entryId: "e-2",
        position: 2,
        runId: DONE_RUN.id,
      },
      {
        body: { step: "done" },
        entryId: "e-1",
        position: 3,
        runId: DONE_RUN.id,
      },
    ]);

    const conflict = await refusal(
      store.commit({
        expected: { runs: [{ id: DONE_RUN.id, revision: 99 }] },
        runEntries: [
          { body: "dropped", entryId: "e-conflict", runId: DONE_RUN.id },
        ],
        runs: [{ ...DONE_RUN, revision: 100 }],
      })
    );
    expect(conflict, "refused commit").toMatchObject({
      _tag: "WriteConflictError",
      id: DONE_RUN.id,
      reason: "revision",
    });
    expect(
      (await read(store.listRunEntries(DONE_RUN.id))).map(
        (entry) => entry.entryId
      ),
      "entries unchanged after conflict"
    ).toEqual(["e-0", "e-2", "e-1"]);

    await read(deleteJob(store, KEYED_JOB.id));
    expect(
      await read(store.listRunEntries(DONE_RUN.id)),
      "deleted job first run entries"
    ).toEqual([]);
    expect(
      await read(store.listRunEntries(FAILED_RUN.id)),
      "deleted job second run entries"
    ).toEqual([]);
    expect(
      await read(store.listRunEntries(QUEUED_RUN.id)),
      "other job run entries preserved"
    ).toEqual([
      {
        body: "other",
        entryId: "e-other",
        position: 1,
        runId: QUEUED_RUN.id,
      },
    ]);
  });
}

function describeYieldAndLeases(open: Open): void {
  const owner: QueueOwner = {
    instanceId: "inst-same",
    pid: 42,
    started: null,
  };

  test("yieldRun clears the running lease, persists checkpoint, honors delay, and preserves attempt", async () => {
    const store = await open();
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const created = yield* enqueueJob(store, {
          handler: { name: "coop" },
        });
        const first = yield* claimRun(store, {
          handlerNames: ["coop"],
          leaseTtlMs: 100,
          owner,
        });
        if (first === undefined) {
          throw new Error("expected first claim");
        }
        const yielded = yield* yieldRun(store, first.run.id, first.lease, {
          checkpoint: { cursor: 1 },
          delayMs: 50,
        });
        const runningAfterYield = yield* store.listRuns({ state: "running" });
        const expiredAfterYield = yield* store.listRuns({
          leaseExpiredBefore: 10_000,
          state: "running",
        });
        const queuedRun = yield* store.getRun(first.run.id);
        const beforeDelay = yield* claimRun(store, {
          handlerNames: ["coop"],
          owner,
        });
        yield* TestClock.adjust(Duration.millis(50));
        const second = yield* claimRun(store, {
          handlerNames: ["coop"],
          leaseTtlMs: 100,
          owner,
        });
        return {
          beforeDelay,
          created,
          expiredAfterYield,
          queuedRun,
          runningAfterYield,
          second,
          yielded,
        };
      }).pipe(Effect.provide(TestClock.layer()))
    );

    expect(res.yielded).toBe(true);
    expect(res.runningAfterYield).toEqual([]);
    expect(res.expiredAfterYield).toEqual([]);
    expect(res.queuedRun?.state).toEqual({
      availableAt: 50,
      kind: "queued",
      queuedAt: 0,
    });
    expect(res.queuedRun?.checkpoint).toEqual({ cursor: 1 });
    expect(res.beforeDelay).toBeUndefined();
    expect(res.second?.run.attempt).toBe(1);
    expect(res.second?.run.checkpoint).toEqual({ cursor: 1 });
  });

  test("same-ms yield and reclaim mints a new lease generation and rejects the stale lease on all guarded ops", async () => {
    const store = await open();
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const created = yield* enqueueJob(store, {
          handler: { name: "same-ms" },
        });
        const first = yield* claimRun(store, {
          handlerNames: ["same-ms"],
          leaseTtlMs: 500,
          owner,
        });
        if (first === undefined) {
          throw new Error("expected first claim");
        }
        const yielded = yield* yieldRun(store, first.run.id, first.lease, {
          checkpoint: { step: 1 },
          delayMs: 0,
        });
        const second = yield* claimRun(store, {
          handlerNames: ["same-ms"],
          leaseTtlMs: 500,
          owner,
        });
        if (second === undefined) {
          throw new Error("expected second claim");
        }

        const staleCheckpoint = yield* saveRunCheckpoint(
          store,
          first.run.id,
          first.lease,
          { step: 999 }
        );
        const staleRenew = yield* renewLease(store, first.run.id, first.lease, {
          leaseTtlMs: 1000,
        });
        const staleYield = yield* yieldRun(store, first.run.id, first.lease);
        const staleSettle = yield* settleRun(
          store,
          first.run.id,
          first.lease,
          Exit.succeed({ kind: "complete", output: "stale" })
        );

        const freshCheckpoint = yield* saveRunCheckpoint(
          store,
          second.run.id,
          second.lease,
          { step: 2 }
        );
        const freshRenew = yield* renewLease(
          store,
          second.run.id,
          second.lease,
          { leaseTtlMs: 1000 }
        );
        const freshSettle = yield* settleRun(
          store,
          second.run.id,
          second.lease,
          Exit.succeed({ kind: "complete", output: "fresh" })
        );

        return {
          firstLease: first.lease,
          freshCheckpoint,
          freshRenew,
          freshSettle,
          job: yield* store.getJob(created.id),
          run: yield* store.getRun(second.run.id),
          secondLease: second.lease,
          staleCheckpoint,
          staleRenew,
          staleSettle,
          staleYield,
          yielded,
        };
      }).pipe(Effect.provide(TestClock.layer()))
    );

    expect(res.yielded).toBe(true);
    expect(res.firstLease.claimedAt).toBe(res.secondLease.claimedAt);
    expect(res.firstLease.generation).toBeDefined();
    expect(res.secondLease.generation).toBeDefined();
    expect(res.secondLease.generation).toBeGreaterThan(
      res.firstLease.generation ?? 0
    );
    expect(res.staleCheckpoint).toBe(false);
    expect(res.staleRenew).toBeUndefined();
    expect(res.staleYield).toBe(false);
    expect(res.staleSettle).toBe(false);
    expect(res.freshCheckpoint).toBe(true);
    expect(res.freshRenew).toBeDefined();
    expect(res.freshSettle).toBe(true);
    expect(res.run?.checkpoint).toEqual({ step: 2 });
    expect(res.job?.state).toMatchObject({ kind: "complete", output: "fresh" });
  });
}

function read<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(effect);
}

function refusal<A, E>(effect: Effect.Effect<A, E>): Promise<E> {
  return Effect.runPromise(Effect.flip(effect));
}

function byId<T extends { readonly id: string }>(
  records: readonly T[] | undefined
): T[] {
  return [...(records ?? [])].sort((a, b) => a.id.localeCompare(b.id));
}

function byName(
  pools: readonly ConcurrencyPool[] | undefined
): ConcurrencyPool[] {
  return [...(pools ?? [])].sort((a, b) => a.name.localeCompare(b.name));
}

function ids(records: readonly { readonly id: string }[]): string[] {
  return byId(records).map((record) => record.id);
}

function job(id: JobId, overrides: Partial<Job> = {}): Job {
  return {
    createdAt: 0,
    handler: { name: "work" },
    id,
    input: null,
    links: {},
    policy: {},
    pool: "default",
    state: { kind: "pending" },
    ...overrides,
  };
}

function run(id: RunId, jobId: JobId, overrides: Partial<Run> = {}): Run {
  return {
    attempt: 1,
    id,
    jobId,
    pool: "default",
    revision: 0,
    state: { availableAt: 0, kind: "queued", queuedAt: 0 },
    ...overrides,
  };
}

function suspension(
  id: SuspensionId,
  runId: RunId,
  overrides: Partial<Suspension> = {}
): Suspension {
  return {
    id,
    key: "approval",
    kind: "human",
    reason: "sign-off",
    request: null,
    revision: 0,
    runId,
    state: { createdAt: 0, kind: "pending" },
    ...overrides,
  };
}

const KEYED_JOB = job("jb-keyed", {
  input: { nested: { list: [1, "two", null, true] } },
  links: { source: "conformance", tags: { team: "queue" } },
  policy: {
    idempotencyKey: "once",
    retry: { backoff: { delayMs: 10, kind: "fixed" }, maxAttempts: 3 },
  },
  state: {
    completedAt: 7,
    kind: "complete",
    output: { n: 1 },
    runId: "rn-done",
  },
});

const PENDING_JOB = job("jb-pending", { pool: "narrow" });

const DONE_RUN = run("rn-done", KEYED_JOB.id, {
  attempt: 2,
  checkpoint: { step: 3 },
  startedAt: 4,
  state: { completedAt: 7, kind: "complete", output: { n: 1 } },
});

const FAILED_RUN = run("rn-failed", KEYED_JOB.id, {
  revision: 2,
  state: {
    error: { message: "boom", name: "Error" },
    failedAt: 3,
    kind: "failed",
    retryable: true,
  },
});

const QUEUED_RUN = run("rn-queued", PENDING_JOB.id, { pool: "narrow" });

const PENDING_SUSPENSION = suspension("su-pending", QUEUED_RUN.id, {
  request: { question: "ship it?" },
});

const RESOLVED_SUSPENSION = suspension("su-resolved", DONE_RUN.id, {
  revision: 1,
  state: { kind: "resolved", resolvedAt: 6, value: { approved: true } },
});

const NARROW_POOL: ConcurrencyPool = {
  limit: 2,
  name: "narrow",
  state: "active",
};

const SEEDED = {
  jobs: [KEYED_JOB, PENDING_JOB],
  pools: [
    { limit: Number.POSITIVE_INFINITY, name: "wide", state: "paused" },
    NARROW_POOL,
  ],
  runs: [DONE_RUN, FAILED_RUN, QUEUED_RUN],
  suspensions: [PENDING_SUSPENSION, RESOLVED_SUSPENSION],
} satisfies QueueWrite;
