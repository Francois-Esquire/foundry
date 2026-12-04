import type { ReactNode } from "react";
import type { CommandPhase, CommandState } from "../command/types";
import { CompanionCardItem } from "./companion-card";

export interface AgenticPlaneProps {
  readonly acceptDisabled?: boolean;
  readonly acceptLabel?: string;
  readonly children?: ReactNode;
  readonly onAccept?: () => void;
  readonly onClose: () => void;
  readonly onCreateCompanion?: (index: number) => void;
  readonly onDiscard?: () => void;
  readonly onRerun?: () => void;
  readonly onUpdateCompanionName?: (index: number, name: string) => void;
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

function TraceSection({ state }: { readonly state: CommandState<unknown> }) {
  if (
    state.steps.length === 0 &&
    state.narration.length === 0 &&
    state.rejectedLines.length === 0
  ) {
    return null;
  }
  return (
    <section className="ak-plane-section">
      <h3 className="ak-plane-section-title">Trace &amp; Narration</h3>
      {state.steps.length > 0 ? (
        <ul className="ak-step-list">
          {state.steps.map((item) => (
            <li className="ak-step-item" key={item.step}>
              Step {item.step}
              {item.toolName ? ` · ${item.toolName}` : ""}
            </li>
          ))}
        </ul>
      ) : null}
      {state.narration.length > 0 ? (
        <div className="ak-narration-list">
          {state.narration.map((line, index) => (
            <p className="ak-narration-line" key={`${index}-${line}`}>
              {line}
            </p>
          ))}
        </div>
      ) : null}
      {state.rejectedLines.length > 0 ? (
        <details className="ak-rejected-details">
          <summary>
            {state.rejectedLines.length} ignored model{" "}
            {state.rejectedLines.length === 1 ? "line" : "lines"}
          </summary>
          <ul className="ak-rejected-list">
            {state.rejectedLines.map((rejected) => (
              <li key={`${rejected.line}-${rejected.raw}`}>
                Line {rejected.line}: {rejected.reason}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

function PlanePreview({
  children,
  state,
}: {
  readonly children?: ReactNode;
  readonly state: CommandState<unknown>;
}) {
  if (children) {
    return (
      <section className="ak-plane-section ak-plane-preview">
        {children}
      </section>
    );
  }
  if (state.status === "answer" && state.answer) {
    return (
      <section className="ak-plane-section ak-plane-answer">
        <h3 className="ak-plane-section-title">Answer</h3>
        <p className="ak-answer-text">{state.answer}</p>
      </section>
    );
  }
  return null;
}

function PlaneFooter({
  acceptDisabled,
  acceptLabel,
  onAccept,
  onDiscard,
  onRerun,
  state,
}: {
  readonly acceptDisabled: boolean;
  readonly acceptLabel: string;
  readonly onAccept?: () => void;
  readonly onDiscard?: () => void;
  readonly onRerun?: () => void;
  readonly state: CommandState<unknown>;
}) {
  if (state.status === "proposed") {
    return (
      <footer className="ak-plane-footer">
        {onAccept ? (
          <button
            className="ak-btn ak-btn-primary"
            disabled={acceptDisabled}
            onClick={onAccept}
            type="button"
          >
            {acceptLabel}
          </button>
        ) : null}
        {onDiscard ? (
          <button
            className="ak-btn ak-btn-ghost"
            onClick={onDiscard}
            type="button"
          >
            Discard
          </button>
        ) : null}
      </footer>
    );
  }
  if (state.status === "stale" || state.status === "failed") {
    return (
      <footer className="ak-plane-footer">
        {state.status === "stale" ? (
          <span className="ak-plane-stale-note">
            Draft changed — re-run to refresh this proposal.
          </span>
        ) : null}
        {onRerun ? (
          <button
            className="ak-btn ak-btn-primary"
            onClick={onRerun}
            type="button"
          >
            Re-run
          </button>
        ) : null}
        {onDiscard ? (
          <button
            className="ak-btn ak-btn-ghost"
            onClick={onDiscard}
            type="button"
          >
            Discard
          </button>
        ) : null}
      </footer>
    );
  }
  if (state.status === "answer" && onDiscard) {
    return (
      <footer className="ak-plane-footer">
        <button
          className="ak-btn ak-btn-ghost"
          onClick={onDiscard}
          type="button"
        >
          Dismiss
        </button>
      </footer>
    );
  }
  return <footer className="ak-plane-footer" />;
}

export function AgenticPlane({
  acceptDisabled = false,
  acceptLabel = "Accept selected",
  children,
  onAccept,
  onClose,
  onCreateCompanion,
  onDiscard,
  onRerun,
  onUpdateCompanionName,
  state,
}: AgenticPlaneProps) {
  if (!state.planeOpen) {
    return null;
  }

  return (
    <aside
      aria-label="Agentic Plane"
      className="ak-agentic-plane"
      data-status={state.status}
    >
      <header className="ak-plane-header">
        <div className="ak-plane-title-row">
          <span className="ak-phase-badge" data-phase={state.phase}>
            {PHASE_LABELS[state.phase]}
          </span>
          <button
            aria-label="Close Agentic Plane"
            className="ak-btn ak-btn-ghost ak-btn-sm"
            onClick={onClose}
            type="button"
          >
            Close
          </button>
        </div>
        {state.prompt ? (
          <h2 className="ak-plane-prompt">{state.prompt}</h2>
        ) : null}
        {state.model || state.usage ? (
          <div className="ak-plane-meta">
            {state.model ? (
              <span>
                {state.provider
                  ? `${state.provider} / ${state.model}`
                  : state.model}
              </span>
            ) : null}
            {state.usage ? (
              <span>
                {state.usage.totalTokens} tokens ({state.usage.inputTokens} in /{" "}
                {state.usage.outputTokens} out)
              </span>
            ) : null}
          </div>
        ) : null}
      </header>

      <div className="ak-plane-body">
        <TraceSection state={state} />
        {state.status === "failed" && state.error ? (
          <section className="ak-plane-section ak-plane-error" role="alert">
            <p>{state.error.message}</p>
          </section>
        ) : null}
        <PlanePreview state={state}>{children}</PlanePreview>
        {state.companions.length > 0 ? (
          <section className="ak-plane-section">
            <h3 className="ak-plane-section-title">Companion Artifacts</h3>
            <div className="ak-companion-list">
              {state.companions.map((companion, index) => (
                <CompanionCardItem
                  companion={companion}
                  index={index}
                  key={companion.request}
                  onCreate={onCreateCompanion}
                  onUpdateName={onUpdateCompanionName}
                />
              ))}
            </div>
          </section>
        ) : null}
      </div>

      <PlaneFooter
        acceptDisabled={acceptDisabled}
        acceptLabel={acceptLabel}
        onAccept={onAccept}
        onDiscard={onDiscard}
        onRerun={onRerun}
        state={state}
      />
    </aside>
  );
}
