import type { SuspensionState } from "./schema";
import {
  isNonSerializableValueError,
  type NonSerializableValueError,
} from "./types";

export class WorkflowControlSignal extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkflowControlSignal";
  }
}

export class SuspendSignal extends WorkflowControlSignal {
  readonly suspension: SuspensionState;
  readonly originPath: readonly string[];

  constructor(suspension: SuspensionState, originPath: readonly string[]) {
    super(`Suspended: ${suspension.name}`);
    this.name = "SuspendSignal";
    this.suspension = suspension;
    this.originPath = originPath;
  }
}

export const isSuspendSignal = (e: unknown): e is SuspendSignal =>
  e instanceof SuspendSignal;

export class TurnYieldSignal extends WorkflowControlSignal {
  readonly path: readonly string[];

  constructor(path: readonly string[]) {
    super(`Turn budget exceeded before step "${path.join(".")}"`);
    this.name = "TurnYieldSignal";
    this.path = path;
  }
}

export const isTurnYieldSignal = (e: unknown): e is TurnYieldSignal =>
  e instanceof TurnYieldSignal;

export class CheckpointFailure<
  Failure = unknown,
> extends WorkflowControlSignal {
  readonly failure: Failure;

  constructor(failure: Failure, message: string) {
    super(message);
    this.name = "CheckpointFailure";
    this.failure = failure;
  }
}

export const isCheckpointFailure = (e: unknown): e is CheckpointFailure =>
  e instanceof CheckpointFailure;

export const isControlSignal = (
  e: unknown
): e is WorkflowControlSignal | NonSerializableValueError =>
  e instanceof WorkflowControlSignal || isNonSerializableValueError(e);
