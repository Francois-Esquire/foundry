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

export interface ParsedEditScript<TEdit> {
  readonly edits: readonly TEdit[];
  readonly invalidFencedJson: boolean;
  readonly mode: "fenced-json" | "ndjson";
  readonly narration: readonly string[];
  readonly rejectedLines: readonly RejectedScriptLine[];
}

const SINGLE_FENCE_PATTERN = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i;
const LINE_SPLIT = /\r?\n/;

function invalidFenced<TEdit>(
  raw: string,
  reason: string
): ParsedEditScript<TEdit> {
  return {
    edits: [],
    invalidFencedJson: true,
    mode: "fenced-json",
    narration: [],
    rejectedLines: [{ line: 1, raw, reason }],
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

function parseFencedBlock<TEdit>(
  trimmed: string,
  editSchema: z.ZodType<TEdit>
): ParsedEditScript<TEdit> {
  const match = SINGLE_FENCE_PATTERN.exec(trimmed);
  if (!match) {
    return invalidFenced(trimmed, "Unclosed or malformed fenced JSON block");
  }
  const inner = match[1] ?? "";
  if (inner.includes("```")) {
    return invalidFenced(trimmed, "Multiple fenced blocks are not supported");
  }
  const edits: TEdit[] = [];
  const rejectedLines: RejectedScriptLine[] = [];
  let decoded: unknown;
  try {
    decoded = JSON.parse(inner);
  } catch {
    return invalidFenced(inner.trim(), "Invalid JSON inside fenced block");
  }

  if (Array.isArray(decoded)) {
    for (let index = 0; index < decoded.length; index += 1) {
      const item = decoded[index];
      validateItem(
        item,
        editSchema,
        index + 1,
        JSON.stringify(item),
        edits,
        rejectedLines
      );
    }
  } else {
    validateItem(decoded, editSchema, 1, inner.trim(), edits, rejectedLines);
  }

  if (rejectedLines.length > 0) {
    return {
      edits: [],
      invalidFencedJson: true,
      mode: "fenced-json",
      narration: [],
      rejectedLines,
    };
  }

  return {
    edits,
    invalidFencedJson: false,
    mode: "fenced-json",
    narration: [],
    rejectedLines: [],
  };
}

export function parseEditScript<TEdit>(
  text: string,
  editSchema: z.ZodType<TEdit>
): ParsedEditScript<TEdit> {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return {
      edits: [],
      invalidFencedJson: false,
      mode: "ndjson",
      narration: [],
      rejectedLines: [],
    };
  }

  if (trimmed.startsWith("```")) {
    return parseFencedBlock(trimmed, editSchema);
  }

  const edits: TEdit[] = [];
  const narration: string[] = [];
  const rejectedLines: RejectedScriptLine[] = [];
  const lines = text.split(LINE_SPLIT);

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
    invalidFencedJson: false,
    mode: "ndjson",
    narration,
    rejectedLines,
  };
}

export function extractLiveNarration(text: string): readonly string[] {
  const narration: string[] = [];
  for (const rawLine of text.split(LINE_SPLIT)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("{") || line.startsWith("```")) {
      continue;
    }
    narration.push(line);
  }
  return narration;
}
