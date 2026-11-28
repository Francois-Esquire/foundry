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
import { Data, Effect, Either, Fiber, Stream } from "effect";
import { z } from "zod";
import type { ClockNow } from "./clock";
import type { Runnable } from "./definitions";
import { errorToShape } from "./effect-interop";
import { isJsonValue, isPlainRecord } from "./json-value";
import {
  SnapshotStateSchema,
  WorkflowSnapshotSchema,
  WorkflowTelemetrySchema,
} from "./schema";
import {
  type BaseContext,
  isSuspendSignal,
  isTurnYieldSignal,
  type SuspendSignal,
  suspensionOccurrenceKey,
  TurnYieldSignal,
} from "./slices/executable";
import type { SnapshotState, StepSnapshot } from "./slices/snapshot";
import { type Bail, isBail, isNonSerializableValueError } from "./types";
import { Workflow, type WorkflowResult, type WorkflowState } from "./workflow";
import { workflowEffectAccessKey } from "./workflow-effect-access";

export const DEFAULT_MAX_CHECKPOINT_BYTES = 1_048_576;

export type WorkflowCheckpointMode = "sync" | "streaming";

export const WorkflowCheckpointSchema = z.object({
  steps: SnapshotStateSchema.shape.steps,
  telemetry: WorkflowTelemetrySchema.optional(),
  tree: WorkflowSnapshotSchema.nullable(),
});

export type WorkflowCheckpoint = z.infer<typeof WorkflowCheckpointSchema>;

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

const SETTLED: ReadonlySet<StepSnapshot["status"]> = new Set([
  "complete",
  "skipped",
]);

const utf8Encoder = new TextEncoder();

const pruned = (value: unknown, seen = new Set<object>()): unknown => {
  if (typeof value !== "object" || value === null || seen.has(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    seen.add(value);
    const result = value.map((item) => pruned(item, seen));
    seen.delete(value);
    return result;
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  seen.add(value);
  const result = Object.fromEntries(
    Object.entries(value).flatMap(([key, field]) =>
      field === undefined ? [] : [[key, pruned(field, seen)]]
    )
  );
  seen.delete(value);
  return result;
};

class NotJsonError extends Data.TaggedError("NotJsonError")<{
  readonly what: string;
}> {}

class CheckpointTooLargeError extends Data.TaggedError(
  "CheckpointTooLargeError"
)<{
  readonly actualBytes: number;
  readonly maxBytes: number;
}> {}

type SaveFailure = NotJsonError | CheckpointTooLargeError | ErrorShape;

const describeSaveFailure = (failure: SaveFailure): string => {
  if (failure instanceof NotJsonError) {
    return `${failure.what} is not a JSON value`;
  }
  if (failure instanceof CheckpointTooLargeError) {
    return checkpointTooLargeMessage(failure);
  }
  return failure.message;
};

class CheckpointFailure extends Error {
  readonly failure: SaveFailure;
  constructor(failure: SaveFailure) {
    super(describeSaveFailure(failure));
    this.name = "CheckpointFailure";
    this.failure = failure;
  }
}

const isCheckpointFailure = (e: unknown): e is CheckpointFailure =>
  e instanceof CheckpointFailure;

const checkpointTooLargeMessage = ({
  actualBytes,
  maxBytes,
}: CheckpointTooLargeError): string =>
  `workflow checkpoint (${actualBytes} bytes) exceeds maxCheckpointBytes (${maxBytes} bytes); store large payloads out-of-band or use transient result persistence`;

const asJson = (
  value: unknown,
  what: string
): Effect.Effect<JsonValue, NotJsonError> => {
  const json = pruned(value);
  return isJsonValue(json)
    ? Effect.succeed(json)
    : Effect.fail(new NotJsonError({ what }));
};

const checkpointTree = (
  workflow: SnapshotState["workflow"],
  transient: boolean
) => {
  if (workflow === null || !transient) {
    return workflow;
  }
  const { input: _omit, ...rest } = workflow;
  return rest;
};

const checkpointOf = (
  state: SnapshotState,
  telemetry: WorkflowState["telemetry"],
  transient: boolean,
  maxCheckpointBytes: number
): Effect.Effect<JsonValue, NotJsonError | CheckpointTooLargeError> =>
  Effect.flatMap(
    asJson(
      {
        steps: Object.fromEntries(
          Object.entries(state.steps).map(([key, { output, ...step }]) => [
            key,
            transient ? step : { ...step, output },
          ])
        ),
        telemetry,
        tree: checkpointTree(state.workflow, transient),
      },
      "workflow checkpoint"
    ),
    (checkpoint) => {
      if (Number.isNaN(maxCheckpointBytes) || maxCheckpointBytes <= 0) {
        const actualBytes = utf8Encoder.encode(
          JSON.stringify(checkpoint)
        ).byteLength;
        return Effect.fail(
          new CheckpointTooLargeError({
            actualBytes,
            maxBytes: Number.isNaN(maxCheckpointBytes)
              ? 0
              : Math.max(0, maxCheckpointBytes),
          })
        );
      }
      if (Number.isFinite(maxCheckpointBytes)) {
        const actualBytes = utf8Encoder.encode(
          JSON.stringify(checkpoint)
        ).byteLength;
        if (actualBytes > maxCheckpointBytes) {
          return Effect.fail(
            new CheckpointTooLargeError({
              actualBytes,
              maxBytes: maxCheckpointBytes,
            })
          );
        }
      }
      return Effect.succeed(checkpoint);
    }
  );

const settledSteps = (
  checkpoint: WorkflowCheckpoint | undefined
): Record<string, StepSnapshot> =>
  Object.fromEntries(
    Object.entries(checkpoint?.steps ?? {}).filter(([, step]) =>
      SETTLED.has(step.status)
    )
  );

const progressOf = (state: SnapshotState) =>
  Object.entries(state.steps)
    .filter(([, step]) => SETTLED.has(step.status))
    .map(([key]) => key)
    .join("\n");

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

const notJson = ({ what }: NotJsonError): RunOutcome => ({
  error: { message: `${what} is not a JSON value`, name: "not-json" },
  kind: "bailed",
});

const checkpointTooLarge = (error: CheckpointTooLargeError): RunOutcome => ({
  error: {
    message: checkpointTooLargeMessage(error),
    name: "checkpoint-too-large",
  },
  kind: "bailed",
});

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

const settleSaveFailure = (
  failure: SaveFailure
): Effect.Effect<RunOutcome, ErrorShape> => {
  if (failure instanceof NotJsonError) {
    return Effect.succeed(notJson(failure));
  }
  if (failure instanceof CheckpointTooLargeError) {
    return Effect.succeed(checkpointTooLarge(failure));
  }
  return Effect.fail(failure);
};

const materialize = <I, O, X extends BaseContext>(
  factory: WorkflowRunFactory<I, O, X>,
  { job, run }: RunContext
) =>
  Effect.tryPromise({
    catch: errorToShape,
    try: async () => {
      const made = await factory(job.input, { job, run });
      return made.kind === "step" ? Workflow.attach(made, made.input) : made;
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

const turnDeadlineOf = (
  clockNow: ClockNow,
  turnBudgetMs: number | undefined
): number | undefined =>
  turnBudgetMs !== undefined &&
  Number.isFinite(turnBudgetMs) &&
  turnBudgetMs >= 0
    ? clockNow() + turnBudgetMs
    : undefined;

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

const makeCheckpointCoordinator = <I, O, X extends BaseContext>(
  workflow: Workflow<I, O, X>,
  context: RunContext,
  options: {
    readonly checkpointMode: WorkflowCheckpointMode;
    readonly clockNow: ClockNow;
    readonly maxCheckpointBytes: number;
    readonly transient: boolean;
    readonly turnDeadline: number | undefined;
  }
) =>
  Effect.gen(function* () {
    const access = workflow[workflowEffectAccessKey]();
    const saveLock = yield* Effect.makeSemaphore(1);
    const save = (state: SnapshotState): Effect.Effect<void, SaveFailure> =>
      saveLock.withPermits(1)(
        Effect.uninterruptible(
          Effect.flatMap(access.state, ({ telemetry }) =>
            Effect.flatMap(
              checkpointOf(
                state,
                telemetry,
                options.transient,
                options.maxCheckpointBytes
              ),
              (checkpoint) =>
                Effect.mapError(
                  context.saveCheckpoint(checkpoint),
                  errorToShape
                )
            )
          )
        )
      );

    let lastSavedProgress = progressOf(yield* workflow.root.snapshot.current);
    let completedInTurn = 0;

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        workflow.root.executable.setTurnHooks({
          afterStep: (path) => {
            if (path.length <= 1) {
              return Effect.void;
            }
            completedInTurn += 1;
            if (options.checkpointMode !== "sync") {
              return Effect.void;
            }
            return Effect.gen(function* () {
              const state = yield* workflow.root.snapshot.current;
              const progress = progressOf(state);
              if (progress === lastSavedProgress) {
                return;
              }
              const saved = yield* Effect.either(save(state));
              if (Either.isLeft(saved)) {
                return yield* Effect.fail(new CheckpointFailure(saved.left));
              }
              lastSavedProgress = progress;
            });
          },
          beforeStep: (path) =>
            path.length > 1 &&
            completedInTurn > 0 &&
            options.turnDeadline !== undefined &&
            options.clockNow() >= options.turnDeadline
              ? Effect.fail(new TurnYieldSignal(path))
              : Effect.void,
        });
      }),
      () =>
        Effect.sync(() => {
          workflow.root.executable.setTurnHooks(undefined);
        })
    );

    let streamingFailure: SaveFailure | undefined;
    const streaming =
      options.checkpointMode === "streaming"
        ? yield* workflow.root.snapshot.changes.pipe(
            Stream.changesWith(
              (one, other) => progressOf(one) === progressOf(other)
            ),
            Stream.filter((state) => progressOf(state) !== lastSavedProgress),
            Stream.takeWhile(() => streamingFailure === undefined),
            Stream.runForEach((state) =>
              save(state).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    lastSavedProgress = progressOf(state);
                  })
                ),
                Effect.catchAll((failure) =>
                  Effect.sync(() => {
                    streamingFailure = failure;
                  })
                )
              )
            ),
            Effect.forkScoped
          )
        : undefined;

    return {
      finish: () =>
        Effect.gen(function* () {
          if (streaming !== undefined) {
            yield* Fiber.interrupt(streaming);
          }
          if (streamingFailure !== undefined) {
            return Either.left(streamingFailure);
          }
          return yield* Effect.either(
            Effect.flatMap(workflow.root.snapshot.current, save)
          );
        }),
    };
  });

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

      yield* bindAbortSignal(workflow, context.signal);
      if (context.signal.aborted) {
        return yield* Effect.fail(abortErrorShape(context.signal.reason));
      }

      const checkpoints = yield* makeCheckpointCoordinator(workflow, context, {
        checkpointMode: options.checkpointMode ?? "sync",
        clockNow,
        maxCheckpointBytes:
          options.maxCheckpointBytes ?? DEFAULT_MAX_CHECKPOINT_BYTES,
        transient,
        turnDeadline: turnDeadlineOf(clockNow, options.turnBudgetMs),
      });

      const result = yield* access.run().pipe(
        Effect.either,
        Effect.onInterrupt(() => access.cancel("cancelled"))
      );

      if (Either.isLeft(result) && isCheckpointFailure(result.left)) {
        return yield* settleSaveFailure(result.left.failure);
      }

      const finalSave = yield* checkpoints.finish();
      if (Either.isLeft(finalSave)) {
        return yield* settleSaveFailure(finalSave.left);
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
      const workflow = yield* materialize(factory, context);
      return yield* Effect.gen(function* () {
        if (options.now !== undefined) {
          workflow[workflowEffectAccessKey]().setDefaultClock(options.now);
        }
        workflow.root.channels.setHistoryCapacity(
          options.channelHistoryCapacity ?? 0
        );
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
