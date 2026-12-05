import { useCallback } from "react";
import type { ReferenceArtifactSummary } from "./host";

export interface ReferencePickerProps {
  readonly attachedIds: ReadonlySet<string>;
  readonly error: string | null;
  readonly items: readonly ReferenceArtifactSummary[];
  readonly loading: boolean;
  readonly onClose: () => void;
  readonly onSelect: (item: ReferenceArtifactSummary) => void;
}

function ReferenceRow({
  attached,
  item,
  onSelect,
}: {
  readonly attached: boolean;
  readonly item: ReferenceArtifactSummary;
  readonly onSelect: (item: ReferenceArtifactSummary) => void;
}) {
  const handleSelect = useCallback(() => {
    onSelect(item);
  }, [item, onSelect]);

  return (
    <button
      className="ak-btn ak-btn-secondary ak-btn-sm"
      disabled={attached}
      onClick={handleSelect}
      type="button"
    >
      {item.name}
      {attached ? " (attached)" : ""}
    </button>
  );
}

export function ReferencePicker({
  attachedIds,
  error,
  items,
  loading,
  onClose,
  onSelect,
}: ReferencePickerProps) {
  return (
    <section aria-label="Reference artifacts" className="sheets-ref-picker">
      <div className="ak-plane-title-row">
        <strong className="ak-plane-section-title">
          Choose Reference Artifact
        </strong>
        <button
          className="ak-btn ak-btn-ghost ak-btn-sm"
          onClick={onClose}
          type="button"
        >
          Close
        </button>
      </div>
      {loading ? <p className="ak-narration-line">Loading artifacts…</p> : null}
      {error ? <p className="ak-companion-error">{error}</p> : null}
      {!(loading || error) && items.length === 0 ? (
        <p className="ak-narration-line">No reference artifacts available.</p>
      ) : null}
      {items.length > 0 ? (
        <div className="sheets-ref-list">
          {items.map((item) => (
            <ReferenceRow
              attached={attachedIds.has(item.artifactId)}
              item={item}
              key={item.artifactId}
              onSelect={onSelect}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}
