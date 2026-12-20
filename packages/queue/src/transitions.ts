import { sameInstance } from "@foundry/lib/instance-identity";
import type { JsonValue } from "@foundry/lib/json";
import {
  type ErrorShape,
  type Instant,
  isTerminalJob,
  type Job,
  type JobId,
  type Lease,
  type PoolName,
  type QueueEvent,
  type QueueOwner,
  type Run,
  type RunId,
  type Suspension,
} from "./domain";
import type { QueueWrite } from "./store/index";

type Fact = QueueEvent extends infer Event
  ? Event extends QueueEvent
    ? Omit<Event, "at" | "id">
    : never
  : never;

export interface Change {
  readonly facts: readonly Fact[];
  readonly write: QueueWrite;
}

export interface FollowUp {
  readonly facts: readonly Fact[];
  readonly jobs: readonly Job[];
  readonly runs: readonly Run[];
}

export interface QueuedRunInput {
  readonly at: Instant;
  readonly attempt: number;
  readonly checkpoint?: JsonValue;
  readonly id: RunId;
  readonly jobId: JobId;
  readonly now: Instant;
  readonly owner?: QueueOwner;
  readonly pool: PoolName;
}

export const DEFAULT_POOL_LIMIT = 1;

export const validPoolLimit = (limit: number): boolean =>
  limit === Number.POSITIVE_INFINITY || (Number.isInteger(limit) && limit >= 1);

export const bump = (run: Run, state: Run["state"]): Run => ({
  ...run,
  revision: run.revision + 1,
  state,
});

export const availableAt = (run: Run) =>
  run.state.kind === "queued" ? run.state.availableAt : 0;

export const delayOf = (delayMs: number | undefined): number =>
  delayMs !== undefined && Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;

export const sameLease = (one: Lease, other: Lease): boolean =>
  one.claimedAt === other.claimedAt &&
  one.generation === other.generation &&
  sameInstance(one.owner, other.owner);

export const heldBy = (
  run: Run | undefined,
  lease: Lease,
  now: Instant
): run is Run & { readonly state: { readonly kind: "running" } } =>
  run?.state.kind === "running" &&
  sameLease(run.state.lease, lease) &&
  (run.state.lease.expiresAt === undefined || run.state.lease.expiresAt > now);

export const leaseExpiry = (
  now: Instant,
  leaseTtlMs: number | undefined
): Instant | undefined =>
  leaseTtlMs !== undefined && Number.isFinite(leaseTtlMs) && leaseTtlMs > 0
    ? now + leaseTtlMs
    : undefined;

export const queuedRun = (input: QueuedRunInput): Run => ({
  attempt: input.attempt,
  ...(input.checkpoint === undefined ? {} : { checkpoint: input.checkpoint }),
  id: input.id,
  jobId: input.jobId,
  pool: input.pool,
  revision: 0,
  state: {
    availableAt: input.at,
    kind: "queued",
    ...(input.owner === undefined ? {} : { owner: input.owner }),
    queuedAt: input.now,
  },
});

export const submission = (job: Job, run: Run): Change => ({
  facts: [
    { job, type: "job.submitted" },
    { run, type: "run.queued" },
  ],
  write: { jobs: [job], runs: [run] },
});

export const nextAttempt = (ended: Run, at: Instant, now: Instant): Run => ({
  ...ended,
  attempt: ended.attempt + 1,
  revision: ended.revision + 2,
  state: { availableAt: at, kind: "queued", queuedAt: now },
});

const endedWrite = (ended: Run, next: FollowUp): QueueWrite =>
  next.runs.some((run) => run.id === ended.id)
    ? {
        expected: { runs: [{ id: ended.id, revision: ended.revision - 1 }] },
        jobs: next.jobs,
        runs: next.runs,
      }
    : { jobs: next.jobs, runs: [ended, ...next.runs] };

export const retrying = (job: Job, retry: Run): FollowUp => ({
  facts: [{ run: retry, type: "run.queued" }],
  jobs: [{ ...job, state: { kind: "pending" } }],
  runs: [retry],
});

export const failedJob = ({
  error,
  job,
  now,
  run,
}: {
  readonly error: ErrorShape;
  readonly job: Job;
  readonly now: Instant;
  readonly run: Run;
}): FollowUp => {
  const failed: Job = {
    ...job,
    state: { error, failedAt: now, kind: "failed", lastRunId: run.id },
  };
  return {
    facts: [{ job: failed, type: "job.settled" }],
    jobs: [failed],
    runs: [],
  };
};

export const failure = ({
  error,
  next,
  now,
  run,
}: {
  readonly error: ErrorShape;
  readonly next: FollowUp;
  readonly now: Instant;
  readonly run: Run;
}): Change => {
  const failed = bump(run, {
    error,
    failedAt: now,
    kind: "failed",
    retryable: next.runs.length > 0,
  });
  return {
    facts: [{ run: failed, type: "run.failed" }, ...next.facts],
    write: endedWrite(failed, next),
  };
};

export const interruption = ({
  next,
  now,
  reason,
  run,
}: {
  readonly next: FollowUp;
  readonly now: Instant;
  readonly reason: string;
  readonly run: Run & { readonly state: { readonly kind: "running" } };
}): Change => {
  const interrupted = bump(run, {
    interruptedAt: now,
    kind: "interrupted",
    lease: run.state.lease,
    reason,
  });
  return {
    facts: [{ run: interrupted, type: "run.interrupted" }, ...next.facts],
    write: endedWrite(interrupted, next),
  };
};

export const completion = ({
  job,
  now,
  output,
  run,
}: {
  readonly job: Job;
  readonly now: Instant;
  readonly output: JsonValue;
  readonly run: Run;
}): Change => {
  const done = bump(run, { completedAt: now, kind: "complete", output });
  const settled: Job = {
    ...job,
    state: { completedAt: now, kind: "complete", output, runId: run.id },
  };
  return {
    facts: [
      { run: done, type: "run.completed" },
      { job: settled, type: "job.settled" },
    ],
    write: { jobs: [settled], runs: [done] },
  };
};

export const yielding = ({
  checkpoint,
  delayMs,
  job,
  now,
  owner,
  run,
}: {
  readonly checkpoint?: JsonValue;
  readonly delayMs?: number;
  readonly job: Job;
  readonly now: Instant;
  readonly owner?: QueueOwner;
  readonly run: Run;
}): Change => {
  const updatedRun = checkpoint === undefined ? run : { ...run, checkpoint };
  const queued = bump(updatedRun, {
    availableAt: now + delayOf(delayMs),
    kind: "queued",
    ...(owner === undefined ? {} : { owner }),
    queuedAt: now,
  });
  return {
    facts: [{ run: queued, type: "run.queued" }],
    write: {
      jobs: [{ ...job, state: { kind: "pending" } }],
      runs: [queued],
    },
  };
};

export const suspending = ({
  job,
  now,
  opened,
  run,
  suspension,
}: {
  readonly job: Job;
  readonly now: Instant;
  readonly opened: boolean;
  readonly run: Run;
  readonly suspension: Suspension;
}): Change => {
  const suspended = bump(run, {
    kind: "suspended",
    suspendedAt: now,
    suspensionId: suspension.id,
  });
  return {
    facts: [
      { run: suspended, type: "run.suspended" },
      ...(opened ? [{ suspension, type: "suspension.opened" } as const] : []),
    ],
    write: {
      jobs: [
        {
          ...job,
          state: {
            kind: "suspended",
            runId: run.id,
            suspensionId: suspension.id,
          },
        },
      ],
      runs: [suspended],
      suspensions: opened ? [suspension] : [],
    },
  };
};

export const cancellation = ({
  job,
  now,
  reason,
  run,
  suspension,
}: {
  readonly job: Job;
  readonly now: Instant;
  readonly reason: string | undefined;
  readonly run: Run;
  readonly suspension: Suspension | undefined;
}): {
  readonly change: Change;
  readonly suspension: Suspension | undefined;
} => {
  const cancelled = { cancelledAt: now, kind: "cancelled", reason } as const;
  const cancelledRun = bump(run, cancelled);
  const cancelledJob: Job = { ...job, state: cancelled };
  const cancelledSuspension: Suspension | undefined =
    suspension?.state.kind === "pending"
      ? { ...suspension, revision: suspension.revision + 1, state: cancelled }
      : undefined;
  return {
    change: {
      facts: [
        ...(cancelledSuspension
          ? [
              {
                suspension: cancelledSuspension,
                type: "suspension.cancelled",
              } as const,
            ]
          : []),
        { run: cancelledRun, type: "run.cancelled" },
        { job: cancelledJob, type: "job.settled" },
      ],
      write: {
        jobs: [cancelledJob],
        runs: [cancelledRun],
        suspensions: cancelledSuspension ? [cancelledSuspension] : [],
      },
    },
    suspension: cancelledSuspension,
  };
};

export const suspensionCancellation = ({
  now,
  reason,
  suspension,
}: {
  readonly now: Instant;
  readonly reason: string | undefined;
  readonly suspension: Suspension;
}): { readonly change: Change; readonly suspension: Suspension } => {
  const cancelled: Suspension = {
    ...suspension,
    revision: suspension.revision + 1,
    state: { cancelledAt: now, kind: "cancelled", reason },
  };
  return {
    change: {
      facts: [{ suspension: cancelled, type: "suspension.cancelled" }],
      write: { suspensions: [cancelled] },
    },
    suspension: cancelled,
  };
};

export const starting = ({
  expiresAt,
  job,
  now,
  owner,
  poolLimit,
  run,
}: {
  readonly expiresAt?: Instant;
  readonly job: Job;
  readonly now: Instant;
  readonly owner: QueueOwner;
  readonly poolLimit: number;
  readonly run: Run;
}): {
  readonly active: Job;
  readonly change: Change;
  readonly running: Run;
} => {
  const lease: Lease = {
    claimedAt: now,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    generation: run.revision + 1,
    owner,
  };
  const running = bump(
    { ...run, startedAt: run.startedAt ?? now },
    { kind: "running", lease }
  );
  const active: Job = {
    ...job,
    state: { attempt: run.attempt, kind: "active", runId: run.id },
  };
  return {
    active,
    change: {
      facts: [{ run: running, type: "run.started" }],
      write: {
        expected: { poolCapacity: [{ limit: poolLimit, pool: run.pool }] },
        jobs: [active],
        runs: [running],
      },
    },
    running,
  };
};

export const resolution = ({
  job,
  now,
  run,
  value,
  suspension,
}: {
  readonly job: Job;
  readonly now: Instant;
  readonly run: Run;
  readonly value: JsonValue;
  readonly suspension: Suspension;
}): { readonly change: Change; readonly resolved: Suspension } => {
  const resolved: Suspension = {
    ...suspension,
    revision: suspension.revision + 1,
    state: { kind: "resolved", resolvedAt: now, value },
  };
  const resumed = bump(run, {
    availableAt: now,
    kind: "queued",
    queuedAt: now,
  });
  const live =
    !isTerminalJob(job.state) &&
    run.state.kind === "suspended" &&
    run.state.suspensionId === suspension.id;
  return {
    change: {
      facts: [
        { suspension: resolved, type: "suspension.resolved" },
        ...(live ? [{ run: resumed, type: "run.resumed" } as const] : []),
      ],
      write: live
        ? {
            jobs: [{ ...job, state: { kind: "pending" } }],
            runs: [resumed],
            suspensions: [resolved],
          }
        : { suspensions: [resolved] },
    },
    resolved,
  };
};

export const removal = (
  job: Job,
  runs: readonly Run[],
  suspensions: readonly Suspension[]
): Change => ({
  facts: [{ job, runIds: runs.map((run) => run.id), type: "job.removed" }],
  write: {
    deleteJobs: [job.id],
    deleteRuns: runs.map((run) => run.id),
    deleteSuspensions: suspensions.map((suspension) => suspension.id),
    expected: {
      runs: runs.map((run) => ({ id: run.id, revision: run.revision })),
    },
  },
});

export const claimOf = (
  run: Run,
  self: QueueOwner,
  gone: (owner: QueueOwner) => boolean
): "adopt" | "mine" | "skip" => {
  const owner = run.state.kind === "queued" ? run.state.owner : self;
  if (owner === undefined || sameInstance(owner, self)) {
    return "mine";
  }
  return gone(owner) ? "adopt" : "skip";
};
