import { auditWorkbookErrors, type FormulaErrorEntry } from "../agentic/audit";
import { positionOf } from "../workbook/address";
import type { SheetLineage } from "../workbook/operations";
import type { CellValue } from "../workbook/value";
import type { Workbook } from "../workbook/workbook";

const VISIBLE_GRID_ROWS = 100;
const VISIBLE_GRID_COLUMNS = 26;

interface CellChangePreview {
  readonly afterContents: string;
  readonly afterValue: CellValue;
  readonly beforeContents: string;
  readonly beforeValue: CellValue;
  readonly cell: string;
  readonly newError: boolean;
  readonly offGrid: boolean;
  readonly resolvedError: boolean;
  readonly sheet: string;
}

export type SheetStructureChange =
  | { readonly kind: "added"; readonly sheet: string }
  | { readonly kind: "removed"; readonly sheet: string }
  | { readonly from: string; readonly kind: "renamed"; readonly to: string }
  | {
      readonly after: readonly string[];
      readonly before: readonly string[];
      readonly kind: "reordered";
    };

export interface WorkbookProposalPreview {
  readonly cellChanges: readonly CellChangePreview[];
  readonly hasChanges: boolean;
  readonly newErrors: readonly FormulaErrorEntry[];
  readonly offGridCount: number;
  readonly resolvedErrors: readonly FormulaErrorEntry[];
  readonly structureChanges: readonly SheetStructureChange[];
  readonly totalCellsChanged: number;
  readonly totalSheetsChanged: number;
}

const EMPTY_VALUE: CellValue = { kind: "empty" };

export function formatCellValue(value: CellValue): string {
  switch (value.kind) {
    case "empty":
      return "";
    case "boolean":
      return value.value ? "TRUE" : "FALSE";
    case "number":
      return String(value.value);
    case "text":
      return value.value;
    default:
      return value.value;
  }
}

function sameCellValue(left: CellValue, right: CellValue): boolean {
  if (left.kind !== right.kind) {
    return false;
  }
  if (left.kind === "empty") {
    return true;
  }
  if (left.kind === "error" && right.kind === "error") {
    return left.value === right.value;
  }
  return "value" in left && "value" in right && left.value === right.value;
}

function trackSheetLineage(
  baseSheets: readonly string[],
  candidateSheets: readonly string[],
  lineage: SheetLineage
): {
  readonly candidateToBase: Map<string, string>;
  readonly structureChanges: SheetStructureChange[];
} {
  const candidateToBase = new Map<string, string>();
  const survivingOrigins = new Set<string>();
  const structureChanges: SheetStructureChange[] = [];

  for (const name of candidateSheets) {
    const origin = lineage.get(name) ?? null;
    if (origin === null) {
      structureChanges.push({ kind: "added", sheet: name });
      continue;
    }
    candidateToBase.set(name, origin);
    survivingOrigins.add(origin);
    if (origin !== name) {
      structureChanges.push({ from: origin, kind: "renamed", to: name });
    }
  }
  for (const name of baseSheets) {
    if (!survivingOrigins.has(name)) {
      structureChanges.push({ kind: "removed", sheet: name });
    }
  }

  const expectedOrder = baseSheets
    .filter((name) => survivingOrigins.has(name))
    .map(
      (origin) =>
        candidateSheets.find((name) => candidateToBase.get(name) === origin) ??
        origin
    );
  const actualOrder = candidateSheets.filter((name) =>
    candidateToBase.has(name)
  );
  if (expectedOrder.join("\0") !== actualOrder.join("\0")) {
    structureChanges.push({
      after: candidateSheets,
      before: baseSheets,
      kind: "reordered",
    });
  }

  return { candidateToBase, structureChanges };
}

function isOffGrid(cell: string): boolean {
  const pos = positionOf(cell);
  return pos.row >= VISIBLE_GRID_ROWS || pos.column >= VISIBLE_GRID_COLUMNS;
}

function collectSheetChanges(
  base: Workbook,
  candidate: Workbook,
  sheet: string,
  baseSheet: string | undefined
): CellChangePreview[] {
  const beforeCells = baseSheet ? base.cells(baseSheet) : {};
  const afterCells = candidate.cells(sheet);
  const sorted = [
    ...new Set([...Object.keys(beforeCells), ...Object.keys(afterCells)]),
  ].sort((a, b) => {
    const left = positionOf(a);
    const right = positionOf(b);
    return left.row - right.row || left.column - right.column;
  });

  const changes: CellChangePreview[] = [];
  for (const cell of sorted) {
    const beforeContents = beforeCells[cell] ?? "";
    const afterContents = afterCells[cell] ?? "";
    const beforeValue = baseSheet
      ? base.value({ cell, sheet: baseSheet })
      : EMPTY_VALUE;
    const afterValue = candidate.value({ cell, sheet });
    if (
      beforeContents === afterContents &&
      sameCellValue(beforeValue, afterValue)
    ) {
      continue;
    }
    changes.push({
      afterContents,
      afterValue,
      beforeContents,
      beforeValue,
      cell,
      newError: afterValue.kind === "error" && beforeValue.kind !== "error",
      offGrid: isOffGrid(cell),
      resolvedError:
        beforeValue.kind === "error" && afterValue.kind !== "error",
      sheet,
    });
  }
  return changes;
}

function diffFormulaErrors(
  base: Workbook,
  candidate: Workbook,
  candidateToBase: Map<string, string>
): {
  readonly newErrors: readonly FormulaErrorEntry[];
  readonly resolvedErrors: readonly FormulaErrorEntry[];
} {
  const beforeAudit = auditWorkbookErrors(base);
  const afterAudit = auditWorkbookErrors(candidate);
  const beforeKeys = new Set(
    beforeAudit.errors.map((e) => `${e.sheet}!${e.cell}:${e.error}`)
  );
  const afterKeys = new Set(
    afterAudit.errors.map((e) => `${e.sheet}!${e.cell}:${e.error}`)
  );
  const baseToCandidate = new Map<string, string>(
    [...candidateToBase.entries()].map(([after, before]) => [before, after])
  );
  return {
    newErrors: afterAudit.errors.filter((entry) => {
      const origin = candidateToBase.get(entry.sheet) ?? entry.sheet;
      return !beforeKeys.has(`${origin}!${entry.cell}:${entry.error}`);
    }),
    resolvedErrors: beforeAudit.errors.filter((entry) => {
      const mapped = baseToCandidate.get(entry.sheet) ?? entry.sheet;
      return !afterKeys.has(`${mapped}!${entry.cell}:${entry.error}`);
    }),
  };
}

export function buildProposalPreview(
  base: Workbook,
  candidate: Workbook,
  lineage: SheetLineage
): WorkbookProposalPreview {
  const { candidateToBase, structureChanges } = trackSheetLineage(
    base.sheets,
    candidate.sheets,
    lineage
  );

  const cellChanges: CellChangePreview[] = [];
  const touchedSheets = new Set<string>();

  for (const sheet of candidate.sheets) {
    const changes = collectSheetChanges(
      base,
      candidate,
      sheet,
      candidateToBase.get(sheet)
    );
    if (changes.length > 0) {
      touchedSheets.add(sheet);
      cellChanges.push(...changes);
    }
  }
  for (const change of structureChanges) {
    if (change.kind === "added" || change.kind === "removed") {
      touchedSheets.add(change.sheet);
    } else if (change.kind === "renamed") {
      touchedSheets.add(change.to);
    }
  }

  const { newErrors, resolvedErrors } = diffFormulaErrors(
    base,
    candidate,
    candidateToBase
  );
  const offGridCount = cellChanges.filter((item) => item.offGrid).length;

  return {
    cellChanges,
    hasChanges: cellChanges.length > 0 || structureChanges.length > 0,
    newErrors,
    offGridCount,
    resolvedErrors,
    structureChanges,
    totalCellsChanged: cellChanges.length,
    totalSheetsChanged: touchedSheets.size,
  };
}
