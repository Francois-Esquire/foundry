import { z } from "zod";
import type { FormulaEngine, SheetCellRange } from "../calculation/engine";
import { addressOf, MAX_COLUMNS, MAX_ROWS, positionOf } from "./address";
import { WorkbookError } from "./errors";
import type { SavedSheet } from "./file";

export const MAX_BATCH_OPERATIONS = 256;
const MAX_BATCH_CELLS = 10_000;
const MAX_CELL_CONTENTS = 32_767;
const MAX_SHEET_COUNT = 64;
const MAX_SHEET_NAME = 31;
const INVALID_SHEET_CHARS = /['[\]:*?/\\]/;

const setCellSchema = z.strictObject({
  cell: z.string().min(1),
  contents: z.string().max(MAX_CELL_CONTENTS),
  kind: z.literal("set-cell"),
  sheet: z.string().min(1),
});

const enterCellSchema = z.strictObject({
  cell: z.string().min(1),
  contents: z.string().max(MAX_CELL_CONTENTS),
  kind: z.literal("enter"),
  sheet: z.string().min(1),
});

const setRangeSchema = z.strictObject({
  kind: z.literal("set-range"),
  rows: z.array(z.array(z.string().max(MAX_CELL_CONTENTS)).min(1)).min(1),
  sheet: z.string().min(1),
  start: z.string().min(1),
});

const fillSchema = z.strictObject({
  from: z.string().min(1),
  kind: z.literal("fill"),
  sheet: z.string().min(1),
  to: z.string().min(1),
});

const addSheetSchema = z.strictObject({
  kind: z.literal("add-sheet"),
  name: z.string().min(1),
});

const renameSheetSchema = z.strictObject({
  kind: z.literal("rename-sheet"),
  sheet: z.string().min(1),
  to: z.string().min(1),
});

const removeSheetSchema = z.strictObject({
  kind: z.literal("remove-sheet"),
  sheet: z.string().min(1),
});

const reorderSheetsSchema = z.strictObject({
  kind: z.literal("reorder-sheets"),
  names: z.array(z.string().min(1)).min(1),
});

export const workbookOperationSchema = z.discriminatedUnion("kind", [
  setCellSchema,
  enterCellSchema,
  setRangeSchema,
  fillSchema,
  addSheetSchema,
  renameSheetSchema,
  removeSheetSchema,
  reorderSheetsSchema,
]);

export type WorkbookOperation = z.infer<typeof workbookOperationSchema>;

interface MutableSheet {
  cells: Record<string, string>;
  name: string;
}

export function parseCellRange(range: string): SheetCellRange {
  const parts = range.split(":");
  if (parts.length > 2) {
    throw new WorkbookError(`"${range}" is not a valid A1 cell or range`, {
      code: "invalid-address",
    });
  }
  const first = positionOf(parts[0] ?? "");
  const second = parts[1] === undefined ? first : positionOf(parts[1]);
  return {
    end: {
      column: Math.max(first.column, second.column),
      row: Math.max(first.row, second.row),
    },
    start: {
      column: Math.min(first.column, second.column),
      row: Math.min(first.row, second.row),
    },
  };
}

function findSheet(sheets: MutableSheet[], name: string): MutableSheet {
  const sheet = sheets.find((item) => item.name === name);
  if (!sheet) {
    throw new WorkbookError(`There is no sheet named "${name}"`, {
      code: "unknown-sheet",
    });
  }
  return sheet;
}

function validateSheetName(name: string): void {
  if (
    !name ||
    name.length > MAX_SHEET_NAME ||
    name !== name.trim() ||
    INVALID_SHEET_CHARS.test(name)
  ) {
    throw new WorkbookError(
      "Use a sheet name of 1 to 31 characters without surrounding spaces or ' [ ] : * ? / \\",
      { code: "invalid-sheet-name" }
    );
  }
}

function writeCell(
  sheet: MutableSheet,
  cell: string,
  contents: string,
  budget: { cells: number }
): void {
  positionOf(cell);
  if (contents.length > MAX_CELL_CONTENTS) {
    throw new WorkbookError("A cell holds at most 32767 characters", {
      code: "contents-too-long",
    });
  }
  budget.cells += 1;
  if (budget.cells > MAX_BATCH_CELLS) {
    throw new WorkbookError(
      `A proposal can write at most ${String(MAX_BATCH_CELLS)} cells`,
      { code: "batch-too-large" }
    );
  }
  if (contents === "") {
    delete sheet.cells[cell];
  } else {
    sheet.cells[cell] = contents;
  }
}

function applySetRange(
  sheets: MutableSheet[],
  op: z.infer<typeof setRangeSchema>,
  budget: { cells: number }
): void {
  const sheet = findSheet(sheets, op.sheet);
  const origin = positionOf(op.start);
  const width = op.rows[0]?.length ?? 0;
  if (width === 0) {
    throw new WorkbookError("Range rows cannot be empty", {
      code: "invalid-operation",
    });
  }
  if (
    origin.row + op.rows.length > MAX_ROWS ||
    origin.column + width > MAX_COLUMNS
  ) {
    throw new WorkbookError("Range exceeds workbook bounds", {
      code: "invalid-address",
    });
  }
  for (let rowOffset = 0; rowOffset < op.rows.length; rowOffset += 1) {
    const row = op.rows[rowOffset];
    if (!row || row.length !== width) {
      throw new WorkbookError("Range rows must form a rectangle", {
        code: "invalid-operation",
      });
    }
    for (let colOffset = 0; colOffset < width; colOffset += 1) {
      const cell = addressOf({
        column: origin.column + colOffset,
        row: origin.row + rowOffset,
      });
      writeCell(sheet, cell, row[colOffset] ?? "", budget);
    }
  }
}

function applyFill(
  sheets: MutableSheet[],
  op: z.infer<typeof fillSchema>,
  engine: FormulaEngine,
  budget: { cells: number }
): void {
  const sheet = findSheet(sheets, op.sheet);
  const from = parseCellRange(op.from);
  const to = parseCellRange(op.to);
  const count =
    (to.end.row - to.start.row + 1) * (to.end.column - to.start.column + 1);
  if (budget.cells + count > MAX_BATCH_CELLS) {
    throw new WorkbookError(
      `A proposal can write at most ${String(MAX_BATCH_CELLS)} cells`,
      { code: "batch-too-large" }
    );
  }
  const writes = engine.fillRange(sheets, op.sheet, from, to);
  for (const write of writes) {
    writeCell(sheet, write.cell, write.contents, budget);
  }
}

function applyRenameSheet(
  sheets: MutableSheet[],
  sheetName: string,
  to: string,
  engine: FormulaEngine
): void {
  const target = findSheet(sheets, sheetName);
  if (to === sheetName) {
    return;
  }
  validateSheetName(to);
  const collision = sheets.some(
    (item) => item !== target && item.name.toLowerCase() === to.toLowerCase()
  );
  if (collision) {
    throw new WorkbookError(`There is already a sheet named "${to}"`, {
      code: "duplicate-sheet-name",
    });
  }
  const rewrites = engine.renameSheetReferences(sheets, sheetName, to);
  target.name = to;
  for (const { reference, contents } of rewrites) {
    const owner = sheets.find((item) => item.name === reference.sheet);
    if (owner) {
      owner.cells[reference.cell] = contents;
    }
  }
}

function applyReorderSheets(
  sheets: MutableSheet[],
  names: readonly string[]
): MutableSheet[] {
  if (names.length !== sheets.length) {
    throw new WorkbookError(
      "Reorder must list every existing sheet exactly once",
      { code: "invalid-operation" }
    );
  }
  const byName = new Map(sheets.map((sheet) => [sheet.name, sheet]));
  const seen = new Set<string>();
  const ordered: MutableSheet[] = [];
  for (const name of names) {
    const found = byName.get(name);
    if (!found || seen.has(name)) {
      throw new WorkbookError(
        `Reorder must be an exact permutation of existing sheets (invalid "${name}")`,
        { code: "invalid-operation" }
      );
    }
    seen.add(name);
    ordered.push(found);
  }
  return ordered;
}

export function applyOperationsToSheets(
  sheets: readonly SavedSheet[],
  operations: readonly WorkbookOperation[],
  engine: FormulaEngine
): readonly SavedSheet[] {
  if (operations.length > MAX_BATCH_OPERATIONS) {
    throw new WorkbookError(
      `A proposal can contain at most ${String(MAX_BATCH_OPERATIONS)} operations`,
      { code: "batch-too-large" }
    );
  }
  let current: MutableSheet[] = sheets.map((sheet) => ({
    cells: { ...sheet.cells },
    name: sheet.name,
  }));
  const budget = { cells: 0 };

  for (const op of operations) {
    switch (op.kind) {
      case "set-cell":
      case "enter":
        writeCell(findSheet(current, op.sheet), op.cell, op.contents, budget);
        break;
      case "set-range":
        applySetRange(current, op, budget);
        break;
      case "fill":
        applyFill(current, op, engine, budget);
        break;
      case "add-sheet": {
        validateSheetName(op.name);
        if (current.length >= MAX_SHEET_COUNT) {
          throw new WorkbookError("A workbook holds at most 64 sheets", {
            code: "too-many-sheets",
          });
        }
        if (
          current.some(
            (item) => item.name.toLowerCase() === op.name.toLowerCase()
          )
        ) {
          throw new WorkbookError(
            `There is already a sheet named "${op.name}"`,
            { code: "duplicate-sheet-name" }
          );
        }
        current.push({ cells: {}, name: op.name });
        break;
      }
      case "rename-sheet":
        applyRenameSheet(current, op.sheet, op.to, engine);
        break;
      case "remove-sheet":
        findSheet(current, op.sheet);
        if (current.length === 1) {
          throw new WorkbookError("A workbook keeps at least one sheet", {
            code: "last-sheet",
          });
        }
        current = current.filter((item) => item.name !== op.sheet);
        break;
      case "reorder-sheets":
        current = applyReorderSheets(current, op.names);
        break;
      default:
        break;
    }
  }
  return current;
}
