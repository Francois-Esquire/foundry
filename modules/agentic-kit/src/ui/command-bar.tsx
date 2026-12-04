import {
  type ChangeEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useState,
} from "react";
import type { CommandState } from "../command/types";

export interface ReferenceChip {
  readonly id: string;
  readonly name: string;
}

export interface CommandBarProps {
  readonly acceptLabel?: string;
  readonly disabled?: boolean;
  readonly onAccept?: () => void;
  readonly onAddReference?: () => void;
  readonly onCancel: () => void;
  readonly onDiscard?: () => void;
  readonly onInspect?: () => void;
  readonly onRemoveReference?: (id: string) => void;
  readonly onRetry?: () => void;
  readonly onSubmit: (prompt: string) => void;
  readonly placeholder?: string;
  readonly readOnly?: boolean;
  readonly references?: readonly ReferenceChip[];
  readonly scopeLabel: string;
  readonly state: CommandState<unknown>;
  readonly waitingCapabilities?: readonly string[];
}

const MAX_TEXTAREA_LINES = 4;
const LINE_HEIGHT_PX = 22;

function ReferenceChipItem({
  onRemove,
  reference,
}: {
  readonly onRemove?: (id: string) => void;
  readonly reference: ReferenceChip;
}) {
  const handleRemove = useCallback(() => {
    onRemove?.(reference.id);
  }, [onRemove, reference.id]);

  return (
    <span className="ak-chip ak-chip-reference">
      <span className="ak-chip-label">{reference.name}</span>
      {onRemove ? (
        <button
          aria-label={`Remove reference ${reference.name}`}
          className="ak-chip-remove"
          onClick={handleRemove}
          type="button"
        >
          ×
        </button>
      ) : null}
    </span>
  );
}

function StatusActionStrip({
  acceptLabel,
  onAccept,
  onDiscard,
  onInspect,
  onRetry,
  state,
}: {
  readonly acceptLabel: string;
  readonly onAccept?: () => void;
  readonly onDiscard?: () => void;
  readonly onInspect?: () => void;
  readonly onRetry?: () => void;
  readonly state: CommandState<unknown>;
}) {
  if (state.status === "proposed") {
    return (
      <div className="ak-bar-actions">
        <span className="ak-bar-summary">Edit proposal ready</span>
        <div className="ak-bar-buttons">
          {onAccept ? (
            <button
              className="ak-btn ak-btn-primary"
              onClick={onAccept}
              type="button"
            >
              {acceptLabel}
            </button>
          ) : null}
          {onInspect ? (
            <button
              className="ak-btn ak-btn-secondary"
              onClick={onInspect}
              type="button"
            >
              Inspect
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
        </div>
      </div>
    );
  }
  if (state.status === "stale") {
    return (
      <div className="ak-bar-actions ak-bar-actions-warn">
        <span className="ak-bar-summary">
          Draft changed since this proposal was generated
        </span>
        <div className="ak-bar-buttons">
          {onRetry ? (
            <button
              className="ak-btn ak-btn-primary"
              onClick={onRetry}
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
        </div>
      </div>
    );
  }
  if (state.status === "failed" && state.error) {
    return (
      <div className="ak-bar-actions ak-bar-actions-error">
        <span className="ak-bar-summary">{state.error.message}</span>
        <div className="ak-bar-buttons">
          {onRetry ? (
            <button
              className="ak-btn ak-btn-secondary"
              onClick={onRetry}
              type="button"
            >
              Retry
            </button>
          ) : null}
          {onDiscard ? (
            <button
              className="ak-btn ak-btn-ghost"
              onClick={onDiscard}
              type="button"
            >
              Dismiss
            </button>
          ) : null}
        </div>
      </div>
    );
  }
  return null;
}

export function CommandBar({
  acceptLabel = "Accept",
  disabled = false,
  onAccept,
  onAddReference,
  onCancel,
  onDiscard,
  onInspect,
  onRemoveReference,
  onRetry,
  onSubmit,
  placeholder = "Ask an agent to edit or analyze…",
  readOnly = false,
  references = [],
  scopeLabel,
  state,
  waitingCapabilities = [],
}: CommandBarProps) {
  const [draftPrompt, setDraftPrompt] = useState("");
  const [textareaEl, setTextareaEl] = useState<HTMLTextAreaElement | null>(
    null
  );

  const isActive = state.status === "starting" || state.status === "running";
  const isCancelling = state.status === "cancelling";
  const isBusy = isActive || isCancelling;
  const canSubmit = !(disabled || isBusy) && draftPrompt.trim().length > 0;

  useEffect(() => {
    if (!textareaEl) {
      return;
    }
    textareaEl.style.height = "auto";
    const maxHeight = MAX_TEXTAREA_LINES * LINE_HEIGHT_PX + 12;
    textareaEl.style.height = `${String(Math.min(textareaEl.scrollHeight, maxHeight))}px`;
  }, [draftPrompt, textareaEl]);

  const submitCurrent = useCallback(() => {
    const trimmed = draftPrompt.trim();
    if (trimmed.length === 0 || disabled || isBusy) {
      return;
    }
    setDraftPrompt("");
    onSubmit(trimmed);
  }, [disabled, draftPrompt, isBusy, onSubmit]);

  const handleChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      setDraftPrompt(event.target.value);
    },
    []
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        submitCurrent();
      }
    },
    [submitCurrent]
  );

  return (
    <div className="ak-command-bar" data-status={state.status}>
      <div className="ak-command-bar-meta">
        <span className="ak-chip ak-chip-scope">{scopeLabel}</span>
        {readOnly ? (
          <span className="ak-chip ak-chip-readonly">Read-only</span>
        ) : null}
        {references.map((ref) => (
          <ReferenceChipItem
            key={ref.id}
            onRemove={onRemoveReference}
            reference={ref}
          />
        ))}
        {onAddReference ? (
          <button
            className="ak-chip ak-chip-add"
            disabled={isBusy}
            onClick={onAddReference}
            type="button"
          >
            + Reference
          </button>
        ) : null}
      </div>

      {waitingCapabilities.length > 0 ? (
        <output className="ak-waiting-pill">
          Waiting for your approval in Works…
        </output>
      ) : null}

      <StatusActionStrip
        acceptLabel={acceptLabel}
        onAccept={onAccept}
        onDiscard={onDiscard}
        onInspect={onInspect}
        onRetry={onRetry}
        state={state}
      />

      <div className="ak-command-bar-input-row">
        <textarea
          aria-label="Agentic command"
          className="ak-command-textarea"
          disabled={disabled || isBusy}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          ref={setTextareaEl}
          rows={1}
          value={draftPrompt}
        />
        {isActive ? (
          <button
            className="ak-btn ak-btn-danger"
            onClick={onCancel}
            type="button"
          >
            Stop
          </button>
        ) : null}
        {isCancelling ? (
          <button className="ak-btn ak-btn-secondary" disabled type="button">
            Stopping…
          </button>
        ) : null}
        {isBusy ? null : (
          <button
            className="ak-btn ak-btn-primary"
            disabled={!canSubmit}
            onClick={submitCurrent}
            type="button"
          >
            Run
          </button>
        )}
      </div>
    </div>
  );
}
