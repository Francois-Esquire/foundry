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
  readonly editableBlockIds: ReadonlySet<string> | null;
  readonly kind: "sweeping";
  readonly prompt: string;
  readonly scopeLabel: string;
  readonly system: string;
  readonly truncatedToOutline: boolean;
}

const OUTLINE_MAX_CHARS = 12_000;
const OUTLINE_WINDOW_BUDGET = 30_000;
const SURROUNDING_BLOCKS = 2;
const REFERENCES_HEADER =
  "\n\nReference Markdown artifacts (read-only context):\n\n";
const REFERENCE_TRUNCATION_NOTICE =
  "\n[Reference truncated to fit host prompt limit]";
const BLOCK_TRUNCATION_NOTICE = "\n[Block truncated to fit host prompt limit]";
const MIN_REFERENCE_BODY_CHARS = 16;

function formatBlock(block: MarkdownBlock): string {
  return `[${block.id}]\n${block.text}\n[/${block.id}]`;
}

function formatBlockWithinBudget(
  block: MarkdownBlock,
  budgetChars: number
): { readonly formatted: string; readonly truncated: boolean } {
  const full = formatBlock(block);
  if (full.length <= budgetChars) {
    return { formatted: full, truncated: false };
  }
  const wrapperLen = `[${block.id}]\n\n[/${block.id}]`.length;
  const maxBody = Math.max(
    0,
    budgetChars - wrapperLen - BLOCK_TRUNCATION_NOTICE.length
  );
  const clamped = `[${block.id}]\n${block.text.slice(0, maxBody)}${BLOCK_TRUNCATION_NOTICE}\n[/${block.id}]`;
  return {
    formatted:
      clamped.length <= budgetChars ? clamped : clamped.slice(0, budgetChars),
    truncated: true,
  };
}

function formatReferences(
  references: readonly LoadedReference[],
  budgetChars: number
): string {
  if (references.length === 0) {
    return "";
  }
  let remaining = budgetChars - REFERENCES_HEADER.length;
  if (remaining <= 0) {
    return "";
  }
  const sections: string[] = [];
  for (const ref of references) {
    const separatorLen = sections.length > 0 ? 2 : 0;
    const header = `### Reference: ${ref.name}\n`;
    const availableForBody = remaining - separatorLen - header.length;
    if (availableForBody <= 0) {
      break;
    }
    let body: string;
    if (ref.text.length <= availableForBody) {
      body = ref.text;
    } else {
      const maxTruncatedBody =
        availableForBody - REFERENCE_TRUNCATION_NOTICE.length;
      if (maxTruncatedBody < MIN_REFERENCE_BODY_CHARS) {
        break;
      }
      body = `${ref.text.slice(0, maxTruncatedBody)}${REFERENCE_TRUNCATION_NOTICE}`;
    }
    const section = `${header}${body}`;
    sections.push(section);
    remaining -= separatorLen + section.length;
  }
  return sections.length > 0
    ? `${REFERENCES_HEADER}${sections.join("\n\n")}`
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

interface SelectedWindow {
  readonly editableBlockIds: ReadonlySet<string>;
  readonly firstId: string;
  readonly formatted: string;
  readonly lastId: string;
}

function expandWindowRange(
  blocks: readonly MarkdownBlock[],
  initialLo: number,
  initialHi: number,
  initialUsed: number,
  budget: number
): { readonly hi: number; readonly lo: number } {
  let lo = initialLo;
  let hi = initialHi;
  let used = initialUsed;

  while (lo > 0 || hi < blocks.length - 1) {
    let grew = false;
    if (hi < blocks.length - 1) {
      const size = formatBlock(blocks[hi + 1] as MarkdownBlock).length + 2;
      if (used + size <= budget) {
        hi += 1;
        used += size;
        grew = true;
      }
    }
    if (lo > 0) {
      const size = formatBlock(blocks[lo - 1] as MarkdownBlock).length + 2;
      if (used + size <= budget) {
        lo -= 1;
        used += size;
        grew = true;
      }
    }
    if (!grew) {
      break;
    }
  }
  return { hi, lo };
}

function selectWindowBlocks(
  blocks: readonly MarkdownBlock[],
  selection: TextSelection,
  budgetChars: number
): SelectedWindow {
  const budget = Math.max(0, budgetChars);
  const covered = findCoveringBlockIndices(
    blocks,
    selection.start,
    selection.end
  );
  const center = covered ? covered.startIndex : 0;
  const anchor = blocks[center] as MarkdownBlock;
  const anchorFull = formatBlock(anchor);

  if (anchorFull.length > budget) {
    const clamped = formatBlockWithinBudget(anchor, budget);
    return {
      editableBlockIds: new Set<string>(),
      firstId: anchor.id,
      formatted: clamped.formatted,
      lastId: anchor.id,
    };
  }

  let hi = center;
  let used = anchorFull.length;
  const targetHi = covered ? covered.endIndex : center;

  while (hi < targetHi) {
    const size = formatBlock(blocks[hi + 1] as MarkdownBlock).length + 2;
    if (used + size > budget) {
      break;
    }
    hi += 1;
    used += size;
  }

  const expanded = expandWindowRange(blocks, center, hi, used, budget);
  const chosen = blocks.slice(expanded.lo, expanded.hi + 1);
  return {
    editableBlockIds: new Set(chosen.map((block) => block.id)),
    firstId: chosen[0]?.id ?? anchor.id,
    formatted: chosen.map(formatBlock).join("\n\n"),
    lastId: chosen.at(-1)?.id ?? anchor.id,
  };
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
  let editableBlockIds: ReadonlySet<string> | null = null;
  if (blocks.length === 0) {
    documentBody =
      '(Empty document — use {"op":"insert","after":"start","text":"..."} to add content.)';
  } else if (truncatedToOutline) {
    const promptPrefixLen = `Instruction:\n${instruction}\n\nDocument:\n`
      .length;
    const framingReserve = 512;
    const availableForDoc = Math.max(
      0,
      MAX_HOST_PROMPT_CHARS - promptPrefixLen - framingReserve
    );
    const outlineBudget = Math.min(
      OUTLINE_MAX_CHARS,
      Math.floor(availableForDoc * 0.3)
    );
    const outline = documentOutline(blocks, outlineBudget);
    const windowBudget = Math.min(
      OUTLINE_WINDOW_BUDGET,
      Math.max(0, availableForDoc - outline.length)
    );
    const window = selectWindowBlocks(blocks, selection, windowBudget);
    ({ editableBlockIds } = window);
    const scopeLine =
      window.editableBlockIds.size > 0
        ? `Only blocks ${window.firstId}..${window.lastId} are included in full below; all other blocks appear only in the outline. Edit only the full blocks shown below or create a companion artifact.`
        : `Block ${window.firstId} was truncated to fit the host prompt limit; no blocks are included in full. Answer in plain text or create a companion artifact.`;
    documentBody = [
      `SCOPE NOTICE: This document (${String(text.length)} chars) exceeds the full-document prompt limit (${String(MAX_FULL_DOC_CHARS)} chars).`,
      scopeLine,
      "",
      "Document outline:",
      outline,
      "",
      `Included full blocks (${window.firstId}..${window.lastId}):`,
      window.formatted,
    ].join("\n");
  } else {
    documentBody = blocks.map(formatBlock).join("\n\n");
  }

  const corePrompt = `Instruction:\n${instruction}\n\nDocument:\n${documentBody}`;
  const prompt = attachReferencesWithinLimit(corePrompt, references);

  return {
    editableBlockIds,
    kind: "sweeping",
    prompt,
    scopeLabel: truncatedToOutline
      ? "Document outline + section"
      : "Whole document",
    system,
    truncatedToOutline,
  };
}
