import type { CommandState } from "@foundry/agentic-kit/command";
import { useCallback } from "react";
import type { DocumentChange } from "../document/change";
import { diffLines, diffStats } from "../document/diff";
import type { DocumentProposal } from "./build-proposal";

export interface DocumentProposalViewProps {
  readonly acceptError?: string | null;
  readonly onToggleChange: (id: string) => void;
  readonly state: CommandState<DocumentProposal>;
}

const DIFF_SIGN = {
  add: "+",
  context: " ",
  remove: "−",
} as const;

function ChangeDiffCard({
  change,
  disabled,
  onToggle,
}: {
  readonly change: DocumentChange;
  readonly disabled: boolean;
  readonly onToggle: (id: string) => void;
}) {
  const handleToggle = useCallback(() => {
    onToggle(change.id);
  }, [change.id, onToggle]);

  const lines = diffLines(change.before, change.after);

  return (
    <article
      className="doc-change-card"
      data-selected={String(change.selected)}
    >
      <label className="doc-change-header">
        <input
          checked={change.selected}
          disabled={disabled}
          onChange={handleToggle}
          type="checkbox"
        />
        <span className="doc-change-label">{change.label}</span>
      </label>
      <section aria-label={change.label} className="doc-diff-body">
        {lines.map((line, idx) => (
          <div
            className={`doc-diff-line doc-diff-${line.kind}`}
            key={`${change.id}-${String(idx)}-${line.kind}`}
          >
            <span aria-hidden="true" className="doc-diff-sign">
              {DIFF_SIGN[line.kind]}
            </span>
            <span className="doc-diff-text">{line.text || " "}</span>
          </div>
        ))}
      </section>
    </article>
  );
}

export function DocumentProposalView({
  acceptError = null,
  onToggleChange,
  state,
}: DocumentProposalViewProps) {
  if (
    (state.status === "running" || state.status === "starting") &&
    state.transport === "inline" &&
    state.streamText.trim().length > 0
  ) {
    return (
      <div className="doc-proposal-view">
        <h3 className="ak-plane-section-title">Live inline preview</h3>
        <pre className="doc-live-preview">{state.streamText}</pre>
      </div>
    );
  }

  const { proposal } = state;
  if (!proposal) {
    return null;
  }

  const stats = diffStats(proposal.changes);
  const readOnlyOrStale = state.readOnly || state.status === "stale";

  return (
    <div className="doc-proposal-view">
      <div className="doc-proposal-summary">
        <span className="ak-count-pill">
          {stats.selectedCount} of {stats.totalCount}{" "}
          {stats.totalCount === 1 ? "edit" : "edits"}
        </span>
        <span className="doc-stat-add">+{stats.addedLines}</span>
        <span className="doc-stat-remove">−{stats.removedLines}</span>
      </div>

      {proposal.truncatedToOutline ? (
        <p className="doc-proposal-notice">
          Large document mode: edits were scoped to the outline and visible
          section.
        </p>
      ) : null}

      {state.readOnly ? (
        <p className="doc-proposal-notice doc-proposal-warn">
          This file is read-only. Draft edits cannot be applied.
        </p>
      ) : null}

      {state.status === "stale" ? (
        <p className="doc-proposal-notice doc-proposal-warn">
          {state.error?.message ??
            "The document changed after this proposal was created. Re-run against the current draft to refresh it."}
        </p>
      ) : null}

      {acceptError && acceptError !== state.error?.message ? (
        <p className="doc-proposal-notice doc-proposal-error" role="alert">
          {acceptError}
        </p>
      ) : null}

      <div className="doc-change-list">
        {proposal.changes.map((change) => (
          <ChangeDiffCard
            change={change}
            disabled={readOnlyOrStale}
            key={change.id}
            onToggle={onToggleChange}
          />
        ))}
      </div>
    </div>
  );
}
