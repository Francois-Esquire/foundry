import type { Calculation, FormulaEngine } from "../calculation/engine";
import { type CellReference, positionOf } from "./address";
import { WorkbookError } from "./errors";
import { formatWorkbookFile, parseWorkbookFile, type SavedSheet } from "./file";
import {
  applyOperations,
  type SheetLineage,
  validateSheets,
  type WorkbookOperation,
} from "./operations";
import type { CellValue } from "./value";

// biome-ignore lint/performance/noBarrelFile: Preserves pre-existing ./workbook/workbook public constants.
export { MAX_CONTENTS_LENGTH, MAX_SHEETS } from "./operations";

export class Workbook {
  readonly #engine: FormulaEngine;
  #calculation: Calculation;
  #sheets: readonly SavedSheet[];
  #file: string;

  private constructor(sheets: readonly SavedSheet[], engine: FormulaEngine) {
    validateSheets(sheets);
    this.#file = formatWorkbookFile(sheets);
    this.#engine = engine;
    this.#sheets = sheets;
    this.#calculation = engine.calculate(sheets);
  }

  static create(engine: FormulaEngine): Workbook {
    return new Workbook([{ cells: {}, name: "Sheet1" }], engine);
  }

  static open(file: string, engine: FormulaEngine): Workbook {
    const sheets = parseWorkbookFile(file);
    try {
      return new Workbook(sheets, engine);
    } catch (error) {
      if (error instanceof WorkbookError && error.code !== "too-large") {
        throw new WorkbookError(error.message, {
          cause: error,
          code: "invalid-file",
        });
      }
      throw error;
    }
  }

  get sheets(): readonly string[] {
    return this.#sheets.map((sheet) => sheet.name);
  }

  cells(sheet: string): Readonly<Record<string, string>> {
    return { ...this.#sheet(sheet).cells };
  }

  contents(reference: CellReference): string {
    positionOf(reference.cell);
    return this.#sheet(reference.sheet).cells[reference.cell] ?? "";
  }

  value(reference: CellReference): CellValue {
    this.contents(reference);
    return this.#calculation.value(reference);
  }

  propose(operations: readonly WorkbookOperation[]): Workbook {
    return this.proposeWithLineage(operations).candidate;
  }

  proposeWithLineage(operations: readonly WorkbookOperation[]): {
    readonly candidate: Workbook;
    readonly lineage: SheetLineage;
  } {
    const { lineage, sheets } = applyOperations(
      this.#sheets,
      operations,
      this.#engine
    );
    return { candidate: new Workbook(sheets, this.#engine), lineage };
  }

  enter(reference: CellReference, contents: string): void {
    this.#apply([
      {
        cell: reference.cell,
        contents,
        kind: "set-cell",
        sheet: reference.sheet,
      },
    ]);
  }

  addSheet(name = this.#nextSheetName()): string {
    this.#apply([{ kind: "add-sheet", name }]);
    return name;
  }

  renameSheet(name: string, to: string): void {
    this.#apply([{ kind: "rename-sheet", sheet: name, to }]);
  }

  removeSheet(name: string): void {
    this.#apply([{ kind: "remove-sheet", sheet: name }]);
  }

  toFile(): string {
    return this.#file;
  }

  close(): void {
    this.#calculation.close();
  }

  #apply(operations: readonly WorkbookOperation[]): void {
    const { sheets } = applyOperations(this.#sheets, operations, this.#engine);
    const file = formatWorkbookFile(sheets);
    const calculation = this.#engine.calculate(sheets);
    const previous = this.#calculation;
    this.#sheets = sheets;
    this.#file = file;
    this.#calculation = calculation;
    previous.close();
  }

  #sheet(name: string): SavedSheet {
    const sheet = this.#sheets.find((item) => item.name === name);
    if (!sheet) {
      throw new WorkbookError(`There is no sheet named "${name}"`, {
        code: "unknown-sheet",
      });
    }
    return sheet;
  }

  #nextSheetName(): string {
    const taken = new Set(this.sheets.map((name) => name.toLowerCase()));
    for (let number = this.#sheets.length + 1; ; number += 1) {
      const name = `Sheet${String(number)}`;
      if (!taken.has(name.toLowerCase())) {
        return name;
      }
    }
  }
}
