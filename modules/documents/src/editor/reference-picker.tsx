import type { ArtifactListItem } from "@foundry/agentic-kit/draft";
import { useCallback } from "react";

export interface ReferencePickerProps {
  readonly attachedIds: ReadonlySet<string>;
  readonly currentArtifactId?: string;
  readonly error: string | null;
  readonly items: readonly ArtifactListItem[];
  readonly loading: boolean;
  readonly onAttach: (item: ArtifactListItem) => void;
  readonly onClose: () => void;
  readonly onRefresh: () => void;
}

function ReferenceRow({
  attached,
  item,
  onAttach,
}: {
  readonly attached: boolean;
  readonly item: ArtifactListItem;
  readonly onAttach: (item: ArtifactListItem) => void;
}) {
  const handleAttach = useCallback(() => {
    onAttach(item);
  }, [item, onAttach]);

  return (
    <li className="doc-ref-row">
      <span className="doc-ref-name">{item.name}</span>
      <button
        className="ak-btn ak-btn-secondary ak-btn-sm"
        disabled={attached}
        onClick={handleAttach}
        type="button"
      >
        {attached ? "Attached" : "Attach"}
      </button>
    </li>
  );
}

export function ReferencePicker({
  attachedIds,
  currentArtifactId,
  error,
  items,
  loading,
  onAttach,
  onClose,
  onRefresh,
}: ReferencePickerProps) {
  const selectable = items.filter(
    (item) => item.artifactId !== currentArtifactId
  );

  return (
    <section aria-label="Reference Markdown files" className="doc-ref-picker">
      <div className="doc-ref-header">
        <strong>Attach Markdown reference</strong>
        <div className="doc-ref-actions">
          <button
            className="ak-btn ak-btn-ghost ak-btn-sm"
            disabled={loading}
            onClick={onRefresh}
            type="button"
          >
            Refresh
          </button>
          <button
            aria-label="Close reference picker"
            className="ak-btn ak-btn-ghost ak-btn-sm"
            onClick={onClose}
            type="button"
          >
            Close
          </button>
        </div>
      </div>

      {loading ? <p className="doc-ref-note">Loading Markdown files…</p> : null}
      {error ? (
        <p className="doc-ref-error" role="alert">
          {error}
        </p>
      ) : null}
      {!(loading || error) && selectable.length === 0 ? (
        <p className="doc-ref-note">No other Markdown artifacts available.</p>
      ) : null}
      {selectable.length > 0 ? (
        <ul className="doc-ref-list">
          {selectable.map((item) => (
            <ReferenceRow
              attached={attachedIds.has(item.artifactId)}
              item={item}
              key={item.artifactId}
              onAttach={onAttach}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
