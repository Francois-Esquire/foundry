import {
  check,
  type Diagnostic,
  type Dialect,
  layered,
  namesSource,
  Parser,
  type PromptNames,
  type Token,
} from "@foundry/prompts";
import {
  STOCK_DIALECT_LIST,
  templateDialectForPath,
} from "@foundry/prompts/providers";

const FRONTMATTER = /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;
const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})/;
const NON_BLANK = /\S/;

function countRun(text: string, from: number, char: string): number {
  let index = from;
  while (index < text.length && text.charAt(index) === char) {
    index += 1;
  }
  return index - from;
}

function findMatchingBackticks(
  line: string,
  from: number,
  count: number
): number {
  let index = from;
  while (index < line.length) {
    if (line.charAt(index) === "`") {
      const run = countRun(line, index, "`");
      if (run === count) {
        return index;
      }
      index += run;
      continue;
    }
    index += 1;
  }
  return -1;
}

function maskInlineLine(line: string): string {
  const unmatched = new Set<number>();
  let out = "";
  let index = 0;
  while (index < line.length) {
    if (line.charAt(index) === "!" && line.charAt(index + 1) === "`") {
      const close = line.indexOf("`", index + 2);
      if (close !== -1 && line.slice(index + 2, close).trim().length > 0) {
        out += line.slice(index, close + 1);
        index = close + 1;
        continue;
      }
    }
    if (line.charAt(index) === "`") {
      const run = countRun(line, index, "`");
      const close = unmatched.has(run)
        ? -1
        : findMatchingBackticks(line, index + run, run);
      if (close !== -1) {
        const end = close + run;
        out += " ".repeat(end - index);
        index = end;
        continue;
      }
      unmatched.add(run);
      out += line.slice(index, index + run);
      index += run;
      continue;
    }
    out += line.charAt(index);
    index += 1;
  }
  return out;
}

function isFenceClose(
  line: string,
  fenceChar: string,
  fenceLen: number
): boolean {
  let index = 0;
  while (
    index < line.length &&
    (line.charAt(index) === " " || line.charAt(index) === "\t")
  ) {
    index += 1;
  }
  const run = countRun(line, index, fenceChar);
  if (run < fenceLen) {
    return false;
  }
  for (let rest = index + run; rest < line.length; rest += 1) {
    if (line.charAt(rest) !== " " && line.charAt(rest) !== "\t") {
      return false;
    }
  }
  return true;
}

function maskMarkdownCode(body: string): string {
  const firstNonBlank = body.search(NON_BLANK);
  const lines = body.split("\n");
  const out: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (const raw of lines) {
    const hasCr = raw.endsWith("\r");
    const line = hasCr ? raw.slice(0, -1) : raw;
    const suffix = hasCr ? "\r" : "";
    if (fenceChar !== null) {
      out.push(`${" ".repeat(line.length)}${suffix}`);
      if (isFenceClose(line, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const open = FENCE_OPEN.exec(line)?.[1];
    if (open !== undefined) {
      fenceChar = open.charAt(0);
      fenceLen = open.length;
      out.push(`${" ".repeat(line.length)}${suffix}`);
      continue;
    }
    out.push(`${maskInlineLine(line)}${suffix}`);
  }

  const masked = out.join("\n");
  if (
    firstNonBlank !== -1 &&
    masked.charAt(firstNonBlank) === " " &&
    body.charAt(firstNonBlank) !== " "
  ) {
    return `${masked.slice(0, firstNonBlank)}_${masked.slice(firstNonBlank + 1)}`;
  }
  return masked;
}

export function templateDialect(path: string): Dialect | undefined {
  return templateDialectForPath(path);
}

export function checkTemplate(
  dialect: Dialect,
  text: string,
  sources: PromptNames | undefined
): Diagnostic[] {
  const bodyStart = FRONTMATTER.exec(text)?.[0].length ?? 0;
  return check(dialect, [text.slice(bodyStart)], {
    siblings: STOCK_DIALECT_LIST,
    sources,
    surface: "template",
  }).map((found) => ({
    ...found,
    span: {
      end: found.span.end + bodyStart,
      start: found.span.start + bodyStart,
    },
  }));
}

export function tokenizeTemplate(
  dialect: Dialect,
  text: string,
  sources: PromptNames | undefined
): Token[] {
  const bodyStart = FRONTMATTER.exec(text)?.[0].length ?? 0;
  const masked = maskMarkdownCode(text.slice(bodyStart));
  const combined =
    sources === undefined
      ? dialect.builtins
      : layered([dialect.builtins, namesSource(sources)]);
  return new Parser(dialect, combined)
    .tokenize(masked)
    .filter((token) => token.kind !== "text" && token.kind !== "hole")
    .map((token) => ({
      ...token,
      span: {
        end: token.span.end + bodyStart,
        start: token.span.start + bodyStart,
      },
    }));
}
