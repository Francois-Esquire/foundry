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
const FENCED_CODE =
  /(^|\r?\n)([ \t]*)(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?(?:\r?\n\2\3[ \t]*(?=\r?\n|$)|$)/g;
const INLINE_CODE = /(?<!!)(`+)([^\r\n`]+?)\1/g;

function blankNonNewlines(match: string): string {
  return match.replace(/[^\r\n]/g, " ");
}

function maskMarkdownCode(body: string): string {
  return body
    .replace(FENCED_CODE, blankNonNewlines)
    .replace(INLINE_CODE, blankNonNewlines);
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
