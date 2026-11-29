import {
  check,
  type Diagnostic,
  type Dialect,
  type PromptNames,
} from "@foundry/prompts";
import { claudeCode } from "@foundry/prompts/providers/claude-code";
import { codex } from "@foundry/prompts/providers/codex";
import { pi } from "@foundry/prompts/providers/pi";

const STOCK_DIALECTS: readonly Dialect[] = [claudeCode, codex, pi];
const FRONTMATTER = /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;
const CODEX_TEMPLATE = /\/\.codex\/prompts\/[^/]+\.md$/;
const PI_TEMPLATE = /\/\.pi\/prompts\/[^/]+\.md$/;
const CLAUDE_CODE_TEMPLATE =
  /(?:\/SKILL\.md|\/\.claude\/(?:.+\/)?[^/]+\.md|\/\.agents\/agents\/[^/]+\.md|\.prompt\.md)$/;

export function templateDialect(path: string): Dialect | undefined {
  if (CODEX_TEMPLATE.test(path)) {
    return codex;
  }
  if (PI_TEMPLATE.test(path)) {
    return pi;
  }
  return CLAUDE_CODE_TEMPLATE.test(path) ? claudeCode : undefined;
}

export function checkTemplate(
  dialect: Dialect,
  text: string,
  sources: PromptNames | undefined
): Diagnostic[] {
  const bodyStart = FRONTMATTER.exec(text)?.[0].length ?? 0;
  return check(dialect, [text.slice(bodyStart)], {
    siblings: STOCK_DIALECTS,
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
