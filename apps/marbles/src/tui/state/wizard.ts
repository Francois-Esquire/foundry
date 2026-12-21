import type { StepSnapshot } from "~/model/dashboard";
import { isPaused } from "~/model/run-status";
import { flattenSteps, type ResolvedSelection } from "./dashboard-model";

export interface WizardContext {
  readonly error?: string;
  readonly runId?: string;
  readonly stepId?: string;
  readonly trigger: "command-k" | "help" | "run-failure" | "run-blocked";
}

export type WizardOpener = (context: WizardContext) => void;

function stepWhere(
  resolved: Extract<ResolvedSelection, { kind: "run" }>,
  test: (step: StepSnapshot) => boolean
): StepSnapshot | undefined {
  return (
    resolved.path.at(-1) ??
    flattenSteps(resolved.run.steps).findLast(({ step }) => test(step))?.step
  );
}

export function runWizardContext(
  resolved: ResolvedSelection
): WizardContext | undefined {
  if (resolved.kind !== "run") {
    return;
  }
  const { run } = resolved;
  if (run.status === "failed") {
    const step = stepWhere(resolved, (item) => Boolean(item.error));
    const error = step?.error ?? run.error;
    return {
      ...(error ? { error } : {}),
      runId: run.id,
      ...(step ? { stepId: step.id } : {}),
      trigger: "run-failure",
    };
  }
  if (run.attention || isPaused(run.status)) {
    const step = stepWhere(
      resolved,
      (item) => Boolean(item.attention) || isPaused(item.status)
    );
    return {
      runId: run.id,
      ...(step ? { stepId: step.id } : {}),
      trigger: "run-blocked",
    };
  }
}
