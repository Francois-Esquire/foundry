import type { JsonValue } from "@foundry/lib/json";
import type {
  ErrorShape,
  Job,
  Run,
  RunContext,
  RunHandler,
  RunId,
  RunOutcome,
} from "@foundry/queue";
import { Deferred, Effect, Either } from "effect";
import {
  asJson,
  DEFAULT_MAX_CHECKPOINT_BYTES,
  makeCheckpointCoordinator,
  NotJsonError,
  notJson,
  type SaveFailure,
  SETTLED_STEP_STATUSES,
  settleSaveFailure,
  turnDeadlineOf,
  type WorkflowCheckpoint,
  type WorkflowCheckpointMode,
  WorkflowCheckpointSchema,
} from "./checkpoint-coordinator";
import type { ClockNow } from "./clock";
import {
  CheckpointFailure,
  isCheckpointFailure,
  isSuspendSignal,
  isTurnYieldSignal,
  type SuspendSignal,
} from "./control-signals";
import type { Runnable } from "./definitions";
import { errorToShape } from "./effect-interop";
import { type BaseContext, suspensionOccurrenceKey } from "./slices/executable";
import type { StepSnapshot } from "./slices/snapshot";
import { type Bail, isBail, isNonSerializableValueError } from "./types";
import { Workflow, type WorkflowResult } from "./workflow";
import { workflowEffectAccessKey } from "./workflow-effect-access";

export type {
  WorkflowCheckpoint,
  WorkflowCheckpointMode,
} from "./checkpoint-coordinator";
// biome-ignore lint/performance/noBarrelFile: Preserve the declared @foundry/workflows/queue-handler public API.
export {
  DEFAULT_MAX_CHECKPOINT_BYTES,
  WorkflowCheckpointSchema,
} from "./checkpoint-coordinator";

export interface WorkflowExecution {
  readonly job: Job;
  readonly run: Run;
}

export type WorkflowRunFactory<
  I = unknown,
  O = unknown,
  X extends BaseContext = BaseContext,
> = (
  input: JsonValue,
  execution: WorkflowExecution
) => Runnable<I, O, X> | Promise<Runnable<I, O, X>>;

export interface WorkflowHandlerOptions<
  I = unknown,
  O = unknown,
  X extends BaseContext = BaseContext,
> {
  readonly channelHistoryCapacity?: number;
  readonly checkpointMode?: WorkflowCheckpointMode;
  readonly maxCheckpointBytes?: number;
  readonly now?: ClockNow;
  readonly onFinish?: (runId: RunId, workflow: Workflow<I, O, X>) => void;
  readonly onStart?: (runId: RunId, workflow: Workflow<I, O, X>) => void;
  readonly turnBudgetMs?: number;
}

const settledSteps = (
  checkpoint: WorkflowCheckpoint | undefined
): Record<string, StepSnapshot> =>
  Object.fromEntries(
    Object.entries(checkpoint?.steps ?? {}).filter(([, step]) =>
      SETTLED_STEP_STATUSES.has(step.status)
    )
  );

const suspendedOn = ({ originPath, suspension }: SuspendSignal) =>
  Effect.map(
    asJson(suspension.request ?? null, "suspension request"),
    (request): RunOutcome => ({
      kind: "suspended",
      suspension: {
        key: suspensionOccurrenceKey(
          originPath,
          suspension.name,
          suspension.occurrence ?? 0,
          suspension.correlationId
        ),
        kind: suspension.kind ?? "external",
        reason: suspension.reason,
        request,
      },
    })
  );

const bailedWith = ({ error }: Bail<unknown>): RunOutcome => ({
  error: {
    message:
      typeof error === "string" ? error : (JSON.stringify(error) ?? "bailed"),
    name: "bailed",
  },
  kind: "bailed",
});

const abortErrorShape = (reason: unknown): ErrorShape => {
  if (reason instanceof Error) {
    return errorToShape(reason);
  }
  if (typeof reason === "string" && reason.length > 0) {
    return { message: reason, name: "AbortError" };
  }
  return { message: "Workflow run aborted", name: "AbortError" };
};

const materialize = <I, O, X extends BaseContext>(
  factory: WorkflowRunFactory<I, O, X>,
  { job, run }: RunContext,
  options: WorkflowHandlerOptions<I, O, X>
) =>
  Effect.tryPromise({
    catch: errorToShape,
    try: async () => {
      const made = await factory(job.input, { job, run });
      const channelHistoryCapacity = options.channelHistoryCapacity ?? 0;
      if (made.kind === "step") {
        return Workflow.attach(made, made.input, {
          channelHistoryCapacity,
          ...(options.now === undefined ? {} : { now: options.now }),
        });
      }
      if (options.now !== undefined) {
        made[workflowEffectAccessKey]().setDefaultClock(options.now);
      }
      made.root.channels.setHistoryCapacity(channelHistoryCapacity);
      return made;
    },
  });

const hydrate = <I, O, X extends BaseContext>(
  workflow: Workflow<I, O, X>,
  context: Pick<RunContext, "checkpoint" | "resolutions">
) =>
  Effect.gen(function* () {
    const root = yield* Effect.try({
      catch: errorToShape,
      try: () => workflow.root,
    });
    const parsed = WorkflowCheckpointSchema.safeParse(context.checkpoint);
    const checkpoint = parsed.success ? parsed.data : undefined;
    yield* root.snapshot.seed(settledSteps(checkpoint), {
      memoize: workflow.persistence.results !== "transient",
    });
    if (checkpoint?.telemetry !== undefined) {
      yield* workflow[workflowEffectAccessKey]().restoreTelemetry(
        checkpoint.telemetry
      );
    }
    yield* Effect.forEach(
      context.resolutions,
      ([key, value]) => root.executable.resolve(key, value),
      { discard: true }
    );
  });

const bindAbortSignal = <I, O, X extends BaseContext>(
  workflow: Workflow<I, O, X>,
  signal: AbortSignal
) => {
  const abortFromSignal = (): void => {
    workflow.abort(signal.reason ?? "cancelled");
  };
  return Effect.acquireRelease(
    Effect.sync(() => {
      if (signal.aborted) {
        abortFromSignal();
        return false;
      }
      signal.addEventListener("abort", abortFromSignal, { once: true });
      return true;
    }),
    (listening) =>
      Effect.sync(() => {
        if (listening) {
          signal.removeEventListener("abort", abortFromSignal);
        }
      })
  );
};

const resolveRunOutcome = <O>(
  result: Either.Either<O | Bail<unknown>, Error>,
  signal: AbortSignal,
  transient: boolean
): Effect.Effect<RunOutcome, ErrorShape | NotJsonError> => {
  if (Either.isLeft(result)) {
    if (isTurnYieldSignal(result.left)) {
      return Effect.succeed({ kind: "yield" } satisfies RunOutcome);
    }
    if (isSuspendSignal(result.left)) {
      return suspendedOn(result.left);
    }
    if (isNonSerializableValueError(result.left)) {
      return Effect.succeed({
        error: { message: result.left.message, name: "not-json" },
        kind: "bailed",
      } satisfies RunOutcome);
    }
    return Effect.fail(errorToShape(result.left));
  }
  if (signal.aborted) {
    return Effect.fail(abortErrorShape(signal.reason));
  }
  if (isBail(result.right)) {
    return Effect.succeed(bailedWith(result.right));
  }
  if (transient) {
    return Effect.succeed({
      kind: "complete",
      output: null,
    } satisfies RunOutcome);
  }
  return Effect.map(
    asJson(result.right ?? null, "workflow output"),
    (output): RunOutcome => ({ kind: "complete", output })
  );
};

const drive = <I, O, X extends BaseContext>(
  workflow: Workflow<I, O, X>,
  context: RunContext,
  options: WorkflowHandlerOptions<I, O, X>
): Effect.Effect<RunOutcome, ErrorShape> =>
  Effect.scoped(
    Effect.gen(function* () {
      const access = workflow[workflowEffectAccessKey]();
      const transient = workflow.persistence.results === "transient";
      const clockNow = options.now ?? Date.now;
      const checkpointMode = options.checkpointMode ?? "sync";
      const turnDeadline = turnDeadlineOf(clockNow, options.turnBudgetMs);

      if (transient && turnDeadline !== undefined) {
        return {
          error: {
            message:
              "turnBudgetMs cannot be used with transient result persistence because completed steps are not memoized across cooperative yields",
            name: "invalid-config",
          },
          kind: "bailed",
        } satisfies RunOutcome;
      }

      yield* bindAbortSignal(workflow, context.signal);
      if (context.signal.aborted) {
        return yield* Effect.fail(abortErrorShape(context.signal.reason));
      }

      const checkpoints = yield* makeCheckpointCoordinator(workflow, context, {
        checkpointMode,
        clockNow,
        maxCheckpointBytes:
          options.maxCheckpointBytes ?? DEFAULT_MAX_CHECKPOINT_BYTES,
        transient,
        turnDeadline,
      });

      const runWorkflow = access.run().pipe(
        Effect.either,
        Effect.onInterrupt(() =>
          checkpoints.hasFailure() ? Effect.void : access.cancel("cancelled")
        )
      );

      const result = yield* checkpointMode === "streaming"
        ? Effect.raceFirst(
            runWorkflow,
            Deferred.await(checkpoints.fatal).pipe(
              Effect.map(
                (failure): Either.Either<O | Bail<unknown>, Error> =>
                  Either.left(
                    new CheckpointFailure(failure, "checkpoint save failed")
                  )
              )
            )
          )
        : runWorkflow;

      const finalSave = yield* checkpoints.finish();
      if (Either.isLeft(finalSave)) {
        return yield* settleSaveFailure(finalSave.left);
      }

      if (Either.isLeft(result) && isCheckpointFailure(result.left)) {
        return yield* settleSaveFailure(result.left.failure as SaveFailure);
      }

      return yield* resolveRunOutcome(result, context.signal, transient);
    }).pipe(
      Effect.catchIf(
        (error): error is NotJsonError => error instanceof NotJsonError,
        (error) => Effect.succeed(notJson(error))
      )
    )
  );

export const runResultOf = ({ state }: Run): WorkflowResult<unknown> => {
  switch (state.kind) {
    case "complete":
      return { status: "complete", value: state.output };
    case "failed":
      return { error: new Error(state.error.message), status: "failed" };
    case "interrupted":
      return { error: new Error(state.reason), status: "failed" };
    case "cancelled":
      return state.reason === undefined
        ? { status: "cancelled" }
        : { reason: state.reason, status: "cancelled" };
    default:
      return { status: "cancelled" };
  }
};

export const restoreWorkflow = <I, O, X extends BaseContext>(
  workflow: Workflow<I, O, X>,
  checkpoint: JsonValue | undefined
): Promise<void> =>
  Effect.runPromise(
    hydrate(workflow, { checkpoint, resolutions: new Map() }).pipe(
      Effect.mapError((failure) => new Error(failure.message))
    )
  );

export const workflowHandler =
  <I, O, X extends BaseContext = BaseContext>(
    factory: WorkflowRunFactory<I, O, X>,
    options: WorkflowHandlerOptions<I, O, X> = {}
  ): RunHandler =>
  (context) =>
    Effect.gen(function* () {
      const workflow = yield* materialize(factory, context, options);
      return yield* Effect.gen(function* () {
        yield* hydrate(workflow, context);
        yield* Effect.sync(() => options.onStart?.(context.run.id, workflow));
        return yield* drive(workflow, context, options).pipe(
          Effect.ensuring(
            Effect.sync(() => options.onFinish?.(context.run.id, workflow))
          )
        );
      }).pipe(
        Effect.ensuring(
          Effect.promise(() => workflow.dispose({ abort: false }))
        )
      );
    });
