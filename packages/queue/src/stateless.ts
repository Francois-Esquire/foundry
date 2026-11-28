import { sameInstance } from "@foundry/lib/instance-identity";
import type { JsonValue } from "@foundry/lib/json";
import { portableProcess } from "@foundry/lib/process-identity";
import { Cause, Clock, Effect, Exit } from "effect";
import {
  type ConcurrencyPool,
  DEFAULT_POOL,
  type ErrorShape,
  type Instant,
  type InvalidRetryPolicyError,
  isOpenRun,
  isTerminalJob,
  type Job,
  type JobId,
  type JobNotFoundError,
  type Lease,
  type PoolName,
  type QueueOwner,
  type Run,
  RunAlreadyExistsError,
  type RunId,
  type RunNotFoundError,
  type RunOutcome,
  type StoreError,
  WriteConflictError,
} from "./domain";
import { makeLedger, newId, retryOnConflict } from "./ledger";
import { checkRetryPolicy } from "./retry";
import type { SubmitJobInput } from "./service";
import { makeSettlement } from "./settlement";
import type { QueueStoreService } from "./store/index";
import {
  availableAt,
  cancellation,
  heldBy,
  leaseExpiry,
  queuedRun,
  starting,
  submission,
  yielding,
} from "./transitions";

const isJobId = (id: JobId | RunId): id is JobId => id.startsWith("jb-");

const delayOf = (delayMs: number | undefined) =>
  delayMs !== undefined && Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;

const ephemeralOwner = (): QueueOwner => ({
  ...portableProcess(),
  instanceId: crypto.randomUUID(),
});

export interface EnqueueJobOptions {
  readonly owner?: QueueOwner;
}

export interface ClaimRunOptions {
  readonly handlerNames?: readonly string[];
  readonly leaseTtlMs?: number;
  readonly owner?: QueueOwner;
  readonly pool?: PoolName;
  readonly scanLimit?: number;
}

export interface ClaimedRun {
  readonly job: Job;
  readonly lease: Lease;
  readonly run: Run;
}

export interface SaveRunCheckpointOptions {
  readonly leaseTtlMs?: number;
}

export interface YieldRunOptions {
  readonly checkpoint?: JsonValue;
  readonly delayMs?: number;
}

export interface RenewLeaseOptions {
  readonly leaseTtlMs: number;
}

export interface RecoverExpiredLeasesOptions {
  readonly limit?: number;
  readonly now?: Instant;
}

const ensureFreshRunId = (store: QueueStoreService, id: RunId | undefined) =>
  id === undefined
    ? Effect.void
    : Effect.flatMap(store.getRun(id), (taken) =>
        taken === undefined
          ? Effect.void
          : Effect.fail(new RunAlreadyExistsError({ id }))
      );

const existingIdempotentJob = (
  store: QueueStoreService,
  key: string | undefined
) =>
  key === undefined
    ? Effect.succeed(undefined)
    : Effect.map(store.listJobs({ idempotencyKey: key }), ([found]) => found);

export const enqueueJob = (
  store: QueueStoreService,
  input: SubmitJobInput,
  options: EnqueueJobOptions = {}
): Effect.Effect<
  Job,
  | InvalidRetryPolicyError
  | RunAlreadyExistsError
  | StoreError
  | WriteConflictError
> => {
  const ledger = makeLedger(store);
  return Effect.gen(function* () {
    yield* checkRetryPolicy(input.policy?.retry);
    return yield* retryOnConflict(
      Effect.gen(function* () {
        const existing = yield* existingIdempotentJob(
          store,
          input.policy?.idempotencyKey
        );
        if (existing !== undefined) {
          return existing;
        }
        yield* ensureFreshRunId(store, input.runId);
        const now = yield* Clock.currentTimeMillis;
        const job: Job = {
          createdAt: now,
          handler: input.handler,
          id: yield* newId("jb"),
          input: input.input ?? null,
          links: input.links ?? {},
          policy: input.policy ?? {},
          pool: input.pool ?? DEFAULT_POOL,
          state: { kind: "pending" },
        };
        const run = queuedRun({
          at: now + delayOf(input.delayMs),
          attempt: 1,
          id: input.runId ?? (yield* newId("rn")),
          jobId: job.id,
          now,
          ...(options.owner === undefined ? {} : { owner: options.owner }),
          pool: job.pool,
        });
        yield* ledger.commit(now, submission(job, run));
        return job;
      })
    );
  });
};

const DEFAULT_CLAIM_SCAN_LIMIT = 256;

const countActiveByPool = (running: readonly Run[]): Map<PoolName, number> => {
  const activeByPool = new Map<PoolName, number>();
  for (const activeRun of running) {
    activeByPool.set(
      activeRun.pool,
      (activeByPool.get(activeRun.pool) ?? 0) + 1
    );
  }
  return activeByPool;
};

const isPoolBlocked = (
  pool: ConcurrencyPool | undefined,
  activeByPool: ReadonlyMap<PoolName, number>
): boolean =>
  pool !== undefined &&
  (pool.state === "paused" || (activeByPool.get(pool.name) ?? 0) >= pool.limit);

const isClaimableRun = (
  run: Run,
  now: Instant,
  owner: QueueOwner,
  pools: ReadonlyMap<PoolName, ConcurrencyPool>,
  activeByPool: ReadonlyMap<PoolName, number>,
  poolFilter: PoolName | undefined
): boolean =>
  run.state.kind === "queued" &&
  (run.state.owner === undefined || sameInstance(run.state.owner, owner)) &&
  availableAt(run) <= now &&
  (poolFilter === undefined || run.pool === poolFilter) &&
  !isPoolBlocked(pools.get(run.pool), activeByPool);

const tryClaimCandidate = (
  store: QueueStoreService,
  ledger: ReturnType<typeof makeLedger>,
  run: Run,
  options: {
    readonly allowed: ReadonlySet<string> | undefined;
    readonly leaseTtlMs: number | undefined;
    readonly now: Instant;
    readonly owner: QueueOwner;
  }
) =>
  Effect.gen(function* () {
    const job = yield* store.getJob(run.jobId);
    if (
      job === undefined ||
      (options.allowed !== undefined && !options.allowed.has(job.handler.name))
    ) {
      return { kind: "skip" as const };
    }
    const expiresAt = leaseExpiry(options.now, options.leaseTtlMs);
    const { active, change, running } = starting({
      ...(expiresAt === undefined ? {} : { expiresAt }),
      job,
      now: options.now,
      owner: options.owner,
      run,
    });
    const outcome = yield* ledger.commit(options.now, change).pipe(
      Effect.as({ kind: "ok" as const }),
      Effect.catchIf(
        (error) => error instanceof WriteConflictError,
        (error) => Effect.succeed({ error, kind: "conflict" as const })
      )
    );
    if (outcome.kind === "conflict") {
      return outcome;
    }
    return running.state.kind === "running"
      ? {
          kind: "claimed" as const,
          result: {
            job: active,
            lease: running.state.lease,
            run: running,
          } satisfies ClaimedRun,
        }
      : { kind: "skip" as const };
  });

interface AvailableCursor {
  readonly availableAt: Instant;
  readonly id: RunId;
}

interface LeaseCursor {
  readonly id: RunId;
  readonly leaseExpiresAt: Instant;
}

const advanceAvailableCursor = (
  page: readonly Run[],
  previous: AvailableCursor | undefined
): AvailableCursor | undefined => {
  const last = page.at(-1);
  if (last === undefined || last.state.kind !== "queued") {
    return;
  }
  const next: AvailableCursor = {
    availableAt: last.state.availableAt,
    id: last.id,
  };
  if (
    previous !== undefined &&
    (next.availableAt < previous.availableAt ||
      (next.availableAt === previous.availableAt && next.id <= previous.id))
  ) {
    return;
  }
  return next;
};

const advanceLeaseCursor = (
  page: readonly Run[],
  previous: LeaseCursor | undefined
): LeaseCursor | undefined => {
  const last = page.at(-1);
  if (
    last === undefined ||
    last.state.kind !== "running" ||
    last.state.lease.expiresAt === undefined
  ) {
    return;
  }
  const next: LeaseCursor = {
    id: last.id,
    leaseExpiresAt: last.state.lease.expiresAt,
  };
  if (
    previous !== undefined &&
    (next.leaseExpiresAt < previous.leaseExpiresAt ||
      (next.leaseExpiresAt === previous.leaseExpiresAt &&
        next.id <= previous.id))
  ) {
    return;
  }
  return next;
};

const scanClaimPage = (
  store: QueueStoreService,
  ledger: ReturnType<typeof makeLedger>,
  page: readonly Run[],
  params: {
    readonly activeByPool: ReadonlyMap<PoolName, number>;
    readonly allowed: ReadonlySet<string> | undefined;
    readonly leaseTtlMs: number | undefined;
    readonly now: Instant;
    readonly owner: QueueOwner;
    readonly poolFilter: PoolName | undefined;
    readonly pools: ReadonlyMap<PoolName, ConcurrencyPool>;
  }
) =>
  Effect.gen(function* () {
    const candidates = page.filter((run) =>
      isClaimableRun(
        run,
        params.now,
        params.owner,
        params.pools,
        params.activeByPool,
        params.poolFilter
      )
    );
    let lastConflict: WriteConflictError | undefined;
    for (const run of candidates) {
      const outcome = yield* tryClaimCandidate(store, ledger, run, {
        allowed: params.allowed,
        leaseTtlMs: params.leaseTtlMs,
        now: params.now,
        owner: params.owner,
      });
      if (outcome.kind === "claimed") {
        return { claimed: outcome.result, conflict: undefined };
      }
      if (outcome.kind === "conflict") {
        lastConflict = outcome.error;
      }
    }
    return { claimed: undefined, conflict: lastConflict };
  });

const queuedPageFilter = (
  now: Instant,
  limit: number,
  pool: PoolName | undefined,
  cursor: AvailableCursor | undefined
) => ({
  ...(cursor === undefined ? {} : { after: cursor }),
  availableBefore: now,
  limit,
  orderBy: "availableAt" as const,
  ...(pool === undefined ? {} : { pool }),
  state: "queued" as const,
});

const scanClaimPages = (
  store: QueueStoreService,
  ledger: ReturnType<typeof makeLedger>,
  params: {
    readonly activeByPool: ReadonlyMap<PoolName, number>;
    readonly allowed: ReadonlySet<string> | undefined;
    readonly leaseTtlMs: number | undefined;
    readonly now: Instant;
    readonly owner: QueueOwner;
    readonly poolFilter: PoolName | undefined;
    readonly pools: ReadonlyMap<PoolName, ConcurrencyPool>;
    readonly scanCap: number;
  }
) =>
  Effect.gen(function* () {
    let cursor: AvailableCursor | undefined;
    let scanned = 0;
    let lastConflict: WriteConflictError | undefined;
    while (scanned < params.scanCap) {
      const pageLimit = Math.min(
        DEFAULT_CLAIM_SCAN_LIMIT,
        params.scanCap - scanned
      );
      const page = yield* store.listRuns(
        queuedPageFilter(params.now, pageLimit, params.poolFilter, cursor)
      );
      if (page.length === 0) {
        break;
      }
      scanned += page.length;
      const result = yield* scanClaimPage(store, ledger, page, params);
      if (result.claimed !== undefined) {
        return result.claimed;
      }
      lastConflict = result.conflict ?? lastConflict;
      cursor =
        page.length < pageLimit
          ? undefined
          : advanceAvailableCursor(page, cursor);
      if (cursor === undefined) {
        break;
      }
    }
    if (lastConflict !== undefined) {
      return yield* Effect.fail(lastConflict);
    }
  });

export const claimRun = (
  store: QueueStoreService,
  options: ClaimRunOptions = {}
): Effect.Effect<ClaimedRun | undefined, StoreError> => {
  if (
    options.scanLimit !== undefined &&
    (!Number.isFinite(options.scanLimit) || options.scanLimit <= 0)
  ) {
    return Effect.succeed(undefined);
  }
  const scanCap =
    options.scanLimit === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(1, Math.floor(options.scanLimit));
  const ledger = makeLedger(store);
  const owner = options.owner ?? ephemeralOwner();
  const allowed =
    options.handlerNames === undefined
      ? undefined
      : new Set(options.handlerNames);

  return retryOnConflict(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const pools = new Map(
        (yield* store.listPools).map((pool) => [pool.name, pool])
      );
      const activeByPool = countActiveByPool(
        yield* store.listRuns({
          ...(options.pool === undefined ? {} : { pool: options.pool }),
          state: "running",
        })
      );
      if (
        options.pool !== undefined &&
        isPoolBlocked(pools.get(options.pool), activeByPool)
      ) {
        return;
      }
      return yield* scanClaimPages(store, ledger, {
        activeByPool,
        allowed,
        leaseTtlMs: options.leaseTtlMs,
        now,
        owner,
        poolFilter: options.pool,
        pools,
        scanCap,
      });
    })
  ).pipe(
    Effect.catchIf(
      (error) => error instanceof WriteConflictError,
      () => Effect.succeed(undefined)
    )
  );
};

export const saveRunCheckpoint = (
  store: QueueStoreService,
  runId: RunId,
  lease: Lease,
  value: JsonValue,
  options: SaveRunCheckpointOptions = {}
): Effect.Effect<boolean, StoreError | WriteConflictError> => {
  const ledger = makeLedger(store);
  return retryOnConflict(
    Effect.gen(function* () {
      const run = yield* store.getRun(runId);
      if (!heldBy(run, lease)) {
        return false;
      }
      const now = yield* Clock.currentTimeMillis;
      const expiresAt = leaseExpiry(now, options.leaseTtlMs);
      const state =
        expiresAt === undefined
          ? run.state
          : {
              ...run.state,
              lease: { ...run.state.lease, expiresAt },
            };
      yield* ledger.commit(now, {
        facts: [],
        write: {
          runs: [
            {
              ...run,
              checkpoint: value,
              revision: run.revision + 1,
              state,
            },
          ],
        },
      });
      return true;
    })
  );
};

export const settleRun = (
  store: QueueStoreService,
  runId: RunId,
  lease: Lease,
  exit: Exit.Exit<RunOutcome, ErrorShape>
): Effect.Effect<boolean, StoreError | WriteConflictError> => {
  const ledger = makeLedger(store);
  const settlement = makeSettlement(ledger);
  return retryOnConflict(
    Effect.gen(function* () {
      const run = yield* store.getRun(runId);
      if (!heldBy(run, lease)) {
        return false;
      }
      const job = yield* store.getJob(run.jobId);
      if (job === undefined) {
        return false;
      }
      if (Exit.isFailure(exit) && Cause.isInterruptedOnly(exit.cause)) {
        yield* settlement.interrupt(job, run, "interrupted");
        return true;
      }
      yield* settlement.conclude(job, run, exit);
      return true;
    })
  );
};

const recoverExpiredRun = (
  store: QueueStoreService,
  settlement: ReturnType<typeof makeSettlement>,
  run: Run,
  now: Instant
): Effect.Effect<boolean, StoreError> =>
  Effect.gen(function* () {
    if (run.state.kind !== "running") {
      return false;
    }
    const { expiresAt } = run.state.lease;
    if (expiresAt === undefined || expiresAt > now) {
      return false;
    }
    const job = yield* store.getJob(run.jobId);
    if (job === undefined) {
      return false;
    }
    return yield* settlement.interrupt(job, run, "lease expired").pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error instanceof WriteConflictError,
        () => Effect.succeed(false)
      )
    );
  });

const recoverExpiredPage = (
  store: QueueStoreService,
  settlement: ReturnType<typeof makeSettlement>,
  page: readonly Run[],
  now: Instant,
  remaining: number
): Effect.Effect<readonly RunId[], StoreError> =>
  Effect.gen(function* () {
    const recovered: RunId[] = [];
    for (const run of page) {
      if (recovered.length >= remaining) {
        break;
      }
      if (yield* recoverExpiredRun(store, settlement, run, now)) {
        recovered.push(run.id);
      }
    }
    return recovered;
  });

export const recoverExpiredLeases = (
  store: QueueStoreService,
  options: RecoverExpiredLeasesOptions = {}
): Effect.Effect<readonly RunId[], StoreError> => {
  const targetLimit = Math.floor(options.limit ?? 100);
  if (!Number.isFinite(targetLimit) || targetLimit <= 0) {
    return Effect.succeed([]);
  }
  const ledger = makeLedger(store);
  const settlement = makeSettlement(ledger);
  return Effect.gen(function* () {
    const now = options.now ?? (yield* Clock.currentTimeMillis);
    const interrupted: RunId[] = [];
    let cursor: LeaseCursor | undefined;
    while (interrupted.length < targetLimit) {
      const remaining = targetLimit - interrupted.length;
      const page = yield* store.listRuns({
        ...(cursor === undefined ? {} : { after: cursor }),
        leaseExpiredBefore: now,
        limit: remaining,
        orderBy: "leaseExpiresAt",
        state: "running",
      });
      if (page.length === 0) {
        break;
      }
      interrupted.push(
        ...(yield* recoverExpiredPage(store, settlement, page, now, remaining))
      );
      cursor =
        page.length < remaining ? undefined : advanceLeaseCursor(page, cursor);
      if (cursor === undefined) {
        break;
      }
    }
    return interrupted;
  });
};

export const cancelJob = (
  store: QueueStoreService,
  id: JobId | RunId,
  reason?: string
): Effect.Effect<
  void,
  JobNotFoundError | RunNotFoundError | StoreError | WriteConflictError
> => {
  const ledger = makeLedger(store);
  return retryOnConflict(
    Effect.gen(function* () {
      let run: Run | undefined;
      if (isJobId(id)) {
        const job = yield* ledger.requireJob(id);
        if (!isTerminalJob(job.state)) {
          const runs = yield* store.listRuns({ jobId: id });
          run = runs.find((candidate) => isOpenRun(candidate.state));
        }
      } else {
        const found = yield* ledger.requireRun(id);
        run = isOpenRun(found.state) ? found : undefined;
      }
      if (run === undefined) {
        return;
      }
      const job = yield* ledger.requireJob(run.jobId);
      const now = yield* Clock.currentTimeMillis;
      const blocking =
        run.state.kind === "suspended"
          ? yield* store.getSuspension(run.state.suspensionId)
          : undefined;
      const cancelled = cancellation({
        job,
        now,
        reason,
        run,
        suspension: blocking,
      });
      yield* ledger.commit(now, cancelled.change);
    })
  );
};

export const renewLease = (
  store: QueueStoreService,
  runId: RunId,
  lease: Lease,
  options: RenewLeaseOptions
): Effect.Effect<Lease | undefined, StoreError | WriteConflictError> => {
  const ledger = makeLedger(store);
  return retryOnConflict(
    Effect.gen(function* () {
      const run = yield* store.getRun(runId);
      if (!heldBy(run, lease)) {
        return;
      }
      const now = yield* Clock.currentTimeMillis;
      const expiresAt = leaseExpiry(now, options.leaseTtlMs);
      if (expiresAt === undefined) {
        return run.state.lease;
      }
      const nextLease: Lease = { ...run.state.lease, expiresAt };
      yield* ledger.commit(now, {
        facts: [],
        write: {
          runs: [
            {
              ...run,
              revision: run.revision + 1,
              state: { ...run.state, lease: nextLease },
            },
          ],
        },
      });
      return nextLease;
    })
  );
};

export const yieldRun = (
  store: QueueStoreService,
  runId: RunId,
  lease: Lease,
  options: YieldRunOptions = {}
): Effect.Effect<boolean, StoreError | WriteConflictError> => {
  const ledger = makeLedger(store);
  return retryOnConflict(
    Effect.gen(function* () {
      const run = yield* store.getRun(runId);
      if (!heldBy(run, lease)) {
        return false;
      }
      const job = yield* store.getJob(run.jobId);
      if (job === undefined) {
        return false;
      }
      const now = yield* Clock.currentTimeMillis;
      yield* ledger.commit(
        now,
        yielding({
          availableAt: now + delayOf(options.delayMs),
          ...(options.checkpoint === undefined
            ? {}
            : { checkpoint: options.checkpoint }),
          job,
          now,
          run,
        })
      );
      return true;
    })
  );
};
