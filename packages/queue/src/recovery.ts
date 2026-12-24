import { instanceGone } from "@foundry/lib/instance-identity";
import {
  neverGone,
  type ProcessIdentity,
  sameProcess,
} from "@foundry/lib/process-identity";
import { Clock, Effect } from "effect";
import type { Capacity } from "./capacity";
import {
  type Instant,
  type QueueOwner,
  type RecoverySummary,
  type Run,
  type RunId,
  WriteConflictError,
} from "./domain";
import { type Ledger, retryOnConflict } from "./ledger";
import type { RecoverOptions, RunHandler } from "./service";
import type { Settlement } from "./settlement";
import { bump, claimOf } from "./transitions";

type Gone = (owner: QueueOwner) => boolean;

const closedQueueInstances = new Map<string, Instant>();
let soonestPruneAfter = Number.POSITIVE_INFINITY;

const pruneClosedQueueInstances = (now: Instant): void => {
  if (now < soonestPruneAfter) {
    return;
  }
  let nextSoonest = Number.POSITIVE_INFINITY;
  for (const [id, pruneAfter] of closedQueueInstances) {
    if (pruneAfter <= now) {
      closedQueueInstances.delete(id);
    } else if (pruneAfter < nextSoonest) {
      nextSoonest = pruneAfter;
    }
  }
  soonestPruneAfter = nextSoonest;
};

const isClosedQueueInstance = (instanceId: string, now: Instant): boolean => {
  const pruneAfter = closedQueueInstances.get(instanceId);
  if (pruneAfter === undefined) {
    return false;
  }
  if (pruneAfter <= now) {
    closedQueueInstances.delete(instanceId);
    return false;
  }
  return true;
};

export const markQueueInstanceOpen = (instanceId: string): void => {
  closedQueueInstances.delete(instanceId);
};

export const markQueueInstanceClosed = (
  instanceId: string,
  pruneAfter: Instant,
  now: Instant
): void => {
  pruneClosedQueueInstances(now);
  closedQueueInstances.set(instanceId, pruneAfter);
  if (pruneAfter < soonestPruneAfter) {
    soonestPruneAfter = pruneAfter;
  }
};

const unowned = (run: Run): Run => {
  if (run.state.kind !== "queued") {
    return run;
  }
  const { owner: _owner, ...state } = run.state;
  return bump(run, state);
};

export const makeRecovery = (
  ledger: Ledger,
  settlement: Settlement,
  capacity: Capacity,
  self: QueueOwner,
  handlers: ReadonlyMap<string, RunHandler>,
  defaultIsOwnerGone: (owner: ProcessIdentity) => boolean = neverGone
) => {
  const { commit, requireJob, store } = ledger;

  const abandonmentReason = (
    run: Run & { readonly state: { readonly kind: "running" } },
    now: Instant,
    gone: Gone
  ) =>
    Effect.gen(function* () {
      const { expiresAt, owner } = run.state.lease;
      if (expiresAt !== undefined && expiresAt <= now) {
        return "lease expired";
      }
      if (owner.instanceId === self.instanceId && sameProcess(owner, self)) {
        return capacity.slotForLease(run.id, run.state.lease) === undefined
          ? "owner gone"
          : undefined;
      }
      if (
        expiresAt !== undefined &&
        expiresAt > now &&
        sameProcess(owner, self) &&
        (owner.instanceId === undefined ||
          !isClosedQueueInstance(owner.instanceId, now))
      ) {
        return;
      }
      const lost = yield* Effect.sync(() => gone(owner));
      return lost ? "owner gone" : undefined;
    });

  const interruptRun = (initial: Run, now: Instant, gone: Gone) => {
    let candidate: Run | undefined = initial;
    return retryOnConflict(
      Effect.gen(function* () {
        const run = candidate ?? (yield* store.getRun(initial.id));
        candidate = undefined;
        if (run?.state.kind !== "running") {
          return false;
        }
        const reason = yield* abandonmentReason(
          { ...run, state: run.state },
          now,
          gone
        );
        if (reason === undefined) {
          return false;
        }
        return yield* settlement.interrupt(
          yield* requireJob(run.jobId),
          run,
          reason,
          now
        );
      })
    ).pipe(
      Effect.catchIf(
        (error) => error instanceof WriteConflictError,
        () => Effect.succeed(false)
      )
    );
  };

  const interruptAbandoned = (gone: Gone) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      pruneClosedQueueInstances(now);
      const interrupted: RunId[] = [];
      for (const run of yield* store.listRuns({ state: "running" })) {
        if (
          run.state.kind === "running" &&
          (yield* interruptRun(run, now, gone))
        ) {
          interrupted.push(run.id);
        }
      }
      return interrupted;
    });

  const takeQueuedRun = (initial: Run, gone: Gone) => {
    let candidate: Run | undefined = initial;
    return retryOnConflict(
      Effect.gen(function* () {
        const run = candidate ?? (yield* store.getRun(initial.id));
        candidate = undefined;
        if (run?.state.kind !== "queued") {
          return;
        }
        const claim = yield* Effect.sync(() => claimOf(run, self, gone));
        if (claim !== "adopt") {
          return;
        }
        const job = yield* store.getJob(run.jobId);
        const runnable = job !== undefined && handlers.has(job.handler.name);
        const now = yield* Clock.currentTimeMillis;
        yield* commit(now, {
          facts: [],
          write: {
            runs: [
              runnable
                ? bump(run, { ...run.state, owner: self })
                : unowned(run),
            ],
          },
        });
        return runnable ? ("adopted" as const) : ("released" as const);
      })
    ).pipe(
      Effect.catchIf(
        (error) => error instanceof WriteConflictError,
        () => Effect.void
      )
    );
  };

  const takeQueued = (gone: Gone) =>
    Effect.gen(function* () {
      const adopted: RunId[] = [];
      const released: RunId[] = [];
      for (const run of yield* store.listRuns({ state: "queued" })) {
        const taken = yield* takeQueuedRun(run, gone);
        if (taken === "adopted") {
          adopted.push(run.id);
        } else if (taken === "released") {
          released.push(run.id);
        }
      }
      return released.length === 0 ? { adopted } : { adopted, released };
    });

  const recover = (options: RecoverOptions = {}) =>
    Effect.gen(function* () {
      const processGone = options.isOwnerGone ?? defaultIsOwnerGone;
      const gone: Gone = (owner) => instanceGone(owner, self, processGone);
      const interrupted = yield* interruptAbandoned(gone);
      const taken = yield* takeQueued(gone);
      return { ...taken, interrupted } satisfies RecoverySummary;
    });

  const runsBesideRunningParent = (run: Run) =>
    Effect.map(store.getJob(run.jobId), (job) => {
      const parent = job?.links.parentRunId;
      return parent !== undefined && capacity.slotsOf(parent).length > 0;
    });

  const retire = (successor?: QueueOwner) =>
    Effect.gen(function* () {
      capacity.admission.retiring = true;
      const owned = (yield* store.listRuns({ state: "queued" })).filter((run) =>
        capacity.ownedBySelf(run)
      );
      const handed: Run[] = [];
      for (const run of owned) {
        if (
          run.state.kind !== "queued" ||
          (yield* runsBesideRunningParent(run))
        ) {
          continue;
        }
        handed.push(
          successor === undefined
            ? unowned(run)
            : bump(run, { ...run.state, owner: successor })
        );
      }
      const now = yield* Clock.currentTimeMillis;
      yield* commit(now, {
        facts:
          successor === undefined
            ? []
            : handed.map((run) => ({
                run,
                successor,
                type: "run.handed_over" as const,
              })),
        write: { runs: handed },
      });
      return handed.map((run) => run.id);
    });

  return { recover, retire };
};
