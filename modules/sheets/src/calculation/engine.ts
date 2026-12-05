import {
  addressOf,
  type CellPosition,
  type CellReference,
} from "../workbook/address";
import type { SavedSheet } from "../workbook/file";
import type { CellValue } from "../workbook/value";

export interface SheetCellRange {
  readonly end: CellPosition;
  readonly start: CellPosition;
}

export interface CellWrite {
  readonly cell: string;
  readonly contents: string;
}

export function buildFillWrites(
  sheet: SavedSheet,
  from: SheetCellRange,
  to: SheetCellRange,
  resolveCell?: (
    rowOffset: number,
    colOffset: number,
    sourceContents: string
  ) => string
): readonly CellWrite[] {
  const fromHeight = from.end.row - from.start.row + 1;
  const fromWidth = from.end.column - from.start.column + 1;
  const { end: toEnd, start: toStart } = to;
  const writes: CellWrite[] = [];
  for (let { row } = toStart; row <= toEnd.row; row += 1) {
    for (let { column } = toStart; column <= toEnd.column; column += 1) {
      const srcRow =
        from.start.row +
        ((((row - from.start.row) % fromHeight) + fromHeight) % fromHeight);
      const srcCol =
        from.start.column +
        ((((column - from.start.column) % fromWidth) + fromWidth) % fromWidth);
      const sourceCell = addressOf({ column: srcCol, row: srcRow });
      const sourceContents = sheet.cells[sourceCell] ?? "";
      const contents = resolveCell
        ? resolveCell(
            row - toStart.row,
            column - toStart.column,
            sourceContents
          )
        : sourceContents;
      writes.push({
        cell: addressOf({ column, row }),
        contents,
      });
    }
  }
  return writes;
}

export abstract class FormulaEngine {
  abstract calculate(sheets: readonly SavedSheet[]): Calculation;

  abstract renameSheetReferences(
    sheets: readonly SavedSheet[],
    from: string,
    to: string
  ): readonly FormulaRewrite[];

  fillRange(
    sheets: readonly SavedSheet[],
    sheetName: string,
    from: SheetCellRange,
    to: SheetCellRange
  ): readonly CellWrite[] {
    const sheet = sheets.find((item) => item.name === sheetName);
    if (!sheet) {
      return [];
    }
    return buildFillWrites(sheet, from, to);
  }
}

export abstract class Calculation {
  abstract value(reference: CellReference): CellValue;

  abstract close(): void;
}

export interface FormulaRewrite {
  readonly contents: string;
  readonly reference: CellReference;
}
