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

export function documentOutline(blocks: readonly MarkdownBlock[]): string {
  if (blocks.length === 0) {
    return "(empty document)";
  }
  return blocks
    .map((block) => {
      if (block.heading !== undefined) {
        return `- ${block.id}: ${block.text}`;
      }
      const firstLine = block.text.split("\n")[0]?.trim() ?? "";
      const snippet =
        firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine;
      return `- ${block.id}: ${snippet}`;
    })
    .join("\n");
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
