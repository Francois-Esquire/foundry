type FrontmatterData = Partial<Record<string, string>>;

export interface Frontmatter {
  body: string;
  data: FrontmatterData;
}

const WINDOWS_NEWLINE_PATTERN = /\r\n/g;
const OPENING_DELIMITER_PATTERN = /^(?:[ \t]*\n)*---[ \t]*\n/;
const CLOSING_LINE_PATTERN = /^---[ \t]*$/;
const FRONTMATTER_FIELD_PATTERN = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/;
const INDENTATION_PATTERN = /^[ \t]*/;

export function parseFrontmatter(text: string): Frontmatter {
  const src = text.replace(WINDOWS_NEWLINE_PATTERN, "\n");
  const open = OPENING_DELIMITER_PATTERN.exec(src);
  if (open === null) {
    return { body: src, data: {} };
  }

  const blockStart = open[0].length;
  let pos = blockStart;
  while (pos < src.length) {
    const nl = src.indexOf("\n", pos);
    const lineEnd = nl === -1 ? src.length : nl;
    const line = src.slice(pos, lineEnd);
    if (CLOSING_LINE_PATTERN.test(line)) {
      const block = src.slice(blockStart, pos);
      const body = nl === -1 ? "" : src.slice(nl + 1);
      return { body, data: parseYamlBlock(block) };
    }
    if (nl === -1) {
      break;
    }
    pos = nl + 1;
  }

  return { body: src, data: {} };
}

export function parseYamlBlock(block: string): Record<string, string> {
  const data: Record<string, string> = {};
  const lines = block.split("\n");

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) {
      continue;
    }
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }

    const match = FRONTMATTER_FIELD_PATTERN.exec(line);
    const key = match?.[1];
    if (key === undefined) {
      continue;
    }
    const value = (match?.[2] ?? "").trim();
    if (!isMultilineValue(value)) {
      if (key !== "__proto__") {
        setFrontmatterField(data, key, unquote(value));
      }
      continue;
    }

    const multiline = collectMultilineValue(lines, i, value);
    if (key !== "__proto__") {
      setFrontmatterField(data, key, multiline.value);
    }
    i = multiline.lastLine;
  }

  return data;
}

function setFrontmatterField(
  data: Record<string, string>,
  key: string,
  value: string
): void {
  Object.defineProperty(data, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

function isMultilineValue(value: string): boolean {
  return value === ">" || value === "|" || value === ">-" || value === "|-";
}

function collectMultilineValue(
  lines: string[],
  start: number,
  marker: string
): { lastLine: number; value: string } {
  const folded = marker.startsWith(">");
  const collected: string[] = [];
  const baseIndent = indentWidth(lines[start + 1] ?? "");
  let lastLine = start;

  while (lastLine + 1 < lines.length) {
    const next = lines[lastLine + 1];
    if (next === undefined) {
      break;
    }
    if (next.trim() === "") {
      collected.push("");
      lastLine += 1;
      continue;
    }
    if (indentWidth(next) < baseIndent) {
      break;
    }
    collected.push(next.slice(baseIndent));
    lastLine += 1;
  }

  const value = folded
    ? collected.join(" ").replace(/\s+/g, " ").trim()
    : collected.join("\n").trim();
  return { lastLine, value };
}

function indentWidth(line: string): number {
  return INDENTATION_PATTERN.exec(line)?.[0].length ?? 0;
}

function unquote(value: string): string {
  const [quote] = value;
  if (
    value.length >= 2 &&
    (quote === '"' || quote === "'") &&
    value.endsWith(quote)
  ) {
    return value.slice(1, -1);
  }
  return value;
}
