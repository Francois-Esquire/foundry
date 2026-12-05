import { useCallback } from "react";
import { formatCellValue, type SheetStructureChange } from "../editor/preview";
import type { WorkbookOperation } from "../workbook/operations";
import type { SheetCommandProposal } from "./sheet-commands";

const MAX_SHOWN_CELLS = 100;

export interface SheetProposalViewProps {
  readonly onToggleOperation?: (index: number) => void;
  readonly proposal: SheetCommandProposal;
}

function describeStructure(change: SheetStructureChange): string {
  switch (change.kind) {
    case "added":
      return `Added sheet "${change.sheet}"`;
    case "removed":
      return `Removed sheet "${change.sheet}"`;
    case "renamed":
      return `Renamed sheet "${change.from}" → "${change.to}"`;
    default:
      return `Reordered sheets: ${change.after.join(", ")}`;
  }
}

function describeOperation(op: WorkbookOperation): string {
  switch (op.kind) {
    case "set-cell":
      return `${op.sheet}!${op.cell} = ${op.contents || "(clear)"}`;
    case "set-range":
      return `${op.sheet}!${op.start} (${String(op.rows.length)}×${String(op.rows[0]?.length ?? 0)} range)`;
    case "fill":
      return `Fill ${op.sheet}!${op.from} → ${op.to}`;
    case "add-sheet":
      return `Add sheet "${op.name}"`;
    case "rename-sheet":
      return `Rename "${op.sheet}" → "${op.to}"`;
    case "remove-sheet":
      return `Remove sheet "${op.sheet}"`;
    default:
      return `Reorder sheets: ${op.names.join(", ")}`;
  }
}

function OperationCheckbox({
  checked,
  index,
  onToggle,
  operation,
}: {
  readonly checked: boolean;
  readonly index: number;
  readonly onToggle: (index: number) => void;
  readonly operation: WorkbookOperation;
}) {
  const handleChange = useCallback(() => {
    onToggle(index);
  }, [index, onToggle]);

  return (
    <label className="sheets-op-item">
      <input checked={checked} onChange={handleChange} type="checkbox" />
      <span className="sheets-proposal-mono">
        {describeOperation(operation)}
      </span>
    </label>
  );
}

export function SheetProposalView({
  onToggleOperation,
  proposal,
}: SheetProposalViewProps) {
  const { allOperations, prepared, selectedIndexes } = proposal;
  const { preview } = prepared;
  const selectedSet = new Set(selectedIndexes);
  const shownCells = preview.cellChanges.slice(0, MAX_SHOWN_CELLS);
  const hiddenCount = preview.cellChanges.length - shownCells.length;

  return (
    <div className="ak-plane-section">
      <h3 className="ak-plane-section-title">Calculated Preview</h3>

      <div className="sheets-proposal-summary">
        <span className="ak-count-pill">
          {preview.totalCellsChanged}{" "}
          {preview.totalCellsChanged === 1 ? "cell" : "cells"}
        </span>
        <span className="ak-count-pill">
          {preview.totalSheetsChanged}{" "}
          {preview.totalSheetsChanged === 1 ? "sheet" : "sheets"}
        </span>
        {preview.offGridCount > 0 ? (
          <span className="ak-count-pill sheets-badge-warn">
            {preview.offGridCount} off-grid
          </span>
        ) : null}
        {preview.newErrors.length > 0 ? (
          <span className="ak-count-pill sheets-badge-error">
            +{preview.newErrors.length} formula{" "}
            {preview.newErrors.length === 1 ? "error" : "errors"}
          </span>
        ) : null}
        {preview.resolvedErrors.length > 0 ? (
          <span className="ak-count-pill">
            {preview.resolvedErrors.length} resolved
          </span>
        ) : null}
      </div>

      {preview.newErrors.length > 0 ? (
        <div className="ak-plane-error" role="alert">
          <strong>Warning: new formula errors introduced</strong>
          <ul>
            {preview.newErrors.map((entry) => (
              <li
                className="sheets-proposal-mono"
                key={`${entry.sheet}!${entry.cell}`}
              >
                {entry.sheet}!{entry.cell}: {entry.error} ({entry.contents})
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {preview.structureChanges.length > 0 ? (
        <ul className="ak-step-list">
          {preview.structureChanges.map((change, idx) => (
            <li key={`${change.kind}-${String(idx)}`}>
              {describeStructure(change)}
            </li>
          ))}
        </ul>
      ) : null}

      {proposal.toggleError ? (
        <div className="ak-plane-error" role="alert">
          <p>{proposal.toggleError}</p>
        </div>
      ) : null}

      {allOperations.length > 1 && onToggleOperation ? (
        <details>
          <summary>
            Operations ({selectedIndexes.length}/{allOperations.length}{" "}
            selected)
          </summary>
          <div className="ak-plane-section">
            {allOperations.map((op, index) => (
              <OperationCheckbox
                checked={selectedSet.has(index)}
                index={index}
                key={`${op.kind}-${String(index)}`}
                onToggle={onToggleOperation}
                operation={op}
              />
            ))}
          </div>
        </details>
      ) : null}

      {shownCells.length > 0 ? (
        <table className="sheets-proposal-table">
          <thead>
            <tr>
              <th>Cell</th>
              <th>Contents</th>
              <th>Calculated</th>
            </tr>
          </thead>
          <tbody>
            {shownCells.map((change) => {
              const beforeVal = formatCellValue(change.beforeValue);
              const afterVal = formatCellValue(change.afterValue);
              return (
                <tr key={`${change.sheet}!${change.cell}`}>
                  <td className="sheets-proposal-mono">
                    {change.sheet}!{change.cell}
                    {change.offGrid ? (
                      <span className="ak-count-pill sheets-badge-warn">
                        off-grid
                      </span>
                    ) : null}
                  </td>
                  <td className="sheets-proposal-mono">
                    {change.beforeContents || "∅"} →{" "}
                    {change.afterContents || "∅"}
                  </td>
                  <td className="sheets-proposal-mono">
                    {beforeVal || "∅"} →{" "}
                    <span
                      className={
                        change.afterValue.kind === "error"
                          ? "sheets-badge-error"
                          : undefined
                      }
                    >
                      {afterVal || "∅"}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <p className="ak-narration-line">No cell value changes.</p>
      )}

      {hiddenCount > 0 ? (
        <p className="ak-narration-line">
          …and {hiddenCount} more changed {hiddenCount === 1 ? "cell" : "cells"}
          .
        </p>
      ) : null}
    </div>
  );
}
