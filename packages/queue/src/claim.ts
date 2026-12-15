import { sameInstance } from "@foundry/lib/instance-identity";
import type { JsonValue } from "@foundry/lib/json";
import { createPortableProcess } from "@foundry/lib/process-identity";
import { Clock, Effect } from "effect";
import {
  type ConcurrencyPool,
  type Instant,
  isTerminalJob,
  type Job,
  type Lease,
  type PoolName,
  type QueueOwner,
  type Run,
  type RunId,
  type StoreError,
  WriteConflictError,
} from "./domain";
import { makeLedger, retryOnConflict } from "./ledger";
import { makeSettlement } from "./settlement";
import type { QueueStoreService } from "./store/index";
import {
  availableAt,
  DEFAULT_POOL_LIMIT,
  leaseExpiry,
  starting,
  validPoolLimit,
} from "./transitions";

const DEFAULT_CLAIM_SCAN_LIMIT = 256;
const DEFAULT_WAKE_SCAN_LIMIT = 256;

const ephemeralOwner = (): QueueOwner => ({
  ...createPortableProcess(),
  instanceId: crypto.randomUUID(),
});

export interface ClaimRunOptions {
  readonly handlerNames?: readonly string[];
  readonly includeResolutions?: boolean;
  readonly leaseTtlMs?: number;
  readonly owner?: QueueOwner;
  readonly pool?: PoolName;
  readonly scanLimit?: number;
}

export interface ClaimedRun {
  readonly job: Job;
  readonly lease: Lease;
  readonly resolutions: ReadonlyMap<string, JsonValue>;
  readonly run: Run;
}

export interface RecoverExpiredLeasesOptions {
  readonly limit?: number;
  readonly now?: Instant;
}

export interface NextWakeAtOptions {
  readonly pool?: PoolName;
}

interface AvailableCursor {
  readonly availableAt: Instant;
  readonly id: RunId;
}

interface LeaseCursor {
  readonly id: RunId;
  readonly leaseExpiresAt: Instant;
}

interface ClaimAttemptContext {
  readonly allowed: ReadonlySet<string> | undefined;
  readonly includeResolutions: boolean | undefined;
  readonly leaseTtlMs: number | undefined;
  readonly ledger: ReturnType<typeof makeLedger>;
  readonly now: Instant;
  readonly owner: QueueOwner;
  readonly pools: ReadonlyMap<PoolName, ConcurrencyPool>;
  readonly store: QueueStoreService;
}

const poolLimitOf = (
  pools: ReadonlyMap<PoolName, ConcurrencyPool>,
  name: PoolName
): number => {
  const pool = pools.get(name);
  if (pool === undefined) {
    return DEFAULT_POOL_LIMIT;
  }
  return validPoolLimit(pool.limit) ? pool.limit : 0;
};

const countRunningByPool = (running: readonly Run[]): Map<PoolName, number> => {
  const activeByPool = new Map<PoolName, number>();
  for (const activeRun of running) {
    activeByPool.set(
      activeRun.pool,
      (activeByPool.get(activeRun.pool) ?? 0) + 1
    );
  }
  return activeByPool;
};

const loadActiveCountsByPool = (
  store: QueueStoreService,
  pool?: PoolName
): Effect.Effect<ReadonlyMap<PoolName, number>, StoreError> =>
  Effect.map(
    store.listRuns({
      ...(pool === undefined ? {} : { pool }),
      state: "running",
    }),
    countRunningByPool
  );

const isPoolBlocked = (
  pool: ConcurrencyPool | undefined,
  name: PoolName,
  activeByPool: ReadonlyMap<PoolName, number>
): boolean => {
  if (pool?.state === "paused") {
    return true;
  }
  if (pool !== undefined && !validPoolLimit(pool.limit)) {
    return true;
  }
  const limit = pool === undefined ? DEFAULT_POOL_LIMIT : pool.limit;
  return (activeByPool.get(name) ?? 0) >= limit;
};

const isClaimableRun = (
  run: Run,
  now: Instant,
  owner: QueueOwner,
  pools: ReadonlyMap<PoolName, ConcurrencyPool>,
  activeByPool: ReadonlyMap<PoolName, number>,
  blockedPools: ReadonlySet<PoolName>,
  poolFilter: PoolName | undefined
): boolean => {
  if (run.state.kind !== "queued") {
    return false;
  }
  if (run.state.owner !== undefined && !sameInstance(run.state.owner, owner)) {
    return false;
  }
  if (
    availableAt(run) > now ||
    (poolFilter !== undefined && run.pool !== poolFilter) ||
    blockedPools.has(run.pool)
  ) {
    return false;
  }
  return !isPoolBlocked(pools.get(run.pool), run.pool, activeByPool);
};

const loadRunResolutions = (
  store: QueueStoreService,
  runId: RunId,
  includeResolutions: boolean | undefined
): Effect.Effect<ReadonlyMap<string, JsonValue>, StoreError> =>
  includeResolutions === false
    ? Effect.succeed(new Map<string, JsonValue>())
    : Effect.map(
        store.listSuspensions({ runId, state: "resolved" }),
        (suspensions) =>
          new Map(
            suspensions.flatMap((suspension) =>
              suspension.state.kind === "resolved"
                ? [[suspension.key, suspension.state.value] as const]
                : []
            )
          )
      );

const tryClaimCandidate = (
  context: ClaimAttemptContext,
  run: Run
): Effect.Effect<
  | { readonly kind: "claimed"; readonly result: ClaimedRun }
  | { readonly kind: "conflict"; readonly error: WriteConflictError }
  | { readonly kind: "skip" },
  StoreError
> =>
  Effect.gen(function* () {
    const job = yield* context.store.getJob(run.jobId);
    if (
      job === undefined ||
      isTerminalJob(job.state) ||
      (context.allowed !== undefined && !context.allowed.has(job.handler.name))
    ) {
      return { kind: "skip" as const };
    }
    const resolutions = yield* loadRunResolutions(
      context.store,
      run.id,
      context.includeResolutions
    );
    const expiresAt = leaseExpiry(context.now, context.leaseTtlMs);
    const { active, change, running } = starting({
      ...(expiresAt === undefined ? {} : { expiresAt }),
      job,
      now: context.now,
      owner: context.owner,
      poolLimit: poolLimitOf(context.pools, run.pool),
      run,
    });
    const outcome = yield* context.ledger.commit(context.now, change).pipe(
      Effect.as({ kind: "ok" as const }),
      Effect.catchIf(
        (error) => error instanceof WriteConflictError,
        (error) => Effect.succeed({ error, kind: "conflict" as const })
      )
    );
    if (outcome.kind === "conflict") {
      return outcome;
    }
    if (running.state.kind !== "running") {
      return { kind: "skip" as const };
    }
    return {
      kind: "claimed" as const,
      result: {
        job: active,
        lease: running.state.lease,
        resolutions,
        run: running,
      } satisfies ClaimedRun,
    };
  });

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

const isPoolCapacityConflict = (
  error: WriteConflictError,
  pool: PoolName
): boolean =>
  error.reason === "pool_capacity" ||
  (error.reason === undefined && error.id === pool);

const scanClaimPage = (
  context: ClaimAttemptContext,
  page: readonly Run[],
  params: {
    readonly activeByPool: ReadonlyMap<PoolName, number>;
    readonly blockedPools: Set<PoolName>;
    readonly poolFilter: PoolName | undefined;
    readonly pools: ReadonlyMap<PoolName, ConcurrencyPool>;
  }
) =>
  Effect.gen(function* () {
    let lastConflict: WriteConflictError | undefined;
    for (const run of page) {
      if (
        !isClaimableRun(
          run,
          context.now,
          context.owner,
          params.pools,
          params.activeByPool,
          params.blockedPools,
          params.poolFilter
        )
      ) {
        continue;
      }
      const outcome = yield* tryClaimCandidate(context, run);
      if (outcome.kind === "claimed") {
        return {
          claimed: outcome.result,
          conflict: undefined,
          exhaustedFilter: false,
        };
      }
      if (outcome.kind !== "conflict") {
        continue;
      }
      if (!isPoolCapacityConflict(outcome.error, run.pool)) {
        lastConflict = outcome.error;
        continue;
      }
      params.blockedPools.add(run.pool);
      if (params.poolFilter === run.pool) {
        return {
          claimed: undefined,
          conflict: undefined,
          exhaustedFilter: true,
        };
      }
    }
    return {
      claimed: undefined,
      conflict: lastConflict,
      exhaustedFilter: false,
    };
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
  context: ClaimAttemptContext,
  params: {
    readonly activeByPool: ReadonlyMap<PoolName, number>;
    readonly poolFilter: PoolName | undefined;
    readonly pools: ReadonlyMap<PoolName, ConcurrencyPool>;
    readonly scanCap: number;
  }
) =>
  Effect.gen(function* () {
    const blockedPools = new Set<PoolName>();
    let cursor: AvailableCursor | undefined;
    let scanned = 0;
    let lastConflict: WriteConflictError | undefined;
    while (scanned < params.scanCap) {
      const pageLimit = Math.min(
        DEFAULT_CLAIM_SCAN_LIMIT,
        params.scanCap - scanned
      );
      const page = yield* context.store.listRuns(
        queuedPageFilter(context.now, pageLimit, params.poolFilter, cursor)
      );
      if (page.length === 0) {
        break;
      }
      scanned += page.length;
      const result = yield* scanClaimPage(context, page, {
        ...params,
        blockedPools,
      });
      if (result.claimed !== undefined) {
        return result.claimed;
      }
      if (result.exhaustedFilter) {
        return;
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
      const activeByPool = yield* loadActiveCountsByPool(store, options.pool);
      if (
        options.pool !== undefined &&
        isPoolBlocked(pools.get(options.pool), options.pool, activeByPool)
      ) {
        return;
      }
      const context: ClaimAttemptContext = {
        allowed,
        includeResolutions: options.includeResolutions,
        leaseTtlMs: options.leaseTtlMs,
        ledger,
        now,
        owner,
        pools,
        store,
      };
      return yield* scanClaimPages(context, {
        activeByPool,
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
    return yield* settlement.interrupt(job, run, "lease expired", now).pipe(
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

const soonestQueuedInPool = (
  store: QueueStoreService,
  pool?: PoolName
): Effect.Effect<Instant | undefined, StoreError> =>
  Effect.map(
    store.listRuns({
      limit: 1,
      orderBy: "availableAt",
      ...(pool === undefined ? {} : { pool }),
      state: "queued",
    }),
    ([soonest]) =>
      soonest?.state.kind === "queued" ? soonest.state.availableAt : undefined
  );

const soonestEligibleQueuedWakeAt = (
  store: QueueStoreService,
  poolFilter: PoolName | undefined,
  blockedPools: ReadonlySet<PoolName>
): Effect.Effect<Instant | undefined, StoreError> =>
  Effect.gen(function* () {
    if (poolFilter !== undefined && blockedPools.has(poolFilter)) {
      return;
    }
    if (blockedPools.size === 0 || poolFilter !== undefined) {
      return yield* soonestQueuedInPool(store, poolFilter);
    }
    let after: AvailableCursor | undefined;
    do {
      const page = yield* store.listRuns({
        ...(after === undefined ? {} : { after }),
        limit: DEFAULT_WAKE_SCAN_LIMIT,
        orderBy: "availableAt",
        state: "queued",
      });
      const found = page.find(
        (run) => run.state.kind === "queued" && !blockedPools.has(run.pool)
      );
      if (found?.state.kind === "queued") {
        return found.state.availableAt;
      }
      after =
        page.length < DEFAULT_WAKE_SCAN_LIMIT
          ? undefined
          : advanceAvailableCursor(page, after);
    } while (after !== undefined);
  });

const soonestLeaseExpiry = (running: readonly Run[]): Instant | undefined => {
  let soonest: Instant | undefined;
  for (const run of running) {
    if (run.state.kind !== "running") {
      continue;
    }
    const { expiresAt } = run.state.lease;
    if (expiresAt !== undefined) {
      soonest =
        soonest === undefined ? expiresAt : Math.min(soonest, expiresAt);
    }
  }
  return soonest;
};

export const nextWakeAt = (
  store: QueueStoreService,
  options: NextWakeAtOptions = {}
): Effect.Effect<Instant | undefined, StoreError> =>
  Effect.gen(function* () {
    const pools = yield* store.listPools;
    const running = yield* store.listRuns({
      ...(options.pool === undefined ? {} : { pool: options.pool }),
      state: "running",
    });
    const activeByPool = countRunningByPool(running);
    const poolByName = new Map(pools.map((pool) => [pool.name, pool]));
    const allPools = new Set([...poolByName.keys(), ...activeByPool.keys()]);
    const blockedPools = new Set(
      [...allPools].filter((name) =>
        isPoolBlocked(poolByName.get(name), name, activeByPool)
      )
    );
    const queuedAt = yield* soonestEligibleQueuedWakeAt(
      store,
      options.pool,
      blockedPools
    );
    const leaseAt = soonestLeaseExpiry(running);
    if (queuedAt === undefined) {
      return leaseAt;
    }
    if (leaseAt === undefined) {
      return queuedAt;
    }
    return Math.min(queuedAt, leaseAt);
  });
