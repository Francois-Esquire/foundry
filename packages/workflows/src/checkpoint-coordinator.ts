import type { JsonValue } from "@foundry/lib/json";
import type { ErrorShape, RunContext, RunOutcome } from "@foundry/queue";
import { Data, Deferred, Effect, Either, Fiber, Stream } from "effect";
import { z } from "zod";
import type { ClockNow } from "./clock";
import { CheckpointFailure, TurnYieldSignal } from "./control-signals";
import { errorToShape } from "./effect-interop";
import { isJsonValue, isPlainRecord } from "./json-value";
import {
  SnapshotStateSchema,
  WorkflowSnapshotSchema,
  WorkflowTelemetrySchema,
} from "./schema";
import type { BaseContext } from "./slices/executable";
import type { SnapshotState, StepSnapshot } from "./slices/snapshot";
import type { Workflow, WorkflowState } from "./workflow";
import { workflowEffectAccessKey } from "./workflow-effect-access";

export const DEFAULT_MAX_CHECKPOINT_BYTES = 1_048_576;

export type WorkflowCheckpointMode = "sync" | "streaming";

export const WorkflowCheckpointSchema = z.object({
  steps: SnapshotStateSchema.shape.steps,
  telemetry: WorkflowTelemetrySchema.optional(),
  tree: WorkflowSnapshotSchema.nullable(),
});

export type WorkflowCheckpoint = z.infer<typeof WorkflowCheckpointSchema>;

export const SETTLED_STEP_STATUSES: ReadonlySet<StepSnapshot["status"]> =
  new Set(["complete", "skipped"]);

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

export class NotJsonError extends Data.TaggedError("NotJsonError")<{
  readonly what: string;
}> {}

export class CheckpointTooLargeError extends Data.TaggedError(
  "CheckpointTooLargeError"
)<{
  readonly actualBytes: number;
  readonly maxBytes: number;
}> {}

export type SaveFailure = NotJsonError | CheckpointTooLargeError | ErrorShape;

const checkpointTooLargeMessage = ({
  actualBytes,
  maxBytes,
}: CheckpointTooLargeError): string =>
  `workflow checkpoint (${actualBytes} bytes) exceeds maxCheckpointBytes (${maxBytes} bytes); store large payloads out-of-band or use transient result persistence`;

const describeSaveFailure = (failure: SaveFailure): string => {
  if (failure instanceof NotJsonError) {
    return `${failure.what} is not a JSON value`;
  }
  if (failure instanceof CheckpointTooLargeError) {
    return checkpointTooLargeMessage(failure);
  }
  return failure.message;
};

export const asJson = (
  value: unknown,
  what: string
): Effect.Effect<JsonValue, NotJsonError> => {
  const json = pruned(value);
  return isJsonValue(json)
    ? Effect.succeed(json)
    : Effect.fail(new NotJsonError({ what }));
};

export const notJson = ({ what }: NotJsonError): RunOutcome => ({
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

export const settleSaveFailure = (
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
      if (maxCheckpointBytes === Number.POSITIVE_INFINITY) {
        return Effect.succeed(checkpoint);
      }
      const actualBytes = utf8Encoder.encode(
        JSON.stringify(checkpoint)
      ).byteLength;
      if (!(actualBytes <= maxCheckpointBytes)) {
        return Effect.fail(
          new CheckpointTooLargeError({
            actualBytes,
            maxBytes:
              Number.isNaN(maxCheckpointBytes) || maxCheckpointBytes < 0
                ? 0
                : maxCheckpointBytes,
          })
        );
      }
      return Effect.succeed(checkpoint);
    }
  );

const progressOf = (state: SnapshotState) =>
  Object.entries(state.steps)
    .filter(([, step]) => SETTLED_STEP_STATUSES.has(step.status))
    .map(([key]) => key)
    .join("\n");

export const turnDeadlineOf = (
  clockNow: ClockNow,
  turnBudgetMs: number | undefined
): number | undefined =>
  turnBudgetMs !== undefined &&
  Number.isFinite(turnBudgetMs) &&
  turnBudgetMs >= 0
    ? clockNow() + turnBudgetMs
    : undefined;

export interface CheckpointCoordinatorOptions {
  readonly checkpointMode: WorkflowCheckpointMode;
  readonly clockNow: ClockNow;
  readonly maxCheckpointBytes: number;
  readonly transient: boolean;
  readonly turnDeadline: number | undefined;
}

export const makeCheckpointCoordinator = <I, O, X extends BaseContext>(
  workflow: Workflow<I, O, X>,
  context: RunContext,
  options: CheckpointCoordinatorOptions
) =>
  Effect.gen(function* () {
    const access = workflow[workflowEffectAccessKey]();
    const saveLock = yield* Effect.makeSemaphore(1);
    const fatalDeferred = yield* Deferred.make<SaveFailure>();

    let fatalFailure: SaveFailure | undefined;
    let lastSavedProgress = progressOf(yield* workflow.root.snapshot.current);
    let lastSaved:
      | {
          readonly state: SnapshotState;
          readonly telemetry: WorkflowState["telemetry"];
        }
      | undefined;
    let completedInTurn = 0;

    const failureSignal = (failure: SaveFailure) =>
      new CheckpointFailure(failure, describeSaveFailure(failure));

    const save = (state: SnapshotState): Effect.Effect<void, SaveFailure> =>
      saveLock.withPermits(1)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const { telemetry } = yield* access.state;
            const checkpoint = yield* checkpointOf(
              state,
              telemetry,
              options.transient,
              options.maxCheckpointBytes
            );
            yield* Effect.mapError(
              context.saveCheckpoint(checkpoint),
              errorToShape
            );
            lastSaved = { state, telemetry };
            lastSavedProgress = progressOf(state);
          })
        )
      );

    const recordFatalFailure = (failure: SaveFailure) =>
      Effect.gen(function* () {
        fatalFailure ??= failure;
        const active = fatalFailure;
        yield* Deferred.succeed(fatalDeferred, active);
        yield* Effect.sync(() => {
          workflow.abort(failureSignal(active));
        });
      });

    const shouldYield = (): boolean =>
      completedInTurn > 0 &&
      options.turnDeadline !== undefined &&
      options.clockNow() >= options.turnDeadline;

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        workflow.root.executable.setTurnHooks({
          afterStep: (path) => {
            if (fatalFailure !== undefined) {
              return Effect.fail(failureSignal(fatalFailure));
            }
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
                yield* recordFatalFailure(saved.left);
                return yield* Effect.fail(failureSignal(saved.left));
              }
            });
          },
          beforeStep: (path) => {
            if (fatalFailure !== undefined) {
              return Effect.fail(failureSignal(fatalFailure));
            }
            return path.length > 1 && shouldYield()
              ? Effect.fail(new TurnYieldSignal(path))
              : Effect.void;
          },
          shouldYield,
        });
      }),
      () =>
        Effect.sync(() => {
          workflow.root.executable.setTurnHooks(undefined);
        })
    );

    const streaming =
      options.checkpointMode === "streaming"
        ? yield* workflow.root.snapshot.changes.pipe(
            Stream.changesWith(
              (one, other) => progressOf(one) === progressOf(other)
            ),
            Stream.filter((state) => progressOf(state) !== lastSavedProgress),
            Stream.takeWhile(() => fatalFailure === undefined),
            Stream.runForEach((state) =>
              Effect.uninterruptible(
                save(state).pipe(Effect.catchAll(recordFatalFailure))
              )
            ),
            Effect.forkScoped
          )
        : undefined;

    return {
      fatal: fatalDeferred,
      finish: () =>
        Effect.gen(function* () {
          if (streaming !== undefined) {
            yield* Fiber.interrupt(streaming);
          }
          if (fatalFailure !== undefined) {
            return Either.left(fatalFailure);
          }
          const state = yield* workflow.root.snapshot.current;
          if (options.checkpointMode === "sync" && lastSaved !== undefined) {
            const { telemetry } = yield* access.state;
            if (
              lastSaved.state === state &&
              lastSaved.telemetry === telemetry
            ) {
              return Either.right(undefined);
            }
          }
          return yield* Effect.either(save(state));
        }),
      hasFailure: () => fatalFailure !== undefined,
    };
  });
