import { type ChangeEvent, useCallback } from "react";
import type { CompanionCreationState } from "../command/types";

function companionStatusLabel(companion: CompanionCreationState): string {
  if (companion.status === "created") {
    return companion.evidence === "recovery-required"
      ? "Created (pending host record)"
      : "Created";
  }
  switch (companion.status) {
    case "creating":
      return "Creating…";
    case "failed":
      return "Failed";
    case "uncertain":
      return "Status uncertain";
    default:
      return "Pending";
  }
}

export function CompanionCardItem({
  companion,
  index,
  onCreate,
  onUpdateName,
}: {
  readonly companion: CompanionCreationState;
  readonly index: number;
  readonly onCreate?: (index: number) => void;
  readonly onUpdateName?: (index: number, name: string) => void;
}) {
  const locked = companion.status !== "pending";
  const canRetry =
    companion.status === "failed" || companion.status === "uncertain";

  const handleNameChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      onUpdateName?.(index, event.target.value);
    },
    [index, onUpdateName]
  );

  const handleCreate = useCallback(() => {
    onCreate?.(index);
  }, [index, onCreate]);

  return (
    <div className="ak-companion-card">
      <div className="ak-companion-row">
        <input
          aria-label={`Companion artifact name ${String(index + 1)}`}
          className="ak-companion-name-input"
          disabled={locked}
          onChange={handleNameChange}
          type="text"
          value={companion.name}
        />
        <span className="ak-companion-status" data-status={companion.status}>
          {companionStatusLabel(companion)}
        </span>
      </div>
      <div className="ak-companion-meta">
        <code className="ak-companion-path">{companion.path}</code>
        <span className="ak-companion-mime">{companion.mime}</span>
      </div>
      {companion.status === "failed" || companion.status === "uncertain" ? (
        <p className="ak-companion-error">{companion.error}</p>
      ) : null}
      {companion.status !== "created" && onCreate ? (
        <div className="ak-companion-actions">
          <button
            className="ak-btn ak-btn-secondary ak-btn-sm"
            disabled={companion.status === "creating"}
            onClick={handleCreate}
            type="button"
          >
            {canRetry ? "Retry create" : "Create artifact"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
