import type { StepSnapshot } from "~/model/dashboard";
import type { SetupSnapshot } from "~/setup/types";
import { runContext, type WizardContext } from "~/wizard/context";
import { hasFailed, isBlocked } from "./control-room/workflow";
import {
  type DashboardSnapshot,
  flattenSteps,
  type ResolvedSelection,
} from "./dashboard-model";
import type { HostedWorkspace } from "./use-dashboard";

interface WizardRun {
  readonly runId: string;
  readonly stepId?: string;
  readonly workspaceId?: string;
}

export type WizardRunContext =
  | (WizardRun & { readonly error?: string; readonly trigger: "run-failure" })
  | (WizardRun & { readonly trigger: "run-blocked" });

export type WizardRequest =
  | { readonly trigger: "command-k" }
  | { readonly run?: WizardRunContext; readonly trigger: "help" }
  | WizardRunContext;

export type WizardOpener = (request: WizardRequest) => void;

export interface WizardScene {
  readonly hosted?: HostedWorkspace;
  readonly setup?: SetupSnapshot;
  readonly snapshot: DashboardSnapshot;
}

export interface WizardOpening {
  readonly context: WizardContext;
  readonly controlled: boolean;
}

const FAILED_LOAD = "The workspace failed to load.";

function stepWhere(
  resolved: Extract<ResolvedSelection, { kind: "run" }>,
  test: (step: StepSnapshot) => boolean,
  pick: "first" | "last"
): StepSnapshot | undefined {
  const focused = resolved.path.at(-1);
  if (focused && test(focused)) {
    return focused;
  }
  const steps = flattenSteps(resolved.run.steps).map(({ step }) => step);
  return pick === "first" ? steps.find(test) : steps.findLast(test);
}

export function runWizardContext(
  resolved: ResolvedSelection,
  fallbackWorkspaceId?: string
): WizardRunContext | undefined {
  if (resolved.kind !== "run") {
    return;
  }
  const { run } = resolved;
  const workspaceId = run.workspace?.id ?? fallbackWorkspaceId;
  const identity = { runId: run.id, ...(workspaceId ? { workspaceId } : {}) };
  if (run.status === "failed") {
    const step = stepWhere(resolved, hasFailed, "first");
    const error = step?.error ?? run.error;
    return {
      ...identity,
      ...(error ? { error } : {}),
      ...(step ? { stepId: step.id } : {}),
      trigger: "run-failure",
    };
  }
  if (isBlocked(run)) {
    const step = stepWhere(resolved, isBlocked, "last");
    return {
      ...identity,
      ...(step ? { stepId: step.id } : {}),
      trigger: "run-blocked",
    };
  }
}

function workspaceContext({
  hosted,
  setup,
  snapshot,
}: WizardScene): WizardContext {
  if (hosted?.state !== "failed") {
    return { kind: "help" };
  }
  const summary = hosted.workspaces?.find(
    (item) => item.id === snapshot.workspaceId
  );
  return {
    kind: "config-error",
    message: hosted.error ?? FAILED_LOAD,
    ...(setup === undefined ? {} : { setup }),
    workspace: summary?.root ?? snapshot.workspace,
  };
}

function runFor(
  { runId, workspaceId }: WizardRunContext,
  snapshot: DashboardSnapshot
) {
  return snapshot.runs.find(
    (run) =>
      run.id === runId &&
      (workspaceId === undefined ||
        (run.workspace?.id ?? snapshot.workspaceId) === workspaceId)
  );
}

export function wizardOpening(
  request: WizardRequest,
  scene: WizardScene
): WizardOpening {
  const { snapshot } = scene;
  const target = request.trigger === "command-k" ? undefined : request;
  const run =
    target?.trigger === "help"
      ? target.run && runFor(target.run, snapshot)
      : target && runFor(target, snapshot);
  if (run === undefined) {
    return { context: workspaceContext(scene), controlled: true };
  }
  return {
    context: runContext(run, scene.setup),
    controlled:
      (run.workspace?.id ?? snapshot.workspaceId) === snapshot.workspaceId,
  };
}
