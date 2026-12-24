import { isActivityActiveStatus } from "@foundry/core/agents";
import { canRunSchedule } from "~/model/dashboard";
import { isPaused, isTerminal } from "~/model/run-status";
import {
  actionTarget,
  canStopActivity,
  type DashboardSelection,
  type LiveWorkSnapshot,
  type ResolvedSelection,
  runSelection,
  triggerSelection,
  underSelection,
} from "../dashboard-model";
import type { CatalogSelection } from "../dashboard-tree";
import { inputVerb } from "../run-actions";
import { runWizardContext } from "../wizard";
import { ownedElsewhere } from "../workspace-scope";
import {
  type Command,
  type CommandContext,
  inDetails,
  inFacts,
  onDashboard,
  workspaceShortcut,
} from "./types";

function controlled(context: CommandContext) {
  const { actions, resolved } = context;
  if (
    !(onDashboard(context) && actions && resolved.kind === "run") ||
    ownedElsewhere(resolved.run)
  ) {
    return;
  }
  return { actions, run: resolved.run, ...actionTarget(resolved) };
}

function interactive(context: CommandContext): readonly LiveWorkSnapshot[] {
  const { resolved } = context;
  if (controlled(context)?.status !== "running" || resolved.kind !== "run") {
    return [];
  }
  return underSelection(resolved).flatMap((step) =>
    (step.work ?? []).filter((work) => work.input !== "none")
  );
}

function interactLabel(targets: readonly LiveWorkSnapshot[]): string {
  return targets.length > 1 ? "s interact" : `s ${inputVerb(targets[0])}`;
}

function awaited(context: CommandContext): readonly string[] {
  const { resolved } = context;
  if (!controlled(context) || resolved.kind !== "run") {
    return [];
  }
  return context.room.awaiting;
}

function managedTrigger(context: CommandContext) {
  const { actions, resolved } = context;
  if (!(onDashboard(context) && actions && resolved.kind === "trigger")) {
    return;
  }
  return resolved.trigger.managed && !ownedElsewhere(resolved.trigger)
    ? { actions, trigger: resolved.trigger }
    : undefined;
}

function catalogSelection(
  context: CommandContext
): CatalogSelection | undefined {
  const { resolved } = context;
  if (resolved.kind === "trigger") {
    return triggerSelection(resolved.trigger);
  }
  if (resolved.kind === "definition") {
    return { id: resolved.definition.id, kind: "definition" };
  }
  return undefined;
}

function enclosingRun(
  resolved: ResolvedSelection
): DashboardSelection | undefined {
  if (resolved.kind === "run") {
    return resolved.path.length > 0 ? runSelection(resolved.run) : undefined;
  }
  if (resolved.kind === "activity" || resolved.kind === "gone") {
    return resolved.run === undefined ? undefined : runSelection(resolved.run);
  }
  return undefined;
}

function suppressOnWorkflowOrFacts(
  context: CommandContext,
  label: string
): string | undefined {
  return context.room.workflow || inFacts(context) ? undefined : label;
}

export const RUN_COMMANDS: readonly Command[] = [
  {
    help: "Steer the agent or type into the command live in the step",
    key: "s",
    keys: ["s"],
    label: (context) =>
      inFacts(context) ? undefined : interactLabel(interactive(context)),
    priority: true,
    run: (dashboard) => {
      const target = controlled(dashboard);
      const targets = interactive(dashboard);
      if (target && targets.length > 0) {
        dashboard.send({
          prompt: {
            chosen: targets.length > 1 ? undefined : 0,
            kind: "send",
            runId: target.run.id,
            targets,
          },
          type: "prompt",
        });
      }
    },
    section: "Run controls",
    when: (context) => interactive(context).length > 0,
  },
  {
    help: "Open the Feed on the question or approval the step waits for",
    key: "i",
    keys: ["i"],
    label: (context) => (inFacts(context) ? undefined : "i answer"),
    priority: true,
    run: (dashboard) => {
      const [entry] = awaited(dashboard);
      if (entry) {
        dashboard.send({ type: "room-open-feed-origin" });
        dashboard.feed.open(entry);
      }
    },
    section: "Run controls",
    when: (context) => awaited(context).length > 0,
  },
  {
    help: "Pause the running step, or resume a paused one with an optional prompt",
    key: "p",
    keys: ["p"],
    label: (context) => (inFacts(context) ? undefined : "p pause"),
    priority: true,
    run: (dashboard) => {
      const target = controlled(dashboard);
      if (target) {
        dashboard.act(() => target.actions.pause(target.run.id, target.stepId));
      }
    },
    section: "Run controls",
    when: (context) => controlled(context)?.status === "running",
  },
  {
    key: "p",
    keys: ["p"],
    label: (context) => (inFacts(context) ? undefined : "p resume"),
    priority: true,
    run: (dashboard) => {
      const target = controlled(dashboard);
      if (target) {
        dashboard.send({
          prompt: {
            kind: "resume",
            runId: target.run.id,
            stepId: target.stepId,
          },
          type: "prompt",
        });
      }
    },
    section: "Run controls",
    when: (context) => {
      const target = controlled(context);
      return target !== undefined && isPaused(target.status);
    },
  },
  {
    help: "Cancel the run",
    key: "k",
    keys: ["k"],
    label: (context) => (inFacts(context) ? undefined : "k cancel"),
    priority: true,
    run: (dashboard) => {
      const target = controlled(dashboard);
      if (target) {
        dashboard.act(() => target.actions.cancel(target.run.id));
      }
    },
    section: "Run controls",
    when: (context) => {
      const target = controlled(context);
      return target !== undefined && !isTerminal(target.run.status);
    },
  },
  {
    help: "Stop the selected harness activity",
    key: "k on an activity",
    keys: ["k"],
    label: "k stop activity",
    priority: true,
    run: (dashboard) => {
      const { actions, resolved } = dashboard;
      const stop = actions?.stopActivity;
      if (
        stop &&
        resolved.kind === "activity" &&
        !ownedElsewhere(resolved.run)
      ) {
        const { activity } = resolved;
        dashboard.act(() => stop(activity.sessionId, activity.id));
      }
    },
    section: "Run controls",
    when: (context) =>
      onDashboard(context) &&
      context.actions?.stopActivity !== undefined &&
      context.resolved.kind === "activity" &&
      !ownedElsewhere(context.resolved.run) &&
      canStopActivity(context.resolved.activity),
  },
  {
    key: "k on an activity",
    label: "stop unavailable",
    section: "Run controls",
    when: (context) =>
      onDashboard(context) &&
      context.resolved.kind === "activity" &&
      isActivityActiveStatus(context.resolved.activity.status) &&
      (ownedElsewhere(context.resolved.run) ||
        !canStopActivity(context.resolved.activity)),
  },
  {
    key: "Shift+W on a failed or blocked run",
    keys: (key) => workspaceShortcut(key, true),
    label: "W wizard",
    priority: true,
    run: (dashboard) => {
      const context = runWizardContext(
        dashboard.resolved,
        dashboard.snapshotWorkspaceId
      );
      if (context) {
        dashboard.wizard?.(context);
      }
    },
    section: "Wizard",
    when: (context) =>
      context.wizard !== undefined &&
      inDetails(context) &&
      runWizardContext(context.resolved) !== undefined,
  },
  {
    help: "Pause or resume a trigger an agent created",
    key: "p on a trigger",
    keys: ["p"],
    label: (context) =>
      managedTrigger(context)?.trigger.status === "paused"
        ? "p resume"
        : "p pause",
    priority: true,
    run: (dashboard) => {
      const managed = managedTrigger(dashboard);
      const toggle = managed?.actions.setTriggerEnabled;
      if (managed && toggle) {
        const { trigger } = managed;
        dashboard.act(() => toggle(trigger.id, trigger.status === "paused"));
      }
    },
    section: "Run controls",
    when: (context) =>
      managedTrigger(context)?.actions.setTriggerEnabled !== undefined,
  },
  {
    help: "Delete a trigger an agent created",
    key: "k on a trigger",
    keys: ["k"],
    label: "k delete trigger",
    priority: true,
    run: (dashboard) => {
      const managed = managedTrigger(dashboard);
      const remove = managed?.actions.deleteTrigger;
      if (managed && remove) {
        const { id } = managed.trigger;
        dashboard.act(() => remove(id));
      }
    },
    section: "Run controls",
    when: (context) =>
      managedTrigger(context)?.actions.deleteTrigger !== undefined,
  },
  {
    help: "Run the selected schedule now",
    key: "r on a schedule",
    keys: ["r"],
    label: "r run now",
    priority: true,
    run: ({ resolved, rollSchedule }) => {
      if (resolved.kind === "trigger") {
        rollSchedule?.(resolved.trigger.id);
      }
    },
    section: "Dashboard",
    when: (context) =>
      Boolean(
        context.canRollSchedule &&
          inDetails(context) &&
          context.resolved.kind === "trigger" &&
          canRunSchedule(context.resolved.trigger)
      ),
  },
  {
    help: "Launch the selected step or workflow",
    key: "l",
    keys: ["l"],
    label: "l launch",
    run: (dashboard) => {
      if (dashboard.resolved.kind === "definition") {
        dashboard.launch(dashboard.resolved.definition.id);
      }
    },
    section: "Dashboard",
    when: (context) =>
      onDashboard(context) &&
      context.canLaunch &&
      context.resolved.kind === "definition",
  },
  {
    help: "Show only the runs of the selected trigger, workflow, or step",
    key: "f",
    keys: ["f"],
    label: "f filter runs",
    run: (dashboard) => {
      const filter = catalogSelection(dashboard);
      if (filter) {
        dashboard.send({ filter, type: "filter" });
      }
    },
    section: "Dashboard",
    when: (context) =>
      onDashboard(context) && catalogSelection(context) !== undefined,
  },
  {
    help: "Return from step or activity details to its run",
    key: "b",
    keys: ["b"],
    label: (context) => suppressOnWorkflowOrFacts(context, "b run"),
    run: (dashboard) => {
      const selection = enclosingRun(dashboard.resolved);
      if (selection !== undefined) {
        dashboard.send({ selection, type: "inspect" });
      }
    },
    section: "Dashboard",
    when: (context) =>
      inDetails(context) && enclosingRun(context.resolved) !== undefined,
  },
  {
    help: "Jump to the active step within the run filter",
    key: "a",
    keys: ["a"],
    label: (context) => suppressOnWorkflowOrFacts(context, "a active"),
    run: (dashboard) => dashboard.send({ status: "running", type: "jump" }),
    section: "Dashboard",
    when: onDashboard,
  },
  {
    help: "Jump to the latest failure within the run filter",
    key: "e",
    keys: ["e"],
    label: (context) => suppressOnWorkflowOrFacts(context, "e failed"),
    run: (dashboard) => dashboard.send({ status: "failed", type: "jump" }),
    section: "Dashboard",
    when: onDashboard,
  },
  {
    help: "Clear every search and the run filter",
    key: "x",
    keys: ["x"],
    run: (dashboard) => dashboard.send({ type: "clear-filters" }),
    section: "Dashboard",
    when: onDashboard,
  },
  {
    help: "Show or hide the selected trigger's configuration",
    key: "v on a trigger",
    keys: ["v"],
    label: (context) =>
      context.state.configuration
        ? "v hide configuration"
        : "v show configuration",
    run: (dashboard) => dashboard.send({ type: "configuration" }),
    section: "Dashboard",
    when: (context) =>
      inDetails(context) &&
      context.resolved.kind === "trigger" &&
      context.resolved.trigger.configuration !== undefined,
  },
];
