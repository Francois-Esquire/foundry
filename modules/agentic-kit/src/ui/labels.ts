import type { CommandPhase, CommandState } from "../command/types";

export const PHASE_LABELS: Readonly<Record<CommandPhase, string>> = {
  answer: "Answer ready",
  cancelling: "Stopping…",
  failed: "Failed",
  idle: "Idle",
  queued: "Queued…",
  ready: "Ready to review",
  stale: "Outdated",
  starting: "Starting…",
  streaming: "Streaming…",
  validating: "Validating preview…",
};

export interface CommandActionDescriptor {
  readonly canAccept: boolean;
  readonly canDismissToast: boolean;
  readonly canInspect: boolean;
  readonly canRerun: boolean;
  readonly canRetry: boolean;
  readonly dismissLabel: "Discard" | "Dismiss" | null;
  readonly retryLabel: "Re-run" | "Retry" | null;
  readonly summary: string | null;
}

export function selectRetryHandler(
  actions: CommandActionDescriptor,
  onRetry?: () => void,
  onRerun?: () => void
): (() => void) | undefined {
  if (actions.canRerun) {
    return onRerun ?? onRetry;
  }
  if (actions.canRetry) {
    return onRetry ?? onRerun;
  }
  return undefined;
}

const DEFAULT_STALE_SUMMARY =
  "Draft changed — re-run to refresh this proposal.";

export function commandActions(
  state: CommandState<unknown>
): CommandActionDescriptor {
  switch (state.status) {
    case "proposed":
      return {
        canAccept: true,
        canDismissToast: false,
        canInspect: true,
        canRerun: false,
        canRetry: false,
        dismissLabel: "Discard",
        retryLabel: null,
        summary: "Edit proposal ready",
      };
    case "stale":
      return {
        canAccept: false,
        canDismissToast: false,
        canInspect: false,
        canRerun: true,
        canRetry: false,
        dismissLabel: "Discard",
        retryLabel: "Re-run",
        summary: state.error?.message ?? DEFAULT_STALE_SUMMARY,
      };
    case "failed": {
      const retryable = state.request !== null;
      return {
        canAccept: false,
        canDismissToast: true,
        canInspect: false,
        canRerun: false,
        canRetry: retryable,
        dismissLabel: "Dismiss",
        retryLabel: retryable ? "Retry" : null,
        summary: state.error?.message ?? "Command failed",
      };
    }
    case "answer":
      return {
        canAccept: false,
        canDismissToast: true,
        canInspect: false,
        canRerun: false,
        canRetry: false,
        dismissLabel: "Dismiss",
        retryLabel: null,
        summary: null,
      };
    default:
      return {
        canAccept: false,
        canDismissToast: false,
        canInspect: false,
        canRerun: false,
        canRetry: false,
        dismissLabel: null,
        retryLabel: null,
        summary: null,
      };
  }
}
