import type { CellReference } from "../workbook/address";
import type { CellValue } from "../workbook/value";

export interface AuditableWorkbook {
  cells(sheet: string): Readonly<Record<string, string>>;
  readonly sheets: readonly string[];
  value(reference: CellReference): CellValue;
}

export interface FormulaErrorEntry {
  readonly cell: string;
  readonly contents: string;
  readonly error: string;
  readonly message: string;
  readonly sheet: string;
}

export interface WorkbookErrorAudit {
  readonly byCode: Readonly<Record<string, number>>;
  readonly errors: readonly FormulaErrorEntry[];
  readonly totalErrors: number;
}

export function auditWorkbookErrors(
  workbook: AuditableWorkbook
): WorkbookErrorAudit {
  const errors: FormulaErrorEntry[] = [];
  const byCode: Record<string, number> = {};

  for (const sheet of workbook.sheets) {
    for (const [cell, contents] of Object.entries(workbook.cells(sheet))) {
      const calculated = workbook.value({ cell, sheet });
      if (calculated.kind !== "error") {
        continue;
      }
      errors.push({
        cell,
        contents,
        error: calculated.value,
        message: calculated.message,
        sheet,
      });
      byCode[calculated.value] = (byCode[calculated.value] ?? 0) + 1;
    }
  }

  return {
    byCode,
    errors,
    totalErrors: errors.length,
  };
}

export function formatErrorAudit(audit: WorkbookErrorAudit): string {
  if (audit.totalErrors === 0) {
    return "No formula errors detected.";
  }
  const lines = audit.errors.map(
    (entry) =>
      `- ${entry.sheet}!${entry.cell}: ${entry.error} (${entry.message || "formula error"}) for \`${entry.contents}\``
  );
  return `Detected ${String(audit.totalErrors)} formula error${audit.totalErrors === 1 ? "" : "s"}:\n${lines.join("\n")}`;
}
