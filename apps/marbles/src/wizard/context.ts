import type { RunSnapshot, StepSnapshot } from "~/model/dashboard";
import type { LogEntry } from "~/model/log";
import type { InputAttention, RunStatus } from "~/model/run-status";
import type { SetupSnapshot } from "~/setup/types";

export interface WizardRun {
  readonly attention?: InputAttention;
  readonly error?: string;
  readonly failedStep?: {
    readonly error?: string;
    readonly name: string;
  };
  readonly id: string;
  readonly logs: readonly LogEntry[];
  readonly name: string;
  readonly status: RunStatus;
}

export type WizardContext =
  | { readonly kind: "onboarding"; readonly setup: SetupSnapshot }
  | {
      readonly kind: "config-error";
      readonly message: string;
      readonly setup?: SetupSnapshot;
      readonly workspace?: string;
    }
  | {
      readonly kind: "provider-unavailable";
      readonly provider?: string;
      readonly reason?: string;
      readonly setup: SetupSnapshot;
    }
  | {
      readonly kind: "run-failure" | "run-blocked";
      readonly run: WizardRun;
      readonly setup?: SetupSnapshot;
    }
  | { readonly kind: "help"; readonly topic?: string }
  | { readonly kind: "compose"; readonly goal: string };

export type WizardContextKind = WizardContext["kind"];

const RECENT_LOGS = 20;
const FAILED: ReadonlySet<RunStatus> = new Set(["failed", "cancelled"]);

function failedStepOf(
  steps: readonly StepSnapshot[]
): StepSnapshot | undefined {
  for (const step of steps) {
    const deeper = failedStepOf(step.children);
    if (deeper !== undefined) {
      return deeper;
    }
    if (step.status === "failed") {
      return step;
    }
  }
  return undefined;
}

function stepById(
  steps: readonly StepSnapshot[],
  id: string
): StepSnapshot | undefined {
  for (const step of steps) {
    const found = step.id === id ? step : stepById(step.children, id);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

export function runContext(
  run: RunSnapshot,
  setup?: SetupSnapshot,
  focus: { readonly stepId?: string } = {}
): WizardContext {
  const focused =
    focus.stepId === undefined ? undefined : stepById(run.steps, focus.stepId);
  const failed =
    focused?.status === "failed" ? focused : failedStepOf(run.steps);
  const scoped: WizardRun = {
    ...(run.attention === undefined ? {} : { attention: run.attention }),
    ...(run.error === undefined ? {} : { error: run.error }),
    ...(failed === undefined
      ? {}
      : {
          failedStep: {
            name: failed.name,
            ...(failed.error === undefined ? {} : { error: failed.error }),
          },
        }),
    id: run.id,
    logs: (run.logs ?? []).slice(-RECENT_LOGS),
    name: run.name,
    status: run.status,
  };
  return {
    kind: FAILED.has(run.status) ? "run-failure" : "run-blocked",
    run: scoped,
    ...(setup === undefined ? {} : { setup }),
  };
}

export function contextKey(context: WizardContext): string {
  switch (context.kind) {
    case "onboarding":
      return context.kind;
    case "config-error":
      return `${context.kind}:${context.workspace ?? ""}:${context.message}`;
    case "provider-unavailable":
      return `${context.kind}:${context.provider ?? ""}`;
    case "run-failure":
    case "run-blocked":
      return `${context.kind}:${context.run.id}`;
    case "help":
      return `${context.kind}:${context.topic ?? ""}`;
    default:
      return `${context.kind}:${context.goal}`;
  }
}
