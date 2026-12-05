import type { ReactNode } from "react";
import type { CommandState } from "../command/types";
import { CompanionCardItem } from "./companion-card";
import { commandActions, PHASE_LABELS, resolveRetryHandler } from "./labels";

export interface AgenticPlaneProps {
  readonly acceptDisabled?: boolean;
  readonly acceptLabel?: string;
  readonly children?: ReactNode;
  readonly onAccept?: () => void;
  readonly onClose: () => void;
  readonly onCreateCompanion?: (index: number) => void;
  readonly onDiscard?: () => void;
  readonly onRerun?: () => void;
  readonly onRetry?: () => void;
  readonly onUpdateCompanionName?: (index: number, name: string) => void;
  readonly state: CommandState<unknown>;
}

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
  onRetry,
  state,
}: {
  readonly acceptDisabled: boolean;
  readonly acceptLabel: string;
  readonly onAccept?: () => void;
  readonly onDiscard?: () => void;
  readonly onRerun?: () => void;
  readonly onRetry?: () => void;
  readonly state: CommandState<unknown>;
}) {
  const actions = commandActions(state);
  const retryHandler = resolveRetryHandler(actions.retry, {
    onRerun,
    onRetry,
  });

  return (
    <footer className="ak-plane-footer">
      {state.status === "stale" && actions.summary ? (
        <span className="ak-plane-stale-note">{actions.summary}</span>
      ) : null}
      {actions.canAccept && onAccept ? (
        <button
          className="ak-btn ak-btn-primary"
          disabled={acceptDisabled}
          onClick={onAccept}
          type="button"
        >
          {acceptLabel}
        </button>
      ) : null}
      {actions.retry && retryHandler ? (
        <button
          className={
            actions.retry.action === "rerun"
              ? "ak-btn ak-btn-primary"
              : "ak-btn ak-btn-secondary"
          }
          onClick={retryHandler}
          type="button"
        >
          {actions.retry.label}
        </button>
      ) : null}
      {actions.dismissLabel && onDiscard ? (
        <button
          className="ak-btn ak-btn-ghost"
          onClick={onDiscard}
          type="button"
        >
          {actions.dismissLabel}
        </button>
      ) : null}
    </footer>
  );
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
  onRetry,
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
        onRetry={onRetry}
        state={state}
      />
    </aside>
  );
}
