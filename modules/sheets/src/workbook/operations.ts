import { z } from "zod";
import type { FormulaEngine, SheetCellRange } from "../calculation/engine";
import {
  addressOf,
  type CellPosition,
  MAX_COLUMNS,
  MAX_ROWS,
  positionOf,
} from "./address";
import { WorkbookError } from "./errors";
import type { SavedSheet } from "./file";

export const MAX_BATCH_OPERATIONS = 256;
export const MAX_SHEETS = 64;
export const MAX_CONTENTS_LENGTH = 32_767;
const MAX_BATCH_CELLS = 10_000;
const MAX_SHEET_NAME_LENGTH = 31;
const INVALID_SHEET_CHARS = /['[\]:*?/\\]/;

const setCellSchema = z.strictObject({
  cell: z.string().min(1),
  contents: z.string().max(MAX_CONTENTS_LENGTH),
  kind: z.literal("set-cell"),
  sheet: z.string().min(1),
});

const enterCellSchema = z.strictObject({
  cell: z.string().min(1),
  contents: z.string().max(MAX_CONTENTS_LENGTH),
  kind: z.literal("enter"),
  sheet: z.string().min(1),
});

const setRangeSchema = z.strictObject({
  kind: z.literal("set-range"),
  rows: z.array(z.array(z.string().max(MAX_CONTENTS_LENGTH)).min(1)).min(1),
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

export const workbookOperationSchemas = [
  setCellSchema,
  enterCellSchema,
  setRangeSchema,
  fillSchema,
  addSheetSchema,
  renameSheetSchema,
  removeSheetSchema,
  reorderSheetsSchema,
] as const;

type RawWorkbookOperation = z.infer<
  z.ZodDiscriminatedUnion<typeof workbookOperationSchemas>
>;

export type WorkbookOperation = Exclude<
  RawWorkbookOperation,
  { readonly kind: "enter" }
>;

export function normalizeWorkbookOperation(
  operation: RawWorkbookOperation
): WorkbookOperation {
  if (operation.kind === "enter") {
    return {
      cell: operation.cell,
      contents: operation.contents,
      kind: "set-cell",
      sheet: operation.sheet,
    };
  }
  return operation;
}

export type SheetSelectionScope =
  | {
      readonly end: string;
      readonly kind: "range";
      readonly sheet: string;
      readonly start: string;
    }
  | { readonly kind: "sheet"; readonly sheet: string }
  | { readonly kind: "workbook" };

export interface ScopeViolation {
  readonly index: number;
  readonly operation: WorkbookOperation;
  readonly reason: string;
}

export type SheetLineage = ReadonlyMap<string, string | null>;

export interface AppliedOperationsResult {
  readonly lineage: SheetLineage;
  readonly sheets: readonly SavedSheet[];
}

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

function isPositionWithin(pos: CellPosition, bounds: SheetCellRange): boolean {
  return (
    pos.row >= bounds.start.row &&
    pos.row <= bounds.end.row &&
    pos.column >= bounds.start.column &&
    pos.column <= bounds.end.column
  );
}

function isRangeWithin(inner: SheetCellRange, bounds: SheetCellRange): boolean {
  return (
    isPositionWithin(inner.start, bounds) && isPositionWithin(inner.end, bounds)
  );
}

function errorReason(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function checkSetCellInRange(
  op: Extract<WorkbookOperation, { readonly kind: "set-cell" }>,
  sheetName: string,
  bounds: SheetCellRange,
  label: string
): string | null {
  if (op.sheet !== sheetName) {
    return `Cell edit targets sheet "${op.sheet}", outside scoped range ${label}.`;
  }
  try {
    return isPositionWithin(positionOf(op.cell), bounds)
      ? null
      : `Cell ${op.sheet}!${op.cell} is outside scoped range ${label}.`;
  } catch (error) {
    return errorReason(error, "Invalid cell address.");
  }
}

function checkSetRangeInRange(
  op: Extract<WorkbookOperation, { readonly kind: "set-range" }>,
  sheetName: string,
  bounds: SheetCellRange,
  label: string
): string | null {
  if (op.sheet !== sheetName) {
    return `Range edit targets sheet "${op.sheet}", outside scoped range ${label}.`;
  }
  try {
    const origin = positionOf(op.start);
    const maxWidth = Math.max(...op.rows.map((row) => row.length));
    const end: CellPosition = {
      column: origin.column + maxWidth - 1,
      row: origin.row + op.rows.length - 1,
    };
    return isRangeWithin({ end, start: origin }, bounds)
      ? null
      : `Range starting at ${op.sheet}!${op.start} extends outside scoped range ${label}.`;
  } catch (error) {
    return errorReason(error, "Invalid range start.");
  }
}

function checkFillInRange(
  op: Extract<WorkbookOperation, { readonly kind: "fill" }>,
  sheetName: string,
  bounds: SheetCellRange,
  label: string
): string | null {
  if (op.sheet !== sheetName) {
    return `Fill targets sheet "${op.sheet}", outside scoped range ${label}.`;
  }
  try {
    return isRangeWithin(parseCellRange(op.to), bounds)
      ? null
      : `Fill target ${op.sheet}!${op.to} extends outside scoped range ${label}.`;
  } catch (error) {
    return errorReason(error, "Invalid fill range.");
  }
}

function checkRangeOperation(
  op: WorkbookOperation,
  sheetName: string,
  bounds: SheetCellRange,
  label: string
): string | null {
  switch (op.kind) {
    case "set-cell":
      return checkSetCellInRange(op, sheetName, bounds, label);
    case "set-range":
      return checkSetRangeInRange(op, sheetName, bounds, label);
    case "fill":
      return checkFillInRange(op, sheetName, bounds, label);
    default:
      return `Operation "${op.kind}" is not allowed when scoped to range ${label}.`;
  }
}

function checkSheetOperation(
  operation: WorkbookOperation,
  activeSheet: string,
  scopedSheet: string
): { readonly nextSheet: string; readonly reason: string | null } {
  switch (operation.kind) {
    case "set-cell":
    case "set-range":
    case "fill":
      return {
        nextSheet: activeSheet,
        reason:
          operation.sheet === activeSheet
            ? null
            : `Operation "${operation.kind}" targets sheet "${operation.sheet}", outside scoped sheet "${scopedSheet}".`,
      };
    case "rename-sheet":
      return operation.sheet === activeSheet
        ? { nextSheet: operation.to, reason: null }
        : {
            nextSheet: activeSheet,
            reason: `Cannot rename sheet "${operation.sheet}" when scoped to sheet "${scopedSheet}".`,
          };
    case "remove-sheet":
      return {
        nextSheet: activeSheet,
        reason:
          operation.sheet === activeSheet
            ? null
            : `Cannot remove sheet "${operation.sheet}" when scoped to sheet "${scopedSheet}".`,
      };
    case "add-sheet":
      return {
        nextSheet: activeSheet,
        reason: `Cannot add sheet "${operation.name}" when scoped to sheet "${scopedSheet}".`,
      };
    default:
      return {
        nextSheet: activeSheet,
        reason: `Cannot reorder sheets when scoped to sheet "${scopedSheet}".`,
      };
  }
}

export function validateOperationsScope(
  operations: readonly WorkbookOperation[],
  scope: SheetSelectionScope
): readonly ScopeViolation[] {
  if (scope.kind === "workbook") {
    return [];
  }

  const violations: ScopeViolation[] = [];

  if (scope.kind === "range") {
    const bounds = parseCellRange(`${scope.start}:${scope.end}`);
    const label =
      scope.start === scope.end
        ? `${scope.sheet}!${scope.start}`
        : `${scope.sheet}!${scope.start}:${scope.end}`;
    for (const [index, operation] of operations.entries()) {
      const reason = checkRangeOperation(operation, scope.sheet, bounds, label);
      if (reason) {
        violations.push({ index, operation, reason });
      }
    }
    return violations;
  }

  let activeSheet = scope.sheet;
  for (const [index, operation] of operations.entries()) {
    const check = checkSheetOperation(operation, activeSheet, scope.sheet);
    activeSheet = check.nextSheet;
    if (check.reason) {
      violations.push({ index, operation, reason: check.reason });
    }
  }
  return violations;
}

function validateSheetName(name: string): void {
  if (
    !name ||
    name.length > MAX_SHEET_NAME_LENGTH ||
    name !== name.trim() ||
    INVALID_SHEET_CHARS.test(name)
  ) {
    throw new WorkbookError(
      "Use a sheet name of 1 to 31 characters without surrounding spaces or ' [ ] : * ? / \\",
      { code: "invalid-sheet-name" }
    );
  }
}

export function validateSheets(sheets: readonly SavedSheet[]): void {
  if (sheets.length > MAX_SHEETS) {
    throw new WorkbookError("A workbook holds at most 64 sheets", {
      code: "too-many-sheets",
    });
  }
  const names = new Set<string>();
  for (const { name, cells } of sheets) {
    validateSheetName(name);
    const lower = name.toLowerCase();
    if (names.has(lower)) {
      throw new WorkbookError(`There is already a sheet named "${name}"`, {
        code: "duplicate-sheet-name",
      });
    }
    names.add(lower);
    for (const [cell, contents] of Object.entries(cells)) {
      positionOf(cell);
      if (contents.length > MAX_CONTENTS_LENGTH) {
        throw new WorkbookError("A cell holds at most 32767 characters", {
          code: "contents-too-long",
        });
      }
    }
  }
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

function writeCell(
  sheet: MutableSheet,
  cell: string,
  contents: string,
  budget: { cells: number }
): void {
  positionOf(cell);
  if (contents.length > MAX_CONTENTS_LENGTH) {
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
  lineage: Map<string, string | null>,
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
  const origin = lineage.get(sheetName) ?? null;
  lineage.delete(sheetName);
  lineage.set(to, origin);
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

export function applyOperations(
  sheets: readonly SavedSheet[],
  operations: readonly WorkbookOperation[],
  engine: FormulaEngine
): AppliedOperationsResult {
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
  const lineage = new Map<string, string | null>(
    sheets.map((sheet) => [sheet.name, sheet.name])
  );
  const budget = { cells: 0 };

  for (const op of operations) {
    switch (op.kind) {
      case "set-cell":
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
        if (current.length >= MAX_SHEETS) {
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
        lineage.set(op.name, null);
        break;
      }
      case "rename-sheet":
        applyRenameSheet(current, lineage, op.sheet, op.to, engine);
        break;
      case "remove-sheet":
        findSheet(current, op.sheet);
        if (current.length === 1) {
          throw new WorkbookError("A workbook keeps at least one sheet", {
            code: "last-sheet",
          });
        }
        current = current.filter((item) => item.name !== op.sheet);
        lineage.delete(op.sheet);
        break;
      case "reorder-sheets":
        current = applyReorderSheets(current, op.names);
        break;
      default:
        break;
    }
  }
  return { lineage, sheets: current };
}
