import { formatCellValue } from "../editor/preview";
import type { WorkbookView } from "../editor/session";
import { addressOf, positionOf } from "../workbook/address";
import { WORKBOOK_MIME } from "../workbook/file";
import {
  parseCellRange,
  type SheetSelectionScope,
} from "../workbook/operations";
import { auditWorkbookErrors, formatErrorAudit } from "./audit";

export type { SheetSelectionScope } from "../workbook/operations";

const MAX_SWEEPING_WORKBOOK_CHARS = 24_000;
const MAX_REFERENCE_CHARS = 6000;

export interface SheetPromptReference {
  readonly artifactId: string;
  readonly mime: string | null;
  readonly name: string;
  readonly text: string;
}

export interface BuildSheetPromptInput {
  readonly instruction: string;
  readonly readOnly: boolean;
  readonly references: readonly SheetPromptReference[];
  readonly scope: SheetSelectionScope;
  readonly view: WorkbookView;
}

export type SheetPromptBuildResult =
  | {
      readonly ok: true;
      readonly prompt: string;
      readonly scopeLabel: string;
      readonly system: string;
      readonly transportKind: "inline" | "sweeping";
    }
  | {
      readonly code: "workbook-too-large";
      readonly limitChars: number;
      readonly message: string;
      readonly ok: false;
      readonly sizeChars: number;
    };

export function formatScopeLabel(scope: SheetSelectionScope): string {
  if (scope.kind === "workbook") {
    return "Whole workbook";
  }
  if (scope.kind === "sheet") {
    return `Sheet: ${scope.sheet}`;
  }
  return scope.start === scope.end
    ? `${scope.sheet}!${scope.start}`
    : `${scope.sheet}!${scope.start}:${scope.end}`;
}

function buildScopeRule(scope: SheetSelectionScope): string {
  const label = formatScopeLabel(scope);
  if (scope.kind === "range") {
    return `Scope constraint: ONLY edit cells within ${label}. Do NOT edit cells outside that range or modify sheets (add/rename/remove/reorder).`;
  }
  if (scope.kind === "sheet") {
    return `Scope constraint: ONLY edit sheet "${scope.sheet}". Do NOT edit other sheets, add sheets, or reorder sheets.`;
  }
  return "Scope: Whole workbook (all sheets and structural operations allowed).";
}

function buildSystemPrompt(
  readOnly: boolean,
  scope: SheetSelectionScope
): string {
  const editRules = readOnly
    ? "The workbook is READ-ONLY. Do NOT emit workbook edit operations. Respond with concise plain-text analysis lines, and optionally emit a companion Markdown report using a create line."
    : [
        "Respond with NDJSON:",
        "- Plain text lines (NOT starting with '{') are live narration for the user.",
        "- Each edit operation must be a single valid JSON object on its own line (no markdown code fences around mixed lines):",
        '  {"kind":"set-cell","sheet":"Sheet1","cell":"B2","contents":"=SUM(A1:A5)"}',
        '  {"kind":"set-range","sheet":"Sheet1","start":"A1","rows":[["Header","Value"],["A","10"]]}',
        '  {"kind":"fill","sheet":"Sheet1","from":"B2","to":"B2:B10"}',
        '  {"kind":"add-sheet","name":"Summary"}',
        '  {"kind":"rename-sheet","sheet":"Sheet1","to":"Inputs"}',
        '  {"kind":"remove-sheet","sheet":"Old"}',
        '  {"kind":"reorder-sheets","names":["Summary","Inputs"]}',
        buildScopeRule(scope),
      ].join("\n");

  return [
    "You are an expert spreadsheet assistant inside Foundry Sheets (HyperFormula engine).",
    editRules,
    "To propose a companion Markdown audit report or new workbook artifact, emit:",
    `  {"kind":"create","name":"Audit Report.md","mime":"text/markdown","content":"# Report\\n..."}`,
    `Supported companion mime types: "text/markdown" and "${WORKBOOK_MIME}".`,
    "Use valid A1 cell addresses (uppercase column letters) and standard Excel/HyperFormula formulas.",
  ].join("\n\n");
}

function formatCellLine(
  view: WorkbookView,
  sheet: string,
  cell: string,
  contents: string
): string {
  const calculated = formatCellValue(view.value({ cell, sheet }));
  return contents.startsWith("=")
    ? `${cell}: ${contents} => ${calculated}`
    : `${cell}: ${contents}`;
}

function serializeSheet(view: WorkbookView, sheet: string): string {
  const cells = view.cells(sheet);
  const addresses = Object.keys(cells).sort((a, b) => {
    const left = positionOf(a);
    const right = positionOf(b);
    return left.row - right.row || left.column - right.column;
  });
  if (addresses.length === 0) {
    return `### Sheet "${sheet}"\n(empty)`;
  }
  const lines = addresses.map((cell) =>
    formatCellLine(view, sheet, cell, cells[cell] ?? "")
  );
  return `### Sheet "${sheet}"\n${lines.join("\n")}`;
}

function serializeRangeContext(
  view: WorkbookView,
  scope: Extract<SheetSelectionScope, { readonly kind: "range" }>
): string {
  const parsed = parseCellRange(`${scope.start}:${scope.end}`);
  const lines: string[] = [
    `Sheets in workbook: ${view.sheets.join(", ")}`,
    `Active sheet: ${scope.sheet}`,
    `Selected range: ${formatScopeLabel(scope)}`,
    "",
    "Selected cells (contents => calculated value):",
  ];

  const { end, start } = parsed;
  for (let { row } = start; row <= end.row; row += 1) {
    for (let { column: col } = start; col <= end.column; col += 1) {
      const cell = addressOf({ column: col, row });
      const contents = view.contents({ cell, sheet: scope.sheet });
      const value = formatCellValue(view.value({ cell, sheet: scope.sheet }));
      lines.push(
        `${cell}: ${contents || "(empty)"}${contents.startsWith("=") ? ` => ${value}` : ""}`
      );
    }
  }

  const sheetCells = view.cells(scope.sheet);
  const contextLines: string[] = [];
  for (const [cell, contents] of Object.entries(sheetCells)) {
    const pos = positionOf(cell);
    const isHeader = pos.row === 0 || pos.column === 0;
    const isNearby =
      pos.row >= Math.max(0, parsed.start.row - 2) &&
      pos.row <= parsed.end.row + 2 &&
      pos.column >= Math.max(0, parsed.start.column - 2) &&
      pos.column <= parsed.end.column + 2;
    const insideSelection =
      pos.row >= parsed.start.row &&
      pos.row <= parsed.end.row &&
      pos.column >= parsed.start.column &&
      pos.column <= parsed.end.column;
    if ((isHeader || isNearby) && !insideSelection) {
      contextLines.push(formatCellLine(view, scope.sheet, cell, contents));
    }
  }
  if (contextLines.length > 0) {
    lines.push("", "Headers and nearby cells:", ...contextLines.slice(0, 80));
  }
  return lines.join("\n");
}

function formatReferences(references: readonly SheetPromptReference[]): string {
  if (references.length === 0) {
    return "";
  }
  const sections = references.map((ref) => {
    const clipped =
      ref.text.length > MAX_REFERENCE_CHARS
        ? `${ref.text.slice(0, MAX_REFERENCE_CHARS)}\n...[reference excerpt truncated at ${String(MAX_REFERENCE_CHARS)} chars]`
        : ref.text;
    return `#### Reference: ${ref.name} (${ref.mime ?? "unknown"})\n${clipped}`;
  });
  return `\n\n## Reference Artifacts\n${sections.join("\n\n")}`;
}

const MAX_HOST_PROMPT_CHARS = 65_536;

export function buildSheetPrompt(
  input: BuildSheetPromptInput
): SheetPromptBuildResult {
  const { instruction, readOnly, references, scope, view } = input;
  const scopeLabel = formatScopeLabel(scope);
  const auditSummary = formatErrorAudit(auditWorkbookErrors(view));
  const refsSection = formatReferences(references);
  const system = buildSystemPrompt(readOnly, scope);

  if (scope.kind === "range") {
    const context = serializeRangeContext(view, scope);
    const prompt = [
      `Instruction: ${instruction}`,
      "",
      context,
      "",
      `Formula audit:\n${auditSummary}`,
      refsSection,
    ]
      .join("\n")
      .trim();
    const totalChars = system.length + prompt.length;
    if (totalChars > MAX_HOST_PROMPT_CHARS) {
      return {
        code: "workbook-too-large",
        limitChars: MAX_HOST_PROMPT_CHARS,
        message: `Cannot run range command without truncating data (${String(totalChars)} chars exceeds ${String(MAX_HOST_PROMPT_CHARS)} char limit). Select a smaller range or remove attached references.`,
        ok: false,
        sizeChars: totalChars,
      };
    }
    return {
      ok: true,
      prompt,
      scopeLabel,
      system,
      transportKind: "inline",
    };
  }

  const targetSheets =
    scope.kind === "sheet" ? [scope.sheet] : [...view.sheets];
  const serialized = targetSheets
    .map((name) => serializeSheet(view, name))
    .join("\n\n");

  if (serialized.length > MAX_SWEEPING_WORKBOOK_CHARS) {
    const scopeWord =
      scope.kind === "workbook" ? "whole-workbook" : `sheet "${scope.sheet}"`;
    return {
      code: "workbook-too-large",
      limitChars: MAX_SWEEPING_WORKBOOK_CHARS,
      message: `Cannot run ${scopeWord} command without truncating data (${String(serialized.length)} chars exceeds ${String(MAX_SWEEPING_WORKBOOK_CHARS)} char limit). Select a smaller range${scope.kind === "workbook" ? " or switch scope to a single sheet" : ""}.`,
      ok: false,
      sizeChars: serialized.length,
    };
  }

  const prompt = [
    `Instruction: ${instruction}`,
    `Scope: ${scopeLabel}`,
    `Sheets (${String(view.sheets.length)}): ${view.sheets.join(", ")}`,
    "",
    "## Workbook Contents",
    serialized,
    "",
    "## Local Formula Error Audit",
    auditSummary,
    refsSection,
  ]
    .join("\n")
    .trim();
  const totalChars = system.length + prompt.length;
  if (totalChars > MAX_HOST_PROMPT_CHARS) {
    const scopeWord =
      scope.kind === "workbook" ? "whole-workbook" : `sheet "${scope.sheet}"`;
    return {
      code: "workbook-too-large",
      limitChars: MAX_HOST_PROMPT_CHARS,
      message: `Cannot run ${scopeWord} command without truncating data (${String(totalChars)} chars exceeds ${String(MAX_HOST_PROMPT_CHARS)} char limit). Select a smaller range or remove attached references.`,
      ok: false,
      sizeChars: totalChars,
    };
  }

  return {
    ok: true,
    prompt,
    scopeLabel,
    system,
    transportKind: "sweeping",
  };
}
