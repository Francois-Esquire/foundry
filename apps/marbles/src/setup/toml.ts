const TRAILING_COMMENT = /#.*$/;

interface ParsedHeader {
  readonly array: boolean;
  readonly segments: readonly string[];
}

function unescapeBasicString(raw: string): string {
  return raw
    .replaceAll('\\"', '"')
    .replaceAll("\\\\", "\\")
    .replaceAll("\\n", "\n")
    .replaceAll("\\t", "\t");
}

function skipWhitespace(input: string, start: number): number {
  let index = start;
  while (
    index < input.length &&
    (input[index] === " " || input[index] === "\t")
  ) {
    index += 1;
  }
  return index;
}

function readBasicSegment(
  input: string,
  start: number
): { readonly next: number; readonly value: string } | undefined {
  let index = start + 1;
  let raw = "";
  while (index < input.length && input[index] !== '"') {
    if (input[index] === "\\" && index + 1 < input.length) {
      raw += input.slice(index, index + 2);
      index += 2;
    } else {
      raw += input[index];
      index += 1;
    }
  }
  if (index >= input.length || input[index] !== '"') {
    return undefined;
  }
  return { next: index + 1, value: unescapeBasicString(raw) };
}

function readLiteralSegment(
  input: string,
  start: number
): { readonly next: number; readonly value: string } | undefined {
  const end = input.indexOf("'", start + 1);
  if (end === -1) {
    return undefined;
  }
  return { next: end + 1, value: input.slice(start + 1, end) };
}

function readBareSegment(
  input: string,
  start: number
): { readonly next: number; readonly value: string } | undefined {
  let index = start;
  while (
    index < input.length &&
    input[index] !== "." &&
    input[index] !== " " &&
    input[index] !== "\t"
  ) {
    index += 1;
  }
  if (index === start) {
    return undefined;
  }
  return { next: index, value: input.slice(start, index) };
}

function readSegment(
  input: string,
  index: number
): { readonly next: number; readonly value: string } | undefined {
  const char = input[index];
  if (char === '"') {
    return readBasicSegment(input, index);
  }
  if (char === "'") {
    return readLiteralSegment(input, index);
  }
  return readBareSegment(input, index);
}

function parseKeySegments(input: string): readonly string[] | undefined {
  const segments: string[] = [];
  const { length } = input;
  let index = 0;

  while (index < length) {
    index = skipWhitespace(input, index);
    if (index >= length) {
      break;
    }
    const read = readSegment(input, index);
    if (read === undefined) {
      return undefined;
    }
    segments.push(read.value);
    index = skipWhitespace(input, read.next);
    if (index < length) {
      if (input[index] !== ".") {
        return undefined;
      }
      index += 1;
    }
  }
  return segments.length > 0 ? segments : undefined;
}

function stripCommentOutsideQuotes(line: string): string {
  let inBasic = false;
  let inLiteral = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (inBasic) {
      if (char === "\\") {
        index += 1;
      } else if (char === '"') {
        inBasic = false;
      }
      continue;
    }
    if (inLiteral) {
      if (char === "'") {
        inLiteral = false;
      }
      continue;
    }
    if (char === '"') {
      inBasic = true;
    } else if (char === "'") {
      inLiteral = true;
    } else if (char === "#") {
      return line.slice(0, index);
    }
  }
  return line;
}

function parseHeaderLine(line: string): ParsedHeader | undefined {
  const trimmed = stripCommentOutsideQuotes(line).trim();
  if (!trimmed.startsWith("[")) {
    return undefined;
  }
  if (trimmed.startsWith("[[") && trimmed.endsWith("]]")) {
    const segments = parseKeySegments(trimmed.slice(2, -2).trim());
    return segments ? { array: true, segments } : undefined;
  }
  if (!trimmed.endsWith("]")) {
    return undefined;
  }
  const segments = parseKeySegments(trimmed.slice(1, -1).trim());
  return segments ? { array: false, segments } : undefined;
}

function parseAssignmentKey(line: string): readonly string[] | undefined {
  const stripped = stripCommentOutsideQuotes(line);
  let inBasic = false;
  let inLiteral = false;
  for (let index = 0; index < stripped.length; index += 1) {
    const char = stripped[index];
    if (inBasic) {
      if (char === "\\") {
        index += 1;
      } else if (char === '"') {
        inBasic = false;
      }
      continue;
    }
    if (inLiteral) {
      if (char === "'") {
        inLiteral = false;
      }
      continue;
    }
    if (char === '"') {
      inBasic = true;
    } else if (char === "'") {
      inLiteral = true;
    } else if (char === "=") {
      return parseKeySegments(stripped.slice(0, index).trim());
    }
  }
  return undefined;
}

type MultilineState = '"""' | "'''" | undefined;

function findClosingDelimiter(
  line: string,
  start: number,
  delimiter: '"""' | "'''"
): number {
  let index = start;
  while (index < line.length) {
    if (delimiter === '"""' && line[index] === "\\") {
      index += 2;
      continue;
    }
    if (line.startsWith(delimiter, index)) {
      return index + 3;
    }
    index += 1;
  }
  return -1;
}

function skipQuotedString(
  line: string,
  start: number,
  quote: '"' | "'"
): number {
  let index = start + 1;
  while (index < line.length) {
    if (quote === '"' && line[index] === "\\") {
      index += 2;
      continue;
    }
    if (line[index] === quote) {
      return index + 1;
    }
    index += 1;
  }
  return line.length;
}

function advanceOutsideMultiline(
  line: string,
  start: number
): { readonly next: number; readonly state: MultilineState } {
  let index = start;
  while (index < line.length) {
    const char = line[index];
    if (char === "#") {
      return { next: line.length, state: undefined };
    }
    if (line.startsWith('"""', index)) {
      return { next: index + 3, state: '"""' };
    }
    if (line.startsWith("'''", index)) {
      return { next: index + 3, state: "'''" };
    }
    if (char === '"' || char === "'") {
      index = skipQuotedString(line, index, char);
      continue;
    }
    index += 1;
  }
  return { next: line.length, state: undefined };
}

function advanceMultilineState(
  line: string,
  state: MultilineState
): MultilineState {
  let current = state;
  let index = 0;
  while (index < line.length) {
    if (current !== undefined) {
      const closedAt = findClosingDelimiter(line, index, current);
      if (closedAt === -1) {
        return current;
      }
      current = undefined;
      index = closedAt;
      continue;
    }
    const stepped = advanceOutsideMultiline(line, index);
    current = stepped.state;
    index = stepped.next;
  }
  return current;
}

function isMarblesPath(segments: readonly string[]): boolean {
  return (
    segments.length >= 2 &&
    segments[0] === "mcp_servers" &&
    segments[1] === "marbles"
  );
}

interface ScannedLine {
  readonly assignment?: readonly string[];
  readonly header?: ParsedHeader;
  readonly inMultilineStart: boolean;
  readonly raw: string;
  readonly section: readonly string[];
}

function scanTomlLines(text: string): readonly ScannedLine[] {
  const rawLines = text.split("\n");
  const scanned: ScannedLine[] = [];
  let multiline: MultilineState;
  let section: readonly string[] = [];

  for (const raw of rawLines) {
    const inMultilineStart = multiline !== undefined;
    let header: ParsedHeader | undefined;
    let assignment: readonly string[] | undefined;

    if (!inMultilineStart) {
      header = parseHeaderLine(raw);
      if (header === undefined) {
        const key = parseAssignmentKey(raw);
        if (key !== undefined) {
          assignment = [...section, ...key];
        }
      } else {
        section = header.segments;
      }
    }

    scanned.push({
      ...(assignment === undefined ? {} : { assignment }),
      ...(header === undefined ? {} : { header }),
      inMultilineStart,
      raw,
      section,
    });
    multiline = advanceMultilineState(raw, multiline);
  }

  return scanned;
}

function isCommentOrBlank(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === "" || trimmed.replace(TRAILING_COMMENT, "").trim() === "";
}

function bracketValue(char: string | undefined): number {
  if (char === "{" || char === "[") {
    return 1;
  }
  if (char === "}" || char === "]") {
    return -1;
  }
  return 0;
}

function countBracketDelta(
  line: string,
  startState: MultilineState
): { readonly delta: number; readonly state: MultilineState } {
  let delta = 0;
  let state = startState;
  let index = 0;
  while (index < line.length) {
    if (state !== undefined) {
      const closedAt = findClosingDelimiter(line, index, state);
      if (closedAt === -1) {
        return { delta, state };
      }
      state = undefined;
      index = closedAt;
      continue;
    }
    const char = line[index];
    if (char === "#") {
      break;
    }
    if (line.startsWith('"""', index) || line.startsWith("'''", index)) {
      state = line.slice(index, index + 3) as '"""' | "'''";
      index += 3;
      continue;
    }
    if (char === '"' || char === "'") {
      index = skipQuotedString(line, index, char);
      continue;
    }
    delta += bracketValue(char);
    index += 1;
  }
  return { delta, state };
}

function markMarblesSection(
  lines: readonly ScannedLine[],
  start: number,
  remove: boolean[]
): number {
  let end = start + 1;
  while (end < lines.length && lines[end]?.header === undefined) {
    end += 1;
  }
  let cutEnd = end;
  if (end < lines.length) {
    while (
      cutEnd > start + 1 &&
      isCommentOrBlank(lines[cutEnd - 1]?.raw ?? "")
    ) {
      cutEnd -= 1;
    }
  }
  for (let lineIndex = start; lineIndex < cutEnd; lineIndex += 1) {
    remove[lineIndex] = true;
  }
  if (
    start > 0 &&
    !remove[start - 1] &&
    lines[start - 1]?.raw.trim() === "" &&
    (cutEnd >= lines.length || lines[cutEnd]?.raw.trim() === "")
  ) {
    remove[start - 1] = true;
  }
  return end;
}

function markMarblesAssignment(
  lines: readonly ScannedLine[],
  start: number,
  remove: boolean[]
): number {
  remove[start] = true;
  let { delta: depth, state } = countBracketDelta(
    lines[start]?.raw ?? "",
    undefined
  );
  let next = start + 1;
  while (
    next < lines.length &&
    (lines[next]?.inMultilineStart || state !== undefined || depth > 0)
  ) {
    remove[next] = true;
    const { delta, state: nextState } = countBracketDelta(
      lines[next]?.raw ?? "",
      state
    );
    depth += delta;
    state = nextState;
    next += 1;
  }
  return next;
}

export function hasCodexInlineMcpServers(text: string): boolean {
  const lines = scanTomlLines(text);
  return lines.some(
    (line) =>
      line.assignment !== undefined &&
      line.assignment.length === 1 &&
      line.assignment[0] === "mcp_servers"
  );
}

export function hasCodexMarblesMcp(text: string): boolean {
  const lines = scanTomlLines(text);
  return lines.some(
    (line) =>
      (line.header !== undefined && isMarblesPath(line.header.segments)) ||
      (line.assignment !== undefined && isMarblesPath(line.assignment))
  );
}

export function removeCodexMarblesMcp(text: string): {
  readonly changed: boolean;
  readonly content: string;
} {
  const lines = scanTomlLines(text);
  const remove = new Array<boolean>(lines.length).fill(false);
  let changed = false;

  let index = 0;
  while (index < lines.length) {
    const current = lines[index];
    if (
      current?.header !== undefined &&
      isMarblesPath(current.header.segments)
    ) {
      index = markMarblesSection(lines, index, remove);
      changed = true;
    } else if (
      current?.assignment !== undefined &&
      isMarblesPath(current.assignment)
    ) {
      index = markMarblesAssignment(lines, index, remove);
      changed = true;
    } else {
      index += 1;
    }
  }

  if (!changed) {
    return { changed: false, content: text };
  }

  const kept = lines
    .filter((_, lineIndex) => !remove[lineIndex])
    .map((line) => line.raw);

  while (kept.length > 0 && kept.at(-1) === "") {
    kept.pop();
  }
  const content = kept.length === 0 ? "" : `${kept.join("\n")}\n`;
  return { changed: true, content };
}
