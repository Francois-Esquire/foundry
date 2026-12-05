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

export interface CommandRetryAction {
  readonly action: "rerun" | "retry";
  readonly label: "Re-run" | "Retry";
}

export interface CommandActionDescriptor {
  readonly canAccept: boolean;
  readonly canDismissToast: boolean;
  readonly canInspect: boolean;
  readonly dismissLabel: "Discard" | "Dismiss" | null;
  readonly retry: CommandRetryAction | null;
  readonly summary: string | null;
}

export function resolveRetryHandler(
  retry: CommandRetryAction | null,
  handlers: {
    readonly onRerun?: () => void;
    readonly onRetry?: () => void;
  }
): (() => void) | undefined {
  if (!retry) {
    return undefined;
  }
  return retry.action === "rerun" ? handlers.onRerun : handlers.onRetry;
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
        dismissLabel: "Discard",
        retry: null,
        summary: "Edit proposal ready",
      };
    case "stale":
      return {
        canAccept: false,
        canDismissToast: false,
        canInspect: false,
        dismissLabel: "Discard",
        retry: { action: "rerun", label: "Re-run" },
        summary: state.error?.message ?? DEFAULT_STALE_SUMMARY,
      };
    case "failed":
      return {
        canAccept: false,
        canDismissToast: true,
        canInspect: false,
        dismissLabel: "Dismiss",
        retry:
          state.request === null ? null : { action: "retry", label: "Retry" },
        summary: state.error?.message ?? "Command failed",
      };
    case "answer":
      return {
        canAccept: false,
        canDismissToast: true,
        canInspect: false,
        dismissLabel: "Dismiss",
        retry: null,
        summary: null,
      };
    default:
      return {
        canAccept: false,
        canDismissToast: false,
        canInspect: false,
        dismissLabel: null,
        retry: null,
        summary: null,
      };
  }
}
