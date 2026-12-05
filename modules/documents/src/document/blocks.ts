export interface MarkdownBlock {
  readonly end: number;
  readonly heading?: string;
  readonly id: string;
  readonly start: number;
  readonly text: string;
}

interface LineSpan {
  readonly contentEnd: number;
  readonly start: number;
  readonly text: string;
}

const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})/;
const ATX_HEADING = /^[ ]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/;
const BLANK_LINE = /^[ \t]*$/;

function scanLines(text: string): LineSpan[] {
  const lines: LineSpan[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const nl = text.indexOf("\n", cursor);
    if (nl === -1) {
      lines.push({
        contentEnd: text.length,
        start: cursor,
        text: text.slice(cursor),
      });
      break;
    }
    const contentEnd = nl > cursor && text[nl - 1] === "\r" ? nl - 1 : nl;
    lines.push({
      contentEnd,
      start: cursor,
      text: text.slice(cursor, contentEnd),
    });
    cursor = nl + 1;
  }
  return lines;
}

function isClosingFence(
  line: string,
  fenceChar: string,
  fenceLen: number
): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fenceLen) {
    return false;
  }
  for (const ch of trimmed) {
    if (ch !== fenceChar) {
      return false;
    }
  }
  return true;
}

export function parseBlocks(text: string): readonly MarkdownBlock[] {
  if (text.length === 0) {
    return [];
  }
  const lines = scanLines(text);
  const blocks: MarkdownBlock[] = [];
  let blockStart: number | null = null;
  let blockEnd = 0;
  let fenceChar: string | null = null;
  let fenceLen = 0;

  const flush = (heading?: string): void => {
    if (blockStart === null) {
      return;
    }
    const id = `b${String(blocks.length + 1)}`;
    blocks.push({
      end: blockEnd,
      ...(heading === undefined ? {} : { heading }),
      id,
      start: blockStart,
      text: text.slice(blockStart, blockEnd),
    });
    blockStart = null;
  };

  for (const line of lines) {
    if (fenceChar !== null) {
      blockEnd = line.contentEnd;
      if (isClosingFence(line.text, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
        flush();
      }
      continue;
    }

    if (BLANK_LINE.test(line.text)) {
      flush();
      continue;
    }

    const fenceMatch = FENCE_OPEN.exec(line.text);
    if (fenceMatch?.[1]) {
      flush();
      fenceChar = fenceMatch[1][0] ?? "`";
      fenceLen = fenceMatch[1].length;
      blockStart = line.start;
      blockEnd = line.contentEnd;
      continue;
    }

    const headingMatch = ATX_HEADING.exec(line.text);
    if (headingMatch?.[2]) {
      flush();
      blockStart = line.start;
      blockEnd = line.contentEnd;
      flush(headingMatch[2].trim());
      continue;
    }

    if (blockStart === null) {
      blockStart = line.start;
    }
    blockEnd = line.contentEnd;
  }

  flush();
  return blocks;
}

const MAX_OUTLINE_ENTRY_CHARS = 120;
const DEFAULT_MAX_OUTLINE_CHARS = 12_000;

function formatOutlineEntry(block: MarkdownBlock): string {
  const raw =
    block.heading === undefined
      ? (() => {
          const firstLine = block.text.split("\n")[0]?.trim() ?? "";
          const snippet =
            firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine;
          return `- ${block.id}: ${snippet}`;
        })()
      : `- ${block.id}: ${block.text}`;
  return raw.length > MAX_OUTLINE_ENTRY_CHARS
    ? `${raw.slice(0, MAX_OUTLINE_ENTRY_CHARS - 1)}…`
    : raw;
}

function finalizeOmittedOutline(
  lines: string[],
  used: number,
  limit: number,
  omitted: number
): string {
  const notice = `… (${String(omitted)} more blocks omitted)`;
  if (lines.length === 0) {
    return notice.length <= limit ? notice : notice.slice(0, limit);
  }
  if (used + 1 + notice.length <= limit) {
    lines.push(notice);
  }
  return lines.join("\n");
}

export function documentOutline(
  blocks: readonly MarkdownBlock[],
  maxChars = DEFAULT_MAX_OUTLINE_CHARS
): string {
  if (blocks.length === 0) {
    return "(empty document)";
  }
  const limit = Math.max(0, maxChars);
  if (limit === 0) {
    return "";
  }
  const lines: string[] = [];
  let used = 0;
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!block) {
      continue;
    }
    const entry = formatOutlineEntry(block);
    const sep = lines.length > 0 ? 1 : 0;
    const remainingAfter = blocks.length - index - 1;
    const omissionReserve =
      remainingAfter > 0
        ? `\n… (${String(remainingAfter)} more blocks omitted)`.length
        : 0;
    if (used + sep + entry.length + omissionReserve > limit) {
      return finalizeOmittedOutline(lines, used, limit, blocks.length - index);
    }
    lines.push(entry);
    used += sep + entry.length;
  }
  return lines.join("\n");
}

export function findCoveringBlockIndices(
  blocks: readonly MarkdownBlock[],
  start: number,
  end: number
): { readonly endIndex: number; readonly startIndex: number } | null {
  if (blocks.length === 0) {
    return null;
  }
  const effectiveEnd = Math.max(start, end);
  let startIndex = -1;
  let endIndex = -1;
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!block) {
      continue;
    }
    const intersects =
      effectiveEnd === start
        ? start >= block.start && start <= block.end
        : start < block.end && effectiveEnd > block.start;
    if (intersects) {
      if (startIndex === -1) {
        startIndex = index;
      }
      endIndex = index;
    }
  }
  if (startIndex === -1) {
    const nearest = blocks.findIndex((block) => block.start >= start);
    const fallback = nearest === -1 ? blocks.length - 1 : nearest;
    return { endIndex: fallback, startIndex: fallback };
  }
  return { endIndex, startIndex };
}
