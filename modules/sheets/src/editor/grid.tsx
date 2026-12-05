import {
  type KeyboardEvent,
  type MouseEvent,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from "react";
import { addressOf, type CellPosition, columnName } from "../workbook/address";
import type { CellValue } from "../workbook/value";
import type { WorkbookView } from "./session";

const GRID_ROWS = 100;
const GRID_COLUMNS = 26;

const ROWS = Array.from({ length: GRID_ROWS }, (_, row) => row);
const COLUMNS = Array.from({ length: GRID_COLUMNS }, (_, column) => column);
const ARROWS: Readonly<Record<string, CellPosition>> = {
  ArrowDown: { column: 0, row: 1 },
  ArrowLeft: { column: -1, row: 0 },
  ArrowRight: { column: 1, row: 0 },
  ArrowUp: { column: 0, row: -1 },
};

export interface GridSelectionBounds {
  readonly end: CellPosition;
  readonly start: CellPosition;
}

interface ShownCell {
  readonly kind: CellValue["kind"];
  readonly text: string;
  readonly title?: string;
}

const EMPTY: ShownCell = { kind: "empty", text: "" };

function display(value: CellValue): ShownCell {
  if (value.kind === "empty") {
    return EMPTY;
  }
  if (value.kind === "boolean") {
    return { kind: value.kind, text: value.value ? "TRUE" : "FALSE" };
  }
  if (value.kind === "error") {
    return { kind: value.kind, text: value.value, title: value.message };
  }
  return { kind: value.kind, text: String(value.value) };
}

function clamp(value: number, size: number): number {
  return Math.max(0, Math.min(size - 1, value));
}

function normalizeBounds(
  anchor: CellPosition,
  focus: CellPosition
): GridSelectionBounds {
  return {
    end: {
      column: Math.max(anchor.column, focus.column),
      row: Math.max(anchor.row, focus.row),
    },
    start: {
      column: Math.min(anchor.column, focus.column),
      row: Math.min(anchor.row, focus.row),
    },
  };
}

interface GridProps {
  onEdit(initial?: string): void;
  onExtendRange?(position: CellPosition): void;
  onSelect(position: CellPosition): void;
  readonly rangeFocus?: CellPosition;
  readonly selected: CellPosition;
  readonly sheet: string;
  readonly view: WorkbookView;
  readonly writable: boolean;
}

export const Grid = memo(function SheetGrid({
  view,
  sheet,
  selected,
  rangeFocus,
  onSelect,
  onExtendRange,
  onEdit,
  writable,
}: GridProps) {
  const table = useRef<HTMLTableElement>(null);
  const dragging = useRef(false as boolean);
  const focusPos = rangeFocus ?? selected;
  const bounds = useMemo(
    () => normalizeBounds(selected, focusPos),
    [selected, focusPos]
  );
  const hasMultiCellRange =
    bounds.start.row !== bounds.end.row ||
    bounds.start.column !== bounds.end.column;

  useEffect(() => {
    const stopDragging = () => {
      dragging.current = false;
    };
    window.addEventListener("mouseup", stopDragging);
    return () => window.removeEventListener("mouseup", stopDragging);
  }, []);

  const cells = useMemo(
    () =>
      ROWS.map((row) =>
        COLUMNS.map((column) =>
          display(view.value({ cell: addressOf({ column, row }), sheet }))
        )
      ),
    [view, sheet]
  );

  const move = useCallback(
    (from: CellPosition, step: CellPosition, extend: boolean) => {
      const origin = extend ? focusPos : from;
      const next = {
        column: clamp(origin.column + step.column, GRID_COLUMNS),
        row: clamp(origin.row + step.row, GRID_ROWS),
      };
      table.current
        ?.querySelector<HTMLButtonElement>(`[data-cell="${addressOf(next)}"]`)
        ?.focus();
      if (extend && onExtendRange) {
        onExtendRange(next);
      } else {
        onSelect(next);
      }
    },
    [focusPos, onExtendRange, onSelect]
  );

  const handleCellClick = useCallback(
    (position: CellPosition, shiftKey: boolean) => {
      if (shiftKey && onExtendRange) {
        onExtendRange(position);
      } else {
        onSelect(position);
      }
    },
    [onExtendRange, onSelect]
  );

  const handleCellMouseDown = useCallback(
    (position: CellPosition, shiftKey: boolean) => {
      if (shiftKey && onExtendRange) {
        onExtendRange(position);
        return;
      }
      dragging.current = true;
      onSelect(position);
    },
    [onExtendRange, onSelect]
  );

  const handleCellMouseEnter = useCallback(
    (position: CellPosition) => {
      if (dragging.current && onExtendRange) {
        onExtendRange(position);
      }
    },
    [onExtendRange]
  );

  return (
    <table aria-label="Cells" id="grid" ref={table}>
      <thead>
        <tr>
          <th aria-label="Row" />
          {COLUMNS.map((column) => (
            <th key={column} scope="col">
              {columnName(column)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {ROWS.map((row) => (
          <tr key={row}>
            <th scope="row">{row + 1}</th>
            {COLUMNS.map((column) => {
              const inRange =
                hasMultiCellRange &&
                row >= bounds.start.row &&
                row <= bounds.end.row &&
                column >= bounds.start.column &&
                column <= bounds.end.column;
              return (
                <GridCell
                  column={column}
                  current={row === selected.row && column === selected.column}
                  inRange={inRange}
                  key={column}
                  onClickCell={handleCellClick}
                  onEdit={onEdit}
                  onMouseDownCell={handleCellMouseDown}
                  onMouseEnterCell={handleCellMouseEnter}
                  onMove={move}
                  row={row}
                  shown={cells[row]?.[column] ?? EMPTY}
                  writable={writable}
                />
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
});

interface GridCellProps {
  readonly column: number;
  readonly current: boolean;
  readonly inRange: boolean;
  onClickCell(position: CellPosition, shiftKey: boolean): void;
  onEdit(initial?: string): void;
  onMouseDownCell(position: CellPosition, shiftKey: boolean): void;
  onMouseEnterCell(position: CellPosition): void;
  onMove(from: CellPosition, step: CellPosition, extend: boolean): void;
  readonly row: number;
  readonly shown: ShownCell;
  readonly writable: boolean;
}

const GridCell = memo(function Cell({
  column,
  row,
  current,
  inRange,
  shown: { kind, text, title },
  writable,
  onClickCell,
  onEdit,
  onMouseDownCell,
  onMouseEnterCell,
  onMove,
}: GridCellProps) {
  const cell = addressOf({ column, row });
  const handleClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>) =>
      onClickCell({ column, row }, event.shiftKey),
    [column, row, onClickCell]
  );
  const handleMouseDown = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      if (event.button === 0) {
        onMouseDownCell({ column, row }, event.shiftKey);
      }
    },
    [column, row, onMouseDownCell]
  );
  const handleMouseEnter = useCallback(
    () => onMouseEnterCell({ column, row }),
    [column, row, onMouseEnterCell]
  );
  const edit = useCallback(() => onEdit(), [onEdit]);
  const key = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      const step = ARROWS[event.key];
      if (step) {
        event.preventDefault();
        onMove({ column, row }, step, event.shiftKey);
        return;
      }
      if (event.key === "Enter" || event.key === "F2") {
        event.preventDefault();
        onEdit();
        return;
      }
      const typed =
        event.key.length === 1 &&
        !(event.metaKey || event.ctrlKey || event.altKey);
      if (writable && typed) {
        event.preventDefault();
        onEdit(event.key);
      }
    },
    [column, row, writable, onEdit, onMove]
  );
  return (
    <td data-in-range={inRange ? "true" : undefined} data-kind={kind}>
      <button
        aria-current={current ? "true" : undefined}
        aria-label={kind === "empty" ? `${cell}, empty` : `${cell}: ${text}`}
        data-cell={cell}
        onClick={handleClick}
        onDoubleClick={edit}
        onKeyDown={key}
        onMouseDown={handleMouseDown}
        onMouseEnter={handleMouseEnter}
        tabIndex={current ? 0 : -1}
        title={title}
        type="button"
      >
        {text}
      </button>
    </td>
  );
});
