import { readFileSync } from "node:fs";
import { join } from "node:path";
import tsParser from "@typescript-eslint/parser";
import { type Rule, RuleTester } from "eslint";
import { describe, it } from "vitest";
import plugin from "../../index";
import { FIXTURES, RULE_NAMES } from "../helpers/lint";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({
  languageOptions: {
    ecmaVersion: "latest",
    parser: tsParser,
    sourceType: "module",
  },
});

type RuleName = (typeof RULE_NAMES)[number];

interface Expected {
  readonly column: number;
  readonly endColumn: number;
  readonly endLine?: number;
  readonly line: number;
  readonly message: RegExp;
  readonly rule: RuleName;
}

const ruleOf = (name: RuleName) => {
  const rule = plugin.rules[`prompts/${name}`];
  if (rule === undefined) {
    throw new Error(`no rule ${name}`);
  }
  return rule as unknown as Rule.RuleModule;
};

const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");

const EXPECTED: Readonly<Record<string, readonly Expected[]>> = {
  "claude-code.ts": [
    {
      column: 37,
      endColumn: 43,
      line: 5,
      message: /"\/clear"/,
      rule: "consumed-by-harness",
    },
    {
      column: 14,
      endColumn: 24,
      line: 14,
      message: /"\$ARGUMENTS"/,
      rule: "template-only",
    },
    {
      column: 26,
      endColumn: 39,
      line: 14,
      message: /"\$ARGUMENTS\[0\]"/,
      rule: "template-only",
    },
    {
      column: 41,
      endColumn: 43,
      line: 14,
      message: /"\$1"/,
      rule: "template-only",
    },
    {
      column: 49,
      endColumn: 55,
      line: 14,
      message: /"\$topic"/,
      rule: "template-only",
    },
    {
      column: 8,
      endColumn: 28,
      line: 15,
      message: /"\$\{CLAUDE_SKILL_DIR\}"/,
      rule: "template-only",
    },
    {
      column: 19,
      endColumn: 49,
      line: 16,
      message: /"!`git branch --show-current`"/,
      rule: "template-only",
    },
    {
      column: 39,
      endColumn: 47,
      line: 20,
      message: /"\/compact"/,
      rule: "consumed-by-harness",
    },
  ],
  "codex.ts": [
    {
      column: 37,
      endColumn: 44,
      line: 4,
      message: /"\/review"/,
      rule: "consumed-by-harness",
    },
    {
      column: 49,
      endColumn: 54,
      line: 9,
      message: /"\$FILE"/,
      rule: "template-only",
    },
    {
      column: 60,
      endColumn: 62,
      line: 9,
      message: /"\$1"/,
      rule: "template-only",
    },
    {
      column: 36,
      endColumn: 55,
      line: 12,
      message: /"!git status --short"/,
      rule: "consumed-by-harness",
    },
  ],
  "custom.ts": [],
  "pi.ts": [
    {
      column: 35,
      endColumn: 43,
      line: 6,
      message: /"\/compact"/,
      rule: "consumed-by-harness",
    },
    {
      column: 44,
      endColumn: 46,
      line: 8,
      message: /"\$1"/,
      rule: "template-only",
    },
    {
      column: 53,
      endColumn: 55,
      line: 8,
      message: /"\$@"/,
      rule: "template-only",
    },
    {
      column: 65,
      endColumn: 75,
      line: 8,
      message: /"\$ARGUMENTS"/,
      rule: "template-only",
    },
    {
      column: 33,
      endColumn: 40,
      line: 9,
      message: /"!ls -la"/,
      rule: "consumed-by-harness",
    },
  ],
};

const NAMES = {
  agents: ["reviewer"],
  skills: ["code-review", "security", "test-plan", "plugin:lint", "review"],
};

describe("fixtures", () => {
  for (const rule of RULE_NAMES) {
    const valid: RuleTester.ValidTestCase[] = [];
    const invalid: RuleTester.InvalidTestCase[] = [];
    for (const [file, expected] of Object.entries(EXPECTED)) {
      const errors = expected
        .filter((item) => item.rule === rule)
        .map(({ rule: _rule, endLine, ...rest }) => ({
          ...rest,
          endLine: endLine ?? rest.line,
        }));
      const code = fixture(file);
      const cases = [
        { code, filename: file, name: `${file} with nothing configured` },
        {
          code,
          filename: file,
          name: `${file} with every name listed`,
          settings: {
            foundry: { prompts: { ...NAMES, dialects: { house: "claude" } } },
          },
        },
      ];
      for (const item of cases) {
        if (errors.length === 0) {
          valid.push(item);
        } else {
          invalid.push({ ...item, errors });
        }
      }
    }
    if (rule === "consumed-by-harness") {
      valid.push({
        code: "prompts.pi`/skill:review`; prompts.pi`run ls`;",
        name: "non-harness Pi prompts on template surface",
        settings: { foundry: { prompts: { surface: "template" } } },
      });
    } else {
      valid.push({
        code: fixture("claude-code.ts"),
        name: "claude-code.ts read as a template",
        settings: { foundry: { prompts: { surface: "template" } } },
      });
    }
    tester.run(rule, ruleOf(rule), { invalid, valid });
  }
});

describe("unresolved-reference", () => {
  tester.run("unresolved-reference", ruleOf("unresolved-reference"), {
    invalid: [
      {
        code: "prompts.claude`/nope now`;",
        errors: [
          {
            column: 16,
            endColumn: 21,
            line: 1,
            message: 'Unknown skill "nope".',
          },
        ],
        settings: { foundry: { prompts: { skills: ["review"] } } },
      },
      {
        code: 'prompts.claude`ask @"nobody (agent)"`;',
        errors: [
          {
            column: 20,
            endColumn: 37,
            line: 1,
            message: 'Unknown agent "nobody".',
          },
        ],
        settings: { foundry: { prompts: { agents: [] } } },
      },
      {
        code: "prompts.codex`/nope`;",
        errors: [
          {
            column: 15,
            endColumn: 20,
            line: 1,
            message: 'Unknown command "nope".',
          },
        ],
      },
      {
        code: "mine.house`/nope`;",
        errors: [
          {
            column: 12,
            endColumn: 17,
            line: 1,
            message: 'Unknown skill "nope".',
          },
        ],
        settings: {
          foundry: { prompts: { dialects: { house: "claude" }, skills: [] } },
        },
      },
      {
        code: "prompts.claude('say \\'hi\\' then /nope');",
        errors: [
          {
            column: 33,
            endColumn: 38,
            line: 1,
            message: 'Unknown skill "nope".',
          },
        ],
        settings: { foundry: { prompts: { skills: [] } } },
      },
      {
        code: "prompts.claude(`/nope`);",
        errors: [
          {
            column: 17,
            endColumn: 22,
            line: 1,
            message: 'Unknown skill "nope".',
          },
        ],
        settings: { foundry: { prompts: { skills: [] } } },
      },
      {
        code: "const p = prompts.claude`\n  first\n  then /nope\n`;",
        errors: [
          {
            column: 8,
            endColumn: 13,
            line: 3,
            message: 'Unknown skill "nope".',
          },
        ],
        settings: { foundry: { prompts: { skills: [] } } },
      },
    ],
    valid: [
      { code: "prompts.claude`/nope`;" },
      {
        code: "prompts.claude`/review`;",
        settings: { foundry: { prompts: { skills: ["review"] } } },
      },
      {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: source under test.
        code: "prompts.claude`/${name} and @${file}`;",
        settings: { foundry: { prompts: { skills: [] } } },
      },
      {
        code: "prompts.claude('/nope', 1);",
        settings: { foundry: { prompts: { skills: [] } } },
      },
      {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: source under test.
        code: "prompts.claude(`/${x}`);",
        settings: { foundry: { prompts: { skills: [] } } },
      },
      {
        code: "prompts['claude']`/nope`;",
        settings: { foundry: { prompts: { skills: [] } } },
      },
      {
        code: "prompts.house`/nope`;",
        settings: { foundry: { prompts: { skills: [] } } },
      },
      {
        code: "claude`/nope`;",
        settings: { foundry: { prompts: { skills: [] } } },
      },
      {
        code: 'obj.hasOwnProperty("/nope");',
        settings: { foundry: { prompts: { skills: [] } } },
      },
      {
        code: "obj.constructor`/nope`;",
        settings: { foundry: { prompts: { skills: [] } } },
      },
      {
        code: "prompts.claude(nope);",
        settings: { foundry: { prompts: { skills: [] } } },
      },
      {
        code: "prompts.claude`\\unicode /nope`;",
        settings: { foundry: { prompts: { skills: [] } } },
      },
    ],
  });
});

describe("foreign-notation", () => {
  tester.run("foreign-notation", ruleOf("foreign-notation"), {
    invalid: [
      {
        code: "prompts.claude`use $review`;",
        errors: [
          {
            column: 20,
            endColumn: 27,
            line: 1,
            message:
              '"$review" is Codex notation; Claude Code reads a skill as "/review".',
          },
        ],
        settings: { foundry: { prompts: { skills: ["review"] } } },
      },
      {
        code: "prompts.codex`/review-it now`;",
        errors: [
          {
            column: 15,
            endColumn: 25,
            line: 1,
            message:
              '"/review-it" is Claude Code notation; Codex reads a skill as "$review-it".',
          },
        ],
        settings: { foundry: { prompts: { skills: ["review-it"] } } },
      },
      {
        code: "prompt`use /review`;",
        errors: [
          {
            column: 12,
            endColumn: 19,
            line: 1,
            message:
              '"/review" is Claude Code notation; Foundry reads a skill as "$review".',
          },
        ],
        settings: { foundry: { prompts: { skills: ["review"] } } },
      },
    ],
    valid: [
      { code: "prompts.claude`use $review`;" },
      {
        code: "prompts.claude`use $review`;",
        settings: { foundry: { prompts: { skills: ["other"] } } },
      },
      {
        code: "prompts.claude`costs $5`;",
        settings: { foundry: { prompts: { skills: ["5"] } } },
      },
    ],
  });
});

describe("prompt.skill", () => {
  const validSkill = [
    "prompt.skill`",
    "---",
    "name: review",
    "description: Ignore $ghost and @team/sec in frontmatter",
    "---",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source under test.
    "Use $review on @AGENTS.md with $ARGUMENTS, \\${CLAUDE_SKILL_DIR}, and !\\`git diff\\`.",
    "`;",
  ].join("\n");

  tester.run("template-only", ruleOf("template-only"), {
    invalid: [],
    valid: [
      {
        code: validSkill,
        settings: { foundry: { prompts: { skills: ["review"] } } },
      },
      {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: source under test.
        code: 'prompt.skill("Use $ARGUMENTS and ${CLAUDE_SKILL_DIR}");',
      },
      {
        code: "host.prompt.skill`Use $ARGUMENTS`;",
      },
    ],
  });

  tester.run("unresolved-reference", ruleOf("unresolved-reference"), {
    invalid: [
      {
        code: [
          "prompt.skill`",
          "---",
          "name: review",
          "description: Ignore $frontmatter-unknown",
          "---",
          "Use $missing here.",
          "`;",
        ].join("\n"),
        errors: [
          {
            column: 5,
            endColumn: 13,
            line: 6,
            message: 'Unknown skill "missing".',
          },
        ],
        settings: { foundry: { prompts: { skills: ["review"] } } },
      },
      {
        code: [
          "prompt.skill`",
          "---",
          // biome-ignore lint/suspicious/noTemplateCurlyInString: source under test.
          "name: ${skillName}",
          "description: Ignore $frontmatter-unknown",
          "---",
          "Use $missing here.",
          "`;",
        ].join("\n"),
        errors: [
          {
            column: 5,
            endColumn: 13,
            line: 6,
            message: 'Unknown skill "missing".',
          },
        ],
        settings: { foundry: { prompts: { skills: ["review"] } } },
      },
    ],
    valid: [
      {
        code: validSkill,
        settings: { foundry: { prompts: { skills: ["review"] } } },
      },
    ],
  });

  tester.run("foreign-notation", ruleOf("foreign-notation"), {
    invalid: [
      {
        code: [
          "prompt.skill`",
          "---",
          "name: review",
          "description: Ignore /review in frontmatter",
          "---",
          "Use /review here.",
          "`;",
        ].join("\n"),
        errors: [
          {
            column: 5,
            endColumn: 12,
            line: 6,
            message:
              '"/review" is Claude Code notation; Foundry reads a skill as "$review".',
          },
        ],
        settings: { foundry: { prompts: { skills: ["review"] } } },
      },
    ],
    valid: [
      {
        code: validSkill,
        settings: { foundry: { prompts: { skills: ["review"] } } },
      },
    ],
  });
});
