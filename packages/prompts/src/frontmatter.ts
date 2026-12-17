const OPENING_DELIMITER = /^(?:[ \t]*\r?\n)*---[ \t]*\r?\n/;
const CLOSING_LINE = /^---[ \t]*$/;

export interface ChunkFrontmatter {
  readonly bodyChunkIndex: number;
  readonly bodyOffsetInChunk: number;
  readonly frontmatter: string;
}

function nextLineEnd(text: string, from: number): number {
  const nl = text.indexOf("\n", from);
  return nl === -1 ? text.length : nl + 1;
}

function stripLineEnding(line: string): string {
  if (line.endsWith("\r\n")) {
    return line.slice(0, -2);
  }
  if (line.endsWith("\n")) {
    return line.slice(0, -1);
  }
  return line;
}

export function frontmatterLength(text: string): number {
  const open = OPENING_DELIMITER.exec(text);
  if (open === null) {
    return 0;
  }
  const [opener] = open;
  let pos = opener.length;
  while (pos < text.length) {
    const end = nextLineEnd(text, pos);
    if (CLOSING_LINE.test(stripLineEnding(text.slice(pos, end)))) {
      return end;
    }
    pos = end;
  }
  return 0;
}

interface ScanState {
  acc: string;
  currentLine: string;
}

function scanChunkForClose(
  chunk: string,
  startPos: number,
  isLastChunk: boolean,
  state: ScanState
): number | null {
  let pos = startPos;
  while (pos < chunk.length) {
    const nl = chunk.indexOf("\n", pos);
    const hasNewline = nl !== -1;
    const end = hasNewline ? nl + 1 : chunk.length;
    const slice = chunk.slice(pos, end);
    state.acc += slice;
    state.currentLine += slice;
    if (hasNewline || isLastChunk) {
      if (CLOSING_LINE.test(stripLineEnding(state.currentLine))) {
        return end;
      }
      state.currentLine = "";
    }
    pos = end;
  }
  return null;
}

function appendHole(state: ScanState, hole: string): void {
  state.acc += hole;
  const lastNl = hole.lastIndexOf("\n");
  state.currentLine =
    lastNl === -1 ? state.currentLine + hole : hole.slice(lastNl + 1);
}

export function frontmatterInChunks(
  chunks: readonly string[],
  formatValue?: (index: number) => string
): ChunkFrontmatter | null {
  const [first] = chunks;
  if (first === undefined) {
    return null;
  }
  const open = OPENING_DELIMITER.exec(first);
  if (open === null) {
    return null;
  }
  const [opener] = open;
  const state: ScanState = { acc: opener, currentLine: "" };

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i] ?? "";
    const isLast = i === chunks.length - 1;
    const closeOffset = scanChunkForClose(
      chunk,
      i === 0 ? opener.length : 0,
      isLast,
      state
    );
    if (closeOffset !== null) {
      return {
        bodyChunkIndex: i,
        bodyOffsetInChunk: closeOffset,
        frontmatter: state.acc,
      };
    }
    if (!isLast) {
      appendHole(state, formatValue ? formatValue(i) : "\u0000");
    }
  }

  return null;
}
