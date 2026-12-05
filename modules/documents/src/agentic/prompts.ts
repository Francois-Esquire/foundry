import {
  documentOutline,
  findCoveringBlockIndices,
  type MarkdownBlock,
  parseBlocks,
} from "../document/blocks";
import type { LoadedReference, TextSelection } from "../editor/session";

export const MAX_HOST_PROMPT_CHARS = 65_536;
export const MAX_FULL_DOC_CHARS = 48_000;

export type DocumentCommandScope = "document" | "selection";

export interface BuildDocumentPromptInput {
  readonly instruction: string;
  readonly readOnly: boolean;
  readonly references: readonly LoadedReference[];
  readonly selection: TextSelection;
  readonly text: string;
}

export interface BuiltInlinePrompt {
  readonly kind: "inline";
  readonly prompt: string;
  readonly readOnlyAnswer: boolean;
  readonly scopeLabel: string;
  readonly selection: TextSelection;
  readonly system: string;
}

export interface BuiltSweepingPrompt {
  readonly kind: "sweeping";
  readonly prompt: string;
  readonly scopeLabel: string;
  readonly system: string;
  readonly truncatedToOutline: boolean;
}

const OUTLINE_WINDOW_BUDGET = 30_000;
const SURROUNDING_BLOCKS = 2;

function formatBlock(block: MarkdownBlock): string {
  return `[${block.id}]\n${block.text}\n[/${block.id}]`;
}

function formatReferences(
  references: readonly LoadedReference[],
  budgetChars: number
): string {
  if (references.length === 0 || budgetChars <= 0) {
    return "";
  }
  const sections: string[] = [];
  let remaining = budgetChars;
  for (const ref of references) {
    const header = `### Reference: ${ref.name}\n`;
    if (remaining <= header.length + 64) {
      break;
    }
    const maxBody = remaining - header.length - 48;
    const body =
      ref.text.length <= maxBody
        ? ref.text
        : `${ref.text.slice(0, maxBody)}\n[Reference truncated to fit host prompt limit]`;
    const section = `${header}${body}`;
    sections.push(section);
    remaining -= section.length + 2;
  }
  return sections.length > 0
    ? `\n\nReference Markdown artifacts (read-only context):\n\n${sections.join("\n\n")}`
    : "";
}

function attachReferencesWithinLimit(
  corePrompt: string,
  references: readonly LoadedReference[]
): string {
  if (corePrompt.length > MAX_HOST_PROMPT_CHARS) {
    throw new Error(
      `Prompt (${String(corePrompt.length)} chars) exceeds the ${String(MAX_HOST_PROMPT_CHARS)}-character host limit. Select a smaller region or shorten the instruction.`
    );
  }
  const remaining = MAX_HOST_PROMPT_CHARS - corePrompt.length;
  const refSection = formatReferences(references, remaining);
  return `${corePrompt}${refSection}`;
}

export function buildInlinePrompt(
  input: BuildDocumentPromptInput
): BuiltInlinePrompt {
  const { instruction, readOnly, references, selection, text } = input;
  const start = Math.max(0, Math.min(selection.start, text.length));
  const end = Math.max(start, Math.min(selection.end, text.length));
  const hasSelection = end > start;
  const readOnlyAnswer = readOnly || !hasSelection;
  const selectedText = text.slice(start, end);

  const blocks = parseBlocks(text);
  const covered = findCoveringBlockIndices(blocks, start, end);
  const beforeBlocks = covered
    ? blocks.slice(
        Math.max(0, covered.startIndex - SURROUNDING_BLOCKS),
        covered.startIndex
      )
    : [];
  const afterBlocks = covered
    ? blocks.slice(
        covered.endIndex + 1,
        covered.endIndex + 1 + SURROUNDING_BLOCKS
      )
    : [];

  const system = readOnlyAnswer
    ? "You are a helpful Markdown editor assistant. Answer the user's question concisely in plain Markdown without modifying the document."
    : [
        "You are an inline Markdown editor.",
        "Return ONLY the exact replacement Markdown text for the selected span.",
        "Do not add explanations, preamble, or wrapping code fences unless the replacement itself is a fenced code block.",
      ].join(" ");

  const parts = [`Instruction:\n${instruction}`];
  if (beforeBlocks.length > 0) {
    parts.push(
      `Context before selection:\n${beforeBlocks.map((b) => b.text).join("\n\n")}`
    );
  }
  if (hasSelection) {
    parts.push(`Selected text to replace:\n${selectedText}`);
  }
  if (afterBlocks.length > 0) {
    parts.push(
      `Context after selection:\n${afterBlocks.map((b) => b.text).join("\n\n")}`
    );
  }

  const prompt = attachReferencesWithinLimit(parts.join("\n\n"), references);
  return {
    kind: "inline",
    prompt,
    readOnlyAnswer,
    scopeLabel: hasSelection
      ? `Selection (${String(selectedText.length)} chars)`
      : "Read-only answer",
    selection: { end, start },
    system,
  };
}

function selectWindowBlocks(
  blocks: readonly MarkdownBlock[],
  selection: TextSelection
): readonly MarkdownBlock[] {
  const covered = findCoveringBlockIndices(
    blocks,
    selection.start,
    selection.end
  );
  const center = covered ? covered.startIndex : 0;
  let lo = center;
  let hi = covered ? covered.endIndex : center;
  let used = 0;

  for (let i = lo; i <= hi; i += 1) {
    used += formatBlock(blocks[i] as MarkdownBlock).length + 2;
  }

  while (lo > 0 || hi < blocks.length - 1) {
    let grew = false;
    if (hi < blocks.length - 1) {
      const candidate = blocks[hi + 1] as MarkdownBlock;
      const size = formatBlock(candidate).length + 2;
      if (used + size <= OUTLINE_WINDOW_BUDGET) {
        hi += 1;
        used += size;
        grew = true;
      }
    }
    if (lo > 0) {
      const candidate = blocks[lo - 1] as MarkdownBlock;
      const size = formatBlock(candidate).length + 2;
      if (used + size <= OUTLINE_WINDOW_BUDGET) {
        lo -= 1;
        used += size;
        grew = true;
      }
    }
    if (!grew) {
      break;
    }
  }
  return blocks.slice(lo, hi + 1);
}

export function buildSweepingPrompt(
  input: BuildDocumentPromptInput
): BuiltSweepingPrompt {
  const { instruction, readOnly, references, selection, text } = input;
  const blocks = parseBlocks(text);
  const truncatedToOutline = text.length > MAX_FULL_DOC_CHARS;

  const system = readOnly
    ? [
        "You are a Markdown document analyst operating on a READ-ONLY document.",
        "Never emit replace, insert, or delete operations.",
        'Respond with concise plain-text narration lines (not starting with \'{\'), and optionally emit NDJSON lines for companion Markdown artifacts: {"op":"create","name":"Title","text":"# ..."}',
      ].join(" ")
    : [
        "You are an agentic Markdown document editor.",
        "Output NDJSON with brief plain-text narration lines (never starting with '{') followed by one strict JSON object per line.",
        'Allowed ops: {"op":"replace","block":"b1","text":"..."}, {"op":"insert","after":"b1"|"start","text":"..."}, {"op":"delete","block":"b1"}, {"op":"create","name":"Title","text":"..."}.',
        "Reference only block IDs shown in the prompt. Never emit overlapping edits on the same block.",
      ].join(" ");

  let documentBody: string;
  if (blocks.length === 0) {
    documentBody =
      '(Empty document — use {"op":"insert","after":"start","text":"..."} to add content.)';
  } else if (truncatedToOutline) {
    const windowBlocks = selectWindowBlocks(blocks, selection);
    const firstId = windowBlocks[0]?.id ?? "b1";
    const lastId = windowBlocks.at(-1)?.id ?? firstId;
    documentBody = [
      `SCOPE NOTICE: This document (${String(text.length)} chars) exceeds the full-document prompt limit (${String(MAX_FULL_DOC_CHARS)} chars).`,
      `Only blocks ${firstId}..${lastId} are included in full below; all other blocks appear only in the outline. Edit only the full blocks shown below or create a companion artifact.`,
      "",
      "Document outline:",
      documentOutline(blocks),
      "",
      `Included full blocks (${firstId}..${lastId}):`,
      windowBlocks.map(formatBlock).join("\n\n"),
    ].join("\n");
  } else {
    documentBody = blocks.map(formatBlock).join("\n\n");
  }

  const corePrompt = `Instruction:\n${instruction}\n\nDocument:\n${documentBody}`;
  const prompt = attachReferencesWithinLimit(corePrompt, references);

  return {
    kind: "sweeping",
    prompt,
    scopeLabel: truncatedToOutline
      ? "Document outline + section"
      : "Whole document",
    system,
    truncatedToOutline,
  };
}
