import type { CommandPhase, CommandState } from "../command/types";

export interface RunToastProps {
  readonly changeCount?: number;
  readonly onDismiss?: () => void;
  readonly onOpenPlane: () => void;
  readonly state: CommandState<unknown>;
}

const PHASE_LABELS: Readonly<Record<CommandPhase, string>> = {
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

function previewTail(state: CommandState<unknown>): string {
  if (state.status === "failed" && state.error) {
    return state.error.message;
  }
  if (state.status === "answer" && state.answer) {
    return state.answer;
  }
  if (state.narration.length > 0) {
    return state.narration.slice(-3).join("\n");
  }
  if (state.streamText.trim().length > 0) {
    const lines = state.streamText.trim().split("\n");
    return lines.slice(-3).join("\n");
  }
  return "Waiting for model output…";
}

export function RunToast({
  changeCount,
  onDismiss,
  onOpenPlane,
  state,
}: RunToastProps) {
  if (state.planeOpen || state.status === "idle") {
    return null;
  }

  const companionCount = state.companions.length;
  const phaseLabel = PHASE_LABELS[state.phase];
  const tail = previewTail(state);

  return (
    <div
      className="ak-run-toast"
      data-phase={state.phase}
      data-status={state.status}
    >
      <button
        className="ak-run-toast-trigger"
        onClick={onOpenPlane}
        type="button"
      >
        <div className="ak-run-toast-header">
          <span className="ak-phase-badge" data-phase={state.phase}>
            {phaseLabel}
          </span>
          <span className="ak-run-toast-prompt">{state.prompt}</span>
          <span className="ak-run-toast-open-hint">Open Agentic Plane</span>
        </div>

        <p className="ak-run-toast-preview">{tail}</p>

        {changeCount !== undefined || companionCount > 0 ? (
          <div className="ak-run-toast-counts">
            {changeCount === undefined ? null : (
              <span className="ak-count-pill">
                {changeCount} {changeCount === 1 ? "edit" : "edits"}
              </span>
            )}
            {companionCount > 0 ? (
              <span className="ak-count-pill">
                {companionCount}{" "}
                {companionCount === 1
                  ? "companion artifact"
                  : "companion artifacts"}
              </span>
            ) : null}
          </div>
        ) : null}
      </button>
      {onDismiss && (state.status === "answer" || state.status === "failed") ? (
        <button
          aria-label="Dismiss toast"
          className="ak-run-toast-dismiss"
          onClick={onDismiss}
          type="button"
        >
          ×
        </button>
      ) : null}
    </div>
  );
}
