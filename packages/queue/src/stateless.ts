import type { JsonValue } from "@foundry/lib/json";
import { Cause, Clock, Effect, Exit } from "effect";
import {
  DEFAULT_POOL,
  type ErrorShape,
  type InvalidRetryPolicyError,
  isOpenRun,
  isTerminalJob,
  type Job,
  type JobId,
  type JobNotFoundError,
  JobNotSettledError,
  type Lease,
  type QueueOwner,
  type Run,
  RunAlreadyExistsError,
  type RunId,
  type RunNotFoundError,
  type RunOutcome,
  StaleSuspensionRevisionError,
  type StoreError,
  type Suspension,
  SuspensionAlreadySettledError,
  type SuspensionId,
  type SuspensionNotFoundError,
  type WriteConflictError,
} from "./domain";
import { type Ledger, makeLedger, newId, retryOnConflict } from "./ledger";
import { checkRetryPolicy } from "./retry";
import type { ResolveSuspensionOptions, SubmitJobInput } from "./service";
import { makeSettlement } from "./settlement";
import type { QueueStoreService } from "./store/index";
import {
  cancellation,
  delayOf,
  heldBy,
  leaseExpiry,
  queuedRun,
  removal,
  resolution,
  submission,
  suspensionCancellation,
  yielding,
} from "./transitions";

const isJobId = (id: JobId | RunId): id is JobId => id.startsWith("jb-");

export interface EnqueueJobOptions {
  readonly owner?: QueueOwner;
}

export interface SaveRunCheckpointOptions {
  readonly leaseTtlMs?: number;
}

export interface RenewLeaseOptions {
  readonly leaseTtlMs: number;
}

export interface YieldRunOptions {
  readonly checkpoint?: JsonValue;
  readonly delayMs?: number;
  readonly owner?: QueueOwner;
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
      const now = yield* Clock.currentTimeMillis;
      const run = yield* store.getRun(runId);
      if (!heldBy(run, lease, now)) {
        return false;
      }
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
      const now = yield* Clock.currentTimeMillis;
      const run = yield* store.getRun(runId);
      if (!heldBy(run, lease, now)) {
        return false;
      }
      const job = yield* store.getJob(run.jobId);
      if (job === undefined || isTerminalJob(job.state)) {
        return false;
      }
      if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
        yield* settlement.interrupt(job, run, "interrupted");
        return true;
      }
      yield* settlement.conclude(job, run, exit);
      return true;
    })
  );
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

export const resolveSuspensionOn = (
  ledger: Ledger,
  suspensionId: SuspensionId,
  value: JsonValue,
  options: ResolveSuspensionOptions = {}
): Effect.Effect<
  Suspension,
  | JobNotFoundError
  | RunNotFoundError
  | StaleSuspensionRevisionError
  | StoreError
  | SuspensionAlreadySettledError
  | SuspensionNotFoundError
  | WriteConflictError
> =>
  Effect.gen(function* () {
    const suspension = yield* ledger.requireSuspension(suspensionId);
    if (suspension.state.kind !== "pending") {
      return yield* Effect.fail(
        new SuspensionAlreadySettledError({ suspension })
      );
    }
    if (
      options.expectedRevision !== undefined &&
      options.expectedRevision !== suspension.revision
    ) {
      return yield* Effect.fail(
        new StaleSuspensionRevisionError({
          expectedRevision: options.expectedRevision,
          suspension,
        })
      );
    }
    const run = yield* ledger.requireRun(suspension.runId);
    const job = yield* ledger.requireJob(run.jobId);
    const now = yield* Clock.currentTimeMillis;
    const { change, resolved } = resolution({
      job,
      now,
      run,
      suspension,
      value,
    });
    yield* ledger.commit(now, change);
    return resolved;
  });

export const resolveSuspension = (
  store: QueueStoreService,
  suspensionId: SuspensionId,
  value: JsonValue,
  options: ResolveSuspensionOptions = {}
): Effect.Effect<
  Suspension,
  | JobNotFoundError
  | RunNotFoundError
  | StaleSuspensionRevisionError
  | StoreError
  | SuspensionAlreadySettledError
  | SuspensionNotFoundError
  | WriteConflictError
> =>
  retryOnConflict(
    resolveSuspensionOn(makeLedger(store), suspensionId, value, options)
  );

export const cancelSuspensionOn = (
  ledger: Ledger,
  suspensionId: SuspensionId,
  reason?: string
): Effect.Effect<
  Suspension,
  | JobNotFoundError
  | RunNotFoundError
  | StoreError
  | SuspensionAlreadySettledError
  | SuspensionNotFoundError
  | WriteConflictError
> =>
  Effect.gen(function* () {
    const suspension = yield* ledger.requireSuspension(suspensionId);
    if (suspension.state.kind !== "pending") {
      return yield* Effect.fail(
        new SuspensionAlreadySettledError({ suspension })
      );
    }
    const run = yield* ledger.requireRun(suspension.runId);
    const now = yield* Clock.currentTimeMillis;
    if (
      run.state.kind === "suspended" &&
      run.state.suspensionId === suspension.id
    ) {
      const job = yield* ledger.requireJob(run.jobId);
      if (!isTerminalJob(job.state)) {
        const cancelled = cancellation({
          job,
          now,
          reason,
          run,
          suspension,
        });
        yield* ledger.commit(now, cancelled.change);
        if (cancelled.suspension !== undefined) {
          return cancelled.suspension;
        }
      }
    }
    const cancelled = suspensionCancellation({ now, reason, suspension });
    yield* ledger.commit(now, cancelled.change);
    return cancelled.suspension;
  });

export const cancelSuspension = (
  store: QueueStoreService,
  suspensionId: SuspensionId,
  reason?: string
): Effect.Effect<
  Suspension,
  | JobNotFoundError
  | RunNotFoundError
  | StoreError
  | SuspensionAlreadySettledError
  | SuspensionNotFoundError
  | WriteConflictError
> =>
  retryOnConflict(cancelSuspensionOn(makeLedger(store), suspensionId, reason));

export const renewLease = (
  store: QueueStoreService,
  runId: RunId,
  lease: Lease,
  options: RenewLeaseOptions
): Effect.Effect<Lease | undefined, StoreError | WriteConflictError> => {
  const ledger = makeLedger(store);
  return retryOnConflict(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const run = yield* store.getRun(runId);
      if (!heldBy(run, lease, now)) {
        return;
      }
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
      const now = yield* Clock.currentTimeMillis;
      const run = yield* store.getRun(runId);
      if (!heldBy(run, lease, now)) {
        return false;
      }
      const job = yield* store.getJob(run.jobId);
      if (job === undefined || isTerminalJob(job.state)) {
        return false;
      }
      yield* ledger.commit(
        now,
        yielding({
          ...(options.checkpoint === undefined
            ? {}
            : { checkpoint: options.checkpoint }),
          ...(options.delayMs === undefined
            ? {}
            : { delayMs: options.delayMs }),
          ...(options.owner === undefined ? {} : { owner: options.owner }),
          job,
          now,
          run,
        })
      );
      return true;
    })
  );
};

export const deleteJobOn = (
  ledger: Ledger,
  id: JobId
): Effect.Effect<
  void,
  JobNotFoundError | JobNotSettledError | StoreError | WriteConflictError
> =>
  Effect.gen(function* () {
    const job = yield* ledger.requireJob(id);
    if (!isTerminalJob(job.state)) {
      return yield* Effect.fail(new JobNotSettledError({ job }));
    }
    const runs = yield* ledger.store.listRuns({ jobId: id });
    const suspensions = (yield* Effect.forEach(runs, (run) =>
      ledger.store.listSuspensions({ runId: run.id })
    )).flat();
    const now = yield* Clock.currentTimeMillis;
    yield* ledger.commit(now, removal(job, runs, suspensions));
  });

export const deleteJob = (
  store: QueueStoreService,
  id: JobId
): Effect.Effect<
  void,
  JobNotFoundError | JobNotSettledError | StoreError | WriteConflictError
> => retryOnConflict(deleteJobOn(makeLedger(store), id));
