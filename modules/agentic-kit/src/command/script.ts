import { z } from "zod";

export const companionArtifactDraftSchema = z.strictObject({
  content: z.string(),
  mime: z.string().trim().min(1).max(160),
  name: z.string().trim().min(1).max(200),
});

export type CompanionArtifactDraft = z.infer<
  typeof companionArtifactDraftSchema
>;

export interface RejectedScriptLine {
  readonly line: number;
  readonly raw: string;
  readonly reason: string;
}

export type ParsedEditScript<TEdit> =
  | {
      readonly kind: "invalid-fence";
      readonly rejectedLines: readonly RejectedScriptLine[];
    }
  | {
      readonly edits: readonly TEdit[];
      readonly kind: "script";
      readonly narration: readonly string[];
      readonly rejectedLines: readonly RejectedScriptLine[];
    };

const LINE_SPLIT = /\r?\n/;
const FENCE_LINE = /^[ \t]*```/;
const OPEN_FENCE_JSON = /^[ \t]*```(?:json)?[ \t]*$/i;
const CLOSE_FENCE = /^[ \t]*```[ \t]*$/;

function invalidFence<TEdit>(
  line: number,
  raw: string,
  reason: string
): ParsedEditScript<TEdit> {
  return {
    kind: "invalid-fence",
    rejectedLines: [{ line, raw, reason }],
  };
}

function formatIssue(error: z.ZodError): string {
  const [first] = error.issues;
  if (!first) {
    return "Schema validation failed";
  }
  const path = first.path.length > 0 ? `${first.path.join(".")}: ` : "";
  return `${path}${first.message}`;
}

function validateItem<TEdit>(
  value: unknown,
  editSchema: z.ZodType<TEdit>,
  line: number,
  raw: string,
  edits: TEdit[],
  rejectedLines: RejectedScriptLine[]
): void {
  const parsed = editSchema.safeParse(value);
  if (parsed.success) {
    edits.push(parsed.data);
  } else {
    rejectedLines.push({
      line,
      raw,
      reason: formatIssue(parsed.error),
    });
  }
}

function collectSurroundingNarration(
  lines: readonly string[],
  openIndex: number,
  closeIndex: number
): string[] {
  const narration: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (index >= openIndex && index <= closeIndex) {
      continue;
    }
    const line = (lines[index] ?? "").trim();
    if (line.length > 0) {
      narration.push(line);
    }
  }
  return narration;
}

function parseFencedBlock<TEdit>(
  lines: readonly string[],
  fenceIndices: readonly number[],
  editSchema: z.ZodType<TEdit>
): ParsedEditScript<TEdit> {
  const openIndex = fenceIndices[0] ?? 0;
  const openLine = lines[openIndex] ?? "";
  if (fenceIndices.length !== 2) {
    return invalidFence(
      openIndex + 1,
      openLine.trim(),
      fenceIndices.length === 1
        ? "Unclosed or malformed fenced JSON block"
        : "Multiple fenced blocks are not supported"
    );
  }

  const closeIndex = fenceIndices[1] ?? openIndex;
  const closeLine = lines[closeIndex] ?? "";
  if (!(OPEN_FENCE_JSON.test(openLine) && CLOSE_FENCE.test(closeLine))) {
    return invalidFence(
      openIndex + 1,
      openLine.trim(),
      "Unclosed or malformed fenced JSON block"
    );
  }

  const inner = lines.slice(openIndex + 1, closeIndex).join("\n");
  let decoded: unknown;
  try {
    decoded = JSON.parse(inner);
  } catch {
    return invalidFence(
      openIndex + 2,
      inner.trim(),
      "Invalid JSON inside fenced block"
    );
  }

  const edits: TEdit[] = [];
  const rejectedLines: RejectedScriptLine[] = [];
  if (Array.isArray(decoded)) {
    for (let index = 0; index < decoded.length; index += 1) {
      const item = decoded[index];
      validateItem(
        item,
        editSchema,
        openIndex + 2 + index,
        JSON.stringify(item),
        edits,
        rejectedLines
      );
    }
  } else {
    validateItem(
      decoded,
      editSchema,
      openIndex + 2,
      inner.trim(),
      edits,
      rejectedLines
    );
  }

  if (rejectedLines.length > 0) {
    return {
      kind: "invalid-fence",
      rejectedLines,
    };
  }

  return {
    edits,
    kind: "script",
    narration: collectSurroundingNarration(lines, openIndex, closeIndex),
    rejectedLines: [],
  };
}

export function parseEditScript<TEdit>(
  text: string,
  editSchema: z.ZodType<TEdit>
): ParsedEditScript<TEdit> {
  if (text.trim().length === 0) {
    return {
      edits: [],
      kind: "script",
      narration: [],
      rejectedLines: [],
    };
  }

  const lines = text.split(LINE_SPLIT);
  const fenceIndices: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (FENCE_LINE.test(lines[index] ?? "")) {
      fenceIndices.push(index);
    }
  }
  if (fenceIndices.length > 0) {
    return parseFencedBlock(lines, fenceIndices, editSchema);
  }

  const edits: TEdit[] = [];
  const narration: string[] = [];
  const rejectedLines: RejectedScriptLine[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? "").trim();
    if (line.length === 0) {
      continue;
    }
    if (!line.startsWith("{")) {
      narration.push(line);
      continue;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch {
      rejectedLines.push({
        line: index + 1,
        raw: line,
        reason: "Invalid JSON",
      });
      continue;
    }
    validateItem(decoded, editSchema, index + 1, line, edits, rejectedLines);
  }

  return {
    edits,
    kind: "script",
    narration,
    rejectedLines,
  };
}

export function extractLiveNarration(text: string): readonly string[] {
  const narration: string[] = [];
  let inFence = false;
  for (const rawLine of text.split(LINE_SPLIT)) {
    const line = rawLine.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || line.length === 0 || line.startsWith("{")) {
      continue;
    }
    narration.push(line);
  }
  return narration;
}
