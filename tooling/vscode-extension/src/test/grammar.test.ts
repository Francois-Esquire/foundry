// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are TypeScript and prompt source under test, so `${…}` is meant literally.
import { readFileSync } from "node:fs";
import {
  type Dialect,
  foundry,
  HIGHLIGHT_SCOPES,
  Parser,
} from "@foundry/prompts";
import {
  markdownInjection,
  promptGrammar,
  typescriptInjection,
} from "@foundry/prompts/grammar";
import { antigravity } from "@foundry/prompts/providers/antigravity";
import { claudeCode } from "@foundry/prompts/providers/claude-code";
import { codex } from "@foundry/prompts/providers/codex";
import { grok } from "@foundry/prompts/providers/grok";
import { hermes } from "@foundry/prompts/providers/hermes";
import { opencode } from "@foundry/prompts/providers/opencode";
import { pi } from "@foundry/prompts/providers/pi";
import { describe, expect, it } from "vitest";
import { grammars } from "../grammar";
import {
  contributedGrammars,
  type Highlight,
  highlight,
  tokenTypes,
} from "./helpers/textmate";

const SUBSTITUTION = /\$\{[^}]*\}/;

function parsed(dialect: Dialect, body: string): Highlight[] {
  return new Parser(dialect)
    .tokenizeTemplate(body.split(SUBSTITUTION))
    .filter((token) => "reference" in token || token.kind === "escape")
    .map(({ kind, text }) => ({ kind, text }));
}

function tokenScopes(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap(tokenScopes);
  }
  if (typeof value !== "object" || value === null) {
    return [];
  }
  return Object.entries(value).flatMap(([key, child]) =>
    (key === "name" || key === "contentName") && typeof child === "string"
      ? child.split(" ")
      : tokenScopes(child)
  );
}

const DIALECTS = [
  {
    dialect: antigravity,
    samples: [
      "/planning refactor auth",
      "Check @src/auth.ts and @src/index.ts.",
      "!git status",
      "say /planning or /unknown mid-message",
    ],
    tag: "antigravity",
  },
  {
    dialect: claudeCode,
    samples: [
      '/code-review on @src/auth, then ask @"reviewer (agent)".',
      "/clear",
      "  /compact first, then /clear",
      "/clear-all is a skill, and so is /plugin:skill.",
      "a/b, user@host, US$5, and https://example.com/x are plain text",
      "Files: @src/a.ts, @docs/. and (@lib/b.ts)",
      "$ARGUMENTS, $ARGUMENTS[1], $0, and $name, but not $ARGUMENTSX or $Upper",
      "!git status",
      "Review @${file} with /review",
      "${skill} /review after a hole",
      "First line\n/review mid-message\n  then $1",
    ],
    tag: "claude",
  },
  {
    dialect: codex,
    samples: [
      "/review the diff",
      "/prompts:draft FILE=notes.md",
      "use $review and $plugin:skill on @src/x.ts.",
      "$ARGUMENTS $1 $FILE costs $$5",
      "$$${amount}",
      "!ls -la",
      "say /review is plain mid-message",
    ],
    tag: "codex",
  },
  {
    dialect: foundry,
    samples: [
      'Use $tdd and $plugin:skill on @src/auth.ts, then ask @"reviewer (agent)".',
      "/review the diff",
      "$ARGUMENTS $ARGUMENTS[1] $1 $FILE costs $$5",
      "$$${amount}",
      "say /review is plain mid-message",
    ],
    tag: "prompt",
  },
  {
    dialect: grok,
    samples: [
      "/plan the migration",
      "/code-review @src/auth.ts",
      "read @src/a.ts and say /code-review mid-message",
    ],
    tag: "grok",
  },
  {
    dialect: hermes,
    samples: [
      "/compress",
      "/code-review focus on auth",
      "use /code-review on @src/auth.ts mid-message",
    ],
    tag: "hermes",
  },
  {
    dialect: opencode,
    samples: [
      "/compact",
      "/review src/auth.ts",
      "Ask @explore and @general to check @src/auth.ts",
      "Ask @explore. to inspect @explore.ts",
      "Run $1 with $ARGUMENTS",
      "!git diff",
      "say /review mid-message",
    ],
    tag: "opencode",
  },
  {
    dialect: pi,
    samples: [
      "/skill:review the diff",
      "/clear",
      "/draft a template",
      "$1, $@, and $ARGUMENTS",
      "!git status",
      "!!git status",
      "read @README.md",
    ],
    tag: "pi",
  },
] as const;

describe("tagged templates highlight what the parser reads", () => {
  for (const { dialect, samples, tag } of DIALECTS) {
    for (const sample of samples) {
      it(`${tag}: ${JSON.stringify(sample)}`, async () => {
        const source = `const prompt = prompts.${tag}\`${sample}\`;`;
        expect(await highlight("typescript", source)).toEqual(
          parsed(dialect, sample)
        );
      });
    }
  }
});

describe("tagged templates in TypeScript", () => {
  it("highlights bare prompt tagged templates as Foundry dialect", async () => {
    const source =
      'const p = prompt`Use $tdd on @AGENTS.md and ask @"reviewer (agent)"`;';
    expect(await highlight("typescript", source)).toEqual([
      { kind: "skill", text: "$tdd" },
      { kind: "file", text: "@AGENTS.md" },
      { kind: "agent", text: '@"reviewer (agent)"' },
    ]);
  });

  it("reads any qualifier before the dialect member", async () => {
    const source = "const p = this.mine.codex`use $review`;";
    expect(await highlight("typescript", source)).toEqual([
      { kind: "skill", text: "$review" },
    ]);
  });

  it("reads a plain-string call", async () => {
    const source = [
      'prompts.codex("use $review");',
      "prompts.claude('/clear');",
      'prompt("Use $tdd on @src/auth.ts");',
      'prompts.antigravity("Check `@src/index.ts`.");',
      'prompts.opencode("Ask @explore about @src/auth.ts");',
    ].join("\n");
    expect(await highlight("typescript", source)).toEqual([
      { kind: "skill", text: "$review" },
      { kind: "command", text: "/clear" },
      { kind: "skill", text: "$tdd" },
      { kind: "file", text: "@src/auth.ts" },
      { kind: "file", text: "@src/index.ts" },
      { kind: "agent", text: "@explore" },
      { kind: "file", text: "@src/auth.ts" },
    ]);
  });

  it("highlights template-only notation written with its source escapes", async () => {
    const source = [
      "prompts.claude`Read \\${CLAUDE_SKILL_DIR}/x, run !\\`git status\\``;",
      "prompts.opencode`Diff: !\\`git diff\\``;",
    ].join("\n");
    expect(await highlight("typescript", source)).toEqual([
      { kind: "variable", text: "\\${CLAUDE_SKILL_DIR}" },
      { kind: "shell", text: "!\\`git status\\`" },
      { kind: "shell", text: "!\\`git diff\\`" },
    ]);
  });

  it("leaves other templates, strings, and comments alone", async () => {
    const source = [
      "const a = html`/review @src`;",
      'const b = "/review @src";',
      "// prompts.claude`/review`",
      "const c = `/review`;",
    ].join("\n");
    expect(await highlight("typescript", source)).toEqual([]);
  });

  it("ends the prompt at its closing backtick", async () => {
    const source = "const p = prompts.claude`see @src`; const q = `/review`;";
    expect(await highlight("typescript", source)).toEqual([
      { kind: "file", text: "@src" },
    ]);
  });

  it("keeps the prompt a string to the editor", async () => {
    const types = await tokenTypes(
      "typescript",
      'prompts.claude`see (a) /review`; prompts.codex("use [b] $review");'
    );
    for (const part of ["(a)", "/review", "[b]", "$review"]) {
      const run = types.find(({ text }) => text.includes(part));
      expect(run?.type, part).toBe("string");
    }
  });

  it("highlights a prompt nested in a substitution", async () => {
    const source = "prompts.claude`Use ${prompts.codex`$review`} /now`;";
    expect(await highlight("typescript", source)).toEqual([
      { kind: "skill", text: "$review" },
      { kind: "skill", text: "/now" },
    ]);
  });

  it("highlights prompt.skill bodies while leaving YAML frontmatter unparsed", async () => {
    const source = [
      "const s = prompt.skill`",
      "---",
      "name: review",
      "description: Ignore @team/security, \\`code\\`, and $HOME in frontmatter",
      "---",
      "Run $tdd on @AGENTS.md with $ARGUMENTS, \\${CLAUDE_SKILL_DIR}, and !\\`git diff\\`.",
      "---",
      "After horizontal rule run $after-hr.",
      "`;",
      'const c = prompt.skill("Use $lint with $1");',
      "const ct = prompt.skill(`---",
      "name: inline",
      "description: Ignore $meta",
      "---",
      "Run $called`);",
      "const q = host.prompt.skill`Check @src/index.ts`;",
    ].join("\n");
    expect(await highlight("typescript", source)).toEqual([
      { kind: "skill", text: "$tdd" },
      { kind: "file", text: "@AGENTS.md" },
      { kind: "argument", text: "$ARGUMENTS" },
      { kind: "variable", text: "\\${CLAUDE_SKILL_DIR}" },
      { kind: "shell", text: "!\\`git diff\\`" },
      { kind: "skill", text: "$after-hr" },
      { kind: "skill", text: "$lint" },
      { kind: "argument", text: "$1" },
      { kind: "skill", text: "$called" },
      { kind: "file", text: "@src/index.ts" },
    ]);
  });
});

describe("known differences from the parser", () => {
  it("opens a message only on the backtick's own line", async () => {
    const sample = "\n/clear";
    expect(parsed(claudeCode, sample)).toEqual([
      { kind: "command", text: "/clear" },
    ]);
    expect(
      await highlight("typescript", `prompts.claude\`${sample}\``)
    ).toEqual([{ kind: "skill", text: "/clear" }]);
  });

  it("does not open a reference right after a substitution", async () => {
    expect(parsed(claudeCode, "${skill}/review")).toEqual([
      { kind: "skill", text: "/review" },
    ]);
    expect(
      await highlight("typescript", "prompts.claude`${skill}/review`")
    ).toEqual([]);
  });

  it("does not read an escaped dollar as a placeholder", async () => {
    expect(parsed(claudeCode, "$ARGUMENTS")).toEqual([
      { kind: "argument", text: "$ARGUMENTS" },
    ]);
    expect(
      await highlight("typescript", "prompts.claude`\\$ARGUMENTS`")
    ).toEqual([]);
  });
});

const SKILL = `---
name: review
description: Use /review on @src
---
# Review

Run /code-review on @src/auth, then ask @"reviewer (agent)".
Arguments: $ARGUMENTS, $0, $name. Status: !\`git status\`.
References live in \${CLAUDE_SKILL_DIR}/refs.

Not \`/in-code\`, nor a [link](/docs/page).

\`\`\`sh
/fenced @code
\`\`\`
`;

describe("skill files", () => {
  it("highlights the body as a Claude Code template", async () => {
    expect(await highlight("skill", SKILL)).toEqual([
      { kind: "skill", text: "/code-review" },
      { kind: "file", text: "@src/auth" },
      { kind: "agent", text: '@"reviewer (agent)"' },
      { kind: "argument", text: "$ARGUMENTS" },
      { kind: "argument", text: "$0" },
      { kind: "argument", text: "$name" },
      { kind: "shell", text: "!`git status`" },
      { kind: "variable", text: "${CLAUDE_SKILL_DIR}" },
    ]);
  });

  it("leaves plain markdown alone", async () => {
    expect(await highlight("markdown", SKILL)).toEqual([]);
  });
});

describe("inline shell", () => {
  it("highlights a closed shell and passes over a blank or unclosed one", async () => {
    const skill =
      "Run !`git status` here\nnot !` ` blank\nnor !`open\n!` ` and !`echo`";
    expect(await highlight("skill", skill)).toEqual([
      { kind: "shell", text: "!`git status`" },
      { kind: "shell", text: "!`echo`" },
    ]);
    const source = [
      "prompts.claude`Run !\\`ls\\` here",
      "not !\\` \\` blank",
      "nor !\\`open",
      "!\\` \\` and !\\`echo\\`",
      "but !\\`a\\\\\\` is`;",
    ].join("\n");
    expect(await highlight("typescript", source)).toEqual([
      { kind: "shell", text: "!\\`ls\\`" },
      { kind: "shell", text: "!\\`echo\\`" },
      { kind: "shell", text: "!\\`a\\\\\\`" },
    ]);
  });
});

describe("the manifest", () => {
  it("registers the same languages and injection targets as the shared grammars", () => {
    expect(contributedGrammars()).toEqual([
      promptGrammar,
      typescriptInjection,
      markdownInjection,
    ]);
  });

  it("contributes the grammars as src/grammar.ts builds them", () => {
    for (const [file, grammar] of Object.entries(grammars())) {
      const written = readFileSync(
        new URL(`../../syntaxes/${file}`, import.meta.url),
        "utf8"
      );
      expect(JSON.parse(written), file).toEqual(grammar);
    }
  });

  it("uses only the scopes the parser's token kinds map to", () => {
    const scopes = new Set(Object.values(HIGHLIGHT_SCOPES));
    const used = tokenScopes(contributedGrammars()).filter((scope) =>
      scope.endsWith(".prompt")
    );
    expect(used.length).toBeGreaterThan(0);
    for (const scope of used) {
      expect(scopes).toContain(scope);
    }
  });
});
