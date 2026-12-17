// biome-ignore-all lint/suspicious/noTemplateCurlyInString: ${NAME} is harness variable notation under test, not a JS placeholder.
import {
  assemble,
  check,
  cookedToRaw,
  type Diagnostic,
  Dialect,
  direct,
  foundry,
  frontmatterLength,
  HIGHLIGHT_SCOPES,
  isPrompt,
  type Notation,
  notation,
  Parser,
  Prompt,
  PromptError,
  prompt,
  REFERENCE,
  type Referenceable,
  RenderedPrompt,
  ref,
} from "@foundry/prompts";
import { claudeCode } from "@foundry/prompts/providers/claude-code";
import { codex } from "@foundry/prompts/providers/codex";
import { opencode } from "@foundry/prompts/providers/opencode";
import { pi } from "@foundry/prompts/providers/pi";
import { describe, expect, it } from "vitest";

const HARNESSES = [foundry, claudeCode, codex, pi] as const;
const PROMPT_SCOPE = /\.prompt$/;
const SERVER = /^mcp:([a-z]+)/;

const reviewer: Referenceable<"agent"> = {
  [REFERENCE]: () => ({ kind: "agent", name: "reviewer" }),
};

const catalog = {
  agent: ["reviewer"],
  command: ["deploy"],
  mcp: ["github"],
  skill: ["code-review", "lint"],
  template: ["draftpr"],
};

function slice(text: string, span: { end: number; start: number }): string {
  return text.slice(span.start, span.end);
}

function reading(rendered: RenderedPrompt) {
  return {
    diagnostics: rendered.diagnostics.map(
      (item) =>
        `${item.severity} ${item.code} ${slice(rendered.text, item.span)}`
    ),
    references: rendered.references.map(
      (item) => `${item.kind} ${slice(rendered.text, item.span)} ${item.origin}`
    ),
  };
}

function findings(found: readonly Diagnostic[]) {
  return found.map((item) => [item.code, item.severity, item.message]);
}

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("a portable prompt", () => {
  it("is authored once in Foundry notation and rendered for every harness", () => {
    const opening = prompt`$code-review src/auth`;
    const body = prompt`Read @AGENTS.md, ask @"reviewer (agent)" and ${reviewer}, consult ${ref.mcp("github")}, then !\`git status\`. Costs $$5.`;
    const template = prompt`Migrate $ARGUMENTS[0] from $1 to $TARGET in \${CLAUDE_SKILL_DIR} with $ARGUMENTS.`;
    const symbols = prompt`Also ${ref.template("draftpr", "X=1")}, ${ref.argument()}, ${ref.argument(2)}, ${ref.variable("CLAUDE_SESSION_ID")}, ${ref.shell("ls")}, ${ref.file("README.md")}, ${3}${""}, ${ref.skill("lint", "--fix")}, ${ref.command("deploy", "prod")}.`;
    const review = prompt`${opening}\n${body}\n${template}\n${symbols}`;

    expect(isPrompt(review), "authored").toBe(true);
    expect(
      review.references.map((item) => item.kind),
      "authored references"
    ).toEqual([
      "skill",
      "file",
      "agent",
      "agent",
      "mcp",
      "shell",
      "argument",
      "argument",
      "argument",
      "variable",
      "argument",
      "template",
      "argument",
      "argument",
      "variable",
      "shell",
      "file",
      "skill",
      "command",
    ]);
    expect(review.references[0], "parsed arguments stay text").toEqual({
      kind: "skill",
      name: "code-review",
    });
    expect(review.text, "authored text").toBe(
      [
        "$code-review src/auth",
        'Read @AGENTS.md, ask @"reviewer (agent)" and @"reviewer (agent)", consult MCP server "github", then !`git status`. Costs $$5.',
        "Migrate $0 from $1 to $TARGET in ${CLAUDE_SKILL_DIR} with $ARGUMENTS.",
        'Also template "draftpr" (X=1), $ARGUMENTS, $2, ${CLAUDE_SESSION_ID}, !`ls`, @README.md, 3, $lint --fix, command "deploy" (prod).',
      ].join("\n")
    );
    expect(String(review), "authored toString").toBe(review.text);

    const rebuilt = prompt`${prompt`$code-review`} src/auth`;
    expect(rebuilt.equals(opening), "same structure").toBe(true);
    expect(rebuilt.fingerprint, "same fingerprint").toBe(opening.fingerprint);
    expect(prompt`$lint src/auth`.equals(opening), "other structure").toBe(
      false
    );

    const options = {
      siblings: HARNESSES,
      sources: catalog,
      surface: "template",
    } as const;

    const inFoundry = review.render(foundry, options);
    expect(inFoundry, "foundry rendered").toBeInstanceOf(RenderedPrompt);
    expect(inFoundry.text, "foundry text").toBe(review.text);
    expect(inFoundry.dialect, "foundry dialect").toBe(foundry);
    expect(inFoundry.surface, "foundry surface").toBe("template");
    expect(reading(inFoundry), "foundry reading").toEqual({
      diagnostics: [
        'warning unsupported-reference MCP server "github"',
        'warning unsupported-reference template "draftpr" (X=1)',
        'warning unsupported-reference command "deploy" (prod)',
      ],
      references: [
        "skill $code-review symbol",
        "file @AGENTS.md symbol",
        'agent @"reviewer (agent)" symbol',
        'agent @"reviewer (agent)" symbol',
        "shell !`git status` symbol",
        "argument $0 symbol",
        "argument $1 symbol",
        "argument $TARGET symbol",
        "variable ${CLAUDE_SKILL_DIR} symbol",
        "argument $ARGUMENTS symbol",
        "argument $ARGUMENTS symbol",
        "argument $2 symbol",
        "variable ${CLAUDE_SESSION_ID} symbol",
        "shell !`ls` symbol",
        "file @README.md symbol",
        "skill $lint symbol",
      ],
    });
    expect(inFoundry.references[0], "foundry reads arguments back").toEqual({
      arguments: "src/auth",
      kind: "skill",
      name: "code-review",
      notation: "foundry/skill",
      origin: "symbol",
      span: { end: 12, start: 0 },
    });
    expect(inFoundry.ok, "foundry ok").toBe(true);
    expect(String(inFoundry), "foundry toString").toBe(inFoundry.text);

    const inClaude = review.render(claudeCode, options);
    expect(inClaude.text, "claude text").toBe(
      [
        "/code-review src/auth",
        'Read @AGENTS.md, ask @"reviewer (agent)" and @"reviewer (agent)", consult MCP server "github", then !`git status`. Costs $$5.',
        "Migrate $0 from $1 to $TARGET in ${CLAUDE_SKILL_DIR} with $ARGUMENTS.",
        'Also template "draftpr" (X=1), $ARGUMENTS, $2, ${CLAUDE_SESSION_ID}, !`ls`, @README.md, 3, /lint --fix, command "deploy" (prod).',
      ].join("\n")
    );
    expect(reading(inClaude), "claude reading").toEqual({
      diagnostics: [
        'warning unsupported-reference MCP server "github"',
        "warning unsupported-reference $TARGET",
        'warning unsupported-reference template "draftpr" (X=1)',
        'warning unsupported-reference command "deploy" (prod)',
      ],
      references: [
        "skill /code-review symbol",
        "file @AGENTS.md symbol",
        'agent @"reviewer (agent)" symbol',
        'agent @"reviewer (agent)" symbol',
        "shell !`git status` symbol",
        "argument $0 symbol",
        "argument $1 symbol",
        "variable ${CLAUDE_SKILL_DIR} symbol",
        "argument $ARGUMENTS symbol",
        "argument $ARGUMENTS symbol",
        "argument $2 symbol",
        "variable ${CLAUDE_SESSION_ID} symbol",
        "shell !`ls` symbol",
        "file @README.md symbol",
        "skill /lint symbol",
      ],
    });
    expect(inClaude.ok, "claude ok").toBe(true);

    const inCodex = review.render(codex, options);
    expect(inCodex.text, "codex text").toBe(
      [
        "$code-review src/auth",
        'Read @AGENTS.md, ask agent "reviewer" and agent "reviewer", consult MCP server "github", then `git status`. Costs $$5.',
        "Migrate $0 from $1 to $TARGET in `CLAUDE_SKILL_DIR` with $ARGUMENTS.",
        'Also template "draftpr" (X=1), $ARGUMENTS, $2, `CLAUDE_SESSION_ID`, `ls`, @README.md, 3, $lint --fix, command "deploy" (prod).',
      ].join("\n")
    );
    expect(reading(inCodex), "codex reading").toEqual({
      diagnostics: [
        'warning unsupported-reference agent "reviewer"',
        'warning unsupported-reference agent "reviewer"',
        'warning unsupported-reference MCP server "github"',
        "warning unsupported-reference `git status`",
        "warning unsupported-reference `CLAUDE_SKILL_DIR`",
        'warning unsupported-reference template "draftpr" (X=1)',
        "warning unsupported-reference `CLAUDE_SESSION_ID`",
        "warning unsupported-reference `ls`",
        'warning unsupported-reference command "deploy" (prod)',
      ],
      references: [
        "skill $code-review symbol",
        "file @AGENTS.md symbol",
        "argument $0 symbol",
        "argument $1 symbol",
        "argument $TARGET symbol",
        "argument $ARGUMENTS symbol",
        "argument $ARGUMENTS symbol",
        "argument $2 symbol",
        "file @README.md symbol",
        "skill $lint symbol",
      ],
    });
    expect(inCodex.ok, "codex ok").toBe(true);

    const inPi = review.render(pi, options);
    expect(inPi.text, "pi text").toBe(
      [
        "/skill:code-review src/auth",
        'Read @AGENTS.md, ask agent "reviewer" and agent "reviewer", consult MCP server "github", then `git status`. Costs $$5.',
        'Migrate $0 from $1 to argument "TARGET" in `CLAUDE_SKILL_DIR` with $@.',
        'Also template "draftpr" (X=1), $@, $2, `CLAUDE_SESSION_ID`, `ls`, @README.md, 3, skill "lint" (--fix), command "deploy" (prod).',
      ].join("\n")
    );
    expect(reading(inPi), "pi reading").toEqual({
      diagnostics: [
        'warning unsupported-reference agent "reviewer"',
        'warning unsupported-reference agent "reviewer"',
        'warning unsupported-reference MCP server "github"',
        "warning unsupported-reference `git status`",
        'warning unsupported-reference argument "TARGET"',
        "warning unsupported-reference `CLAUDE_SKILL_DIR`",
        'warning unsupported-reference template "draftpr" (X=1)',
        "warning unsupported-reference `CLAUDE_SESSION_ID`",
        "warning unsupported-reference `ls`",
        'warning unsupported-reference skill "lint" (--fix)',
        'warning unsupported-reference command "deploy" (prod)',
      ],
      references: [
        "skill /skill:code-review symbol",
        "file @AGENTS.md symbol",
        "argument $0 symbol",
        "argument $1 symbol",
        "argument $@ symbol",
        "argument $@ symbol",
        "argument $2 symbol",
        "file @README.md symbol",
      ],
    });
    expect(inPi.ok, "pi ok").toBe(true);

    const inDirect = review.render(direct, options);
    expect(inDirect.text, "direct text").toBe(
      [
        'skill "code-review" src/auth',
        'Read `AGENTS.md`, ask agent "reviewer" and agent "reviewer", consult MCP server "github", then `git status`. Costs $$5.',
        'Migrate argument 0 from argument 1 to argument "TARGET" in `CLAUDE_SKILL_DIR` with arguments.',
        'Also template "draftpr" (X=1), arguments, argument 2, `CLAUDE_SESSION_ID`, `ls`, `README.md`, 3, skill "lint" (--fix), command "deploy" (prod).',
      ].join("\n")
    );
    expect(reading(inDirect), "direct reading").toEqual({
      diagnostics: [],
      references: [],
    });

    const openers = [
      prompt`${ref.command("deploy", "prod")}`,
      prompt`${ref.template("draftpr", "X=1")}`,
      prompt`${ref.shell("npm test")}`,
      prompt`/compact keep the plan`,
    ];
    const opened = openers.map((item) =>
      [...HARNESSES, direct].map((dialect) => {
        const rendered = item.render(dialect, { sources: catalog });
        return [rendered.text, ...reading(rendered).diagnostics];
      })
    );
    expect(opened, "openers in each harness").toEqual([
      [
        ["/deploy prod", "warning consumed-by-harness /deploy"],
        ["/deploy prod", "warning consumed-by-harness /deploy"],
        ["/deploy prod", "warning consumed-by-harness /deploy"],
        ["/deploy prod", "warning consumed-by-harness /deploy"],
        ['command "deploy" (prod)'],
      ],
      [
        [
          'template "draftpr" (X=1)',
          'warning unsupported-reference template "draftpr" (X=1)',
        ],
        [
          'template "draftpr" (X=1)',
          'warning unsupported-reference template "draftpr" (X=1)',
        ],
        ["/prompts:draftpr X=1"],
        ["/draftpr X=1"],
        ['template "draftpr" (X=1)'],
      ],
      [
        ["!`npm test`", "warning template-only !`npm test`"],
        ["!`npm test`", "warning template-only !`npm test`"],
        ["!npm test", "warning consumed-by-harness !npm test"],
        ["!npm test", "warning consumed-by-harness !npm test"],
        ["`npm test`"],
      ],
      [
        [
          "/compact keep the plan",
          "warning consumed-by-harness /compact",
          "error unresolved-reference /compact",
        ],
        ["/compact keep the plan", "warning consumed-by-harness /compact"],
        ["/compact keep the plan", "warning consumed-by-harness /compact"],
        ["/compact keep the plan", "warning consumed-by-harness /compact"],
        [
          'command "compact" keep the plan',
          'error unresolved-reference command "compact"',
        ],
      ],
    ]);

    const missing = prompt`Use $missing and ask ${ref.agent("ghost")}`;
    const failure = thrown(() =>
      missing.render(claudeCode, { sources: catalog, strict: true })
    );
    expect(failure, "strict render").toBeInstanceOf(PromptError);
    expect((failure as PromptError).message, "strict message").toBe(
      'Claude Code prompt has 2 errors: Unknown skill "missing". Unknown agent "ghost".'
    );
    expect(
      (failure as PromptError).prompt.text,
      "strict failure carries the prompt"
    ).toBe('Use /missing and ask @"ghost (agent)"');
    expect(
      missing
        .render(direct, { sources: catalog })
        .diagnostics.map((item) => item.message),
      "direct still checks names"
    ).toEqual(['Unknown skill "missing".', 'Unknown agent "ghost".']);
    expect(
      opening.render(claudeCode, { strict: true }).ok,
      "strict without errors"
    ).toBe(true);
  });

  it("is rebuilt from the segments a host stored", () => {
    const original = prompt`Review @src/a.ts with ${ref.skill("lint")}`;
    const stored = JSON.parse(original.fingerprint);
    const restored = new Prompt([
      { kind: "text", text: "" },
      ...stored,
      { kind: "text", text: "" },
      { kind: "text", text: " now" },
      { kind: "text", text: "." },
    ]);
    expect(restored.segments.at(-1), "trailing text merged").toEqual({
      kind: "text",
      text: " now.",
    });
    expect(restored.text, "restored text").toBe(
      "Review @src/a.ts with $lint now."
    );
    expect(restored.references, "restored references").toEqual(
      original.references
    );
    expect(Object.isFrozen(restored.segments), "frozen segments").toBe(true);
    expect(prompt("").segments, "empty prompt").toEqual([]);
    expect(prompt("$lint the rest").references, "from a string").toEqual([
      { kind: "skill", name: "lint" },
    ]);
  });
});

describe("a host that assembles its harnesses", () => {
  it("authors through each tag and checks against sources it can change", () => {
    const names = new Set(["review"]);
    const extra = { skill: ["lint"] };
    const owned = {
      covers: (kind: string) => kind === "agent",
      has: (_kind: string, name: string) => name === "reviewer",
    };
    const host = assemble({
      dialects: { claude: claudeCode, codex, pi },
      sources: [{ skill: names }, { command: ["mine"] }],
    });

    const tagged = host.claude`Review @${"src/auth"} with /review.`;
    expect(tagged.text, "tagged text").toBe("Review @src/auth with /review.");
    expect(tagged.dialect, "tag dialect").toBe(claudeCode);
    expect(host.codex.dialect, "codex tag").toBe(codex);
    expect(
      host.pi("/mine now").references[0],
      "plain text in pi"
    ).toMatchObject({ arguments: "now", kind: "command", name: "mine" });
    expect(host.surface, "default surface").toBe("message");
    expect(host.strict, "default strict").toBe(false);

    const live = assemble({
      dialects: {},
      sources: [{ skill: (name) => names.has(name) }],
    });
    names.add("later");
    expect(host.has("skill", "later"), "listed names are read once").toBe(
      false
    );
    expect(live.has("skill", "later"), "a predicate is read live").toBe(true);

    const pending = host.claude`Run /review then /lint and @"reviewer (agent)"`;
    expect(
      reading(pending).diagnostics,
      "before lint and reviewer are known"
    ).toEqual(["error unresolved-reference /lint"]);
    host.add(extra).add(extra).add(owned);
    expect(host.covers("agent"), "added agent source").toBe(true);
    expect(pending.ok, "diagnostics read live").toBe(true);
    const unknownAgent = host.claude`ask @"nobody (agent)"`;
    expect(reading(unknownAgent).diagnostics, "owned source checks").toEqual([
      'error unresolved-reference @"nobody (agent)"',
    ]);

    expect(host.remove(extra), "first registration removed").toBe(true);
    expect(host.has("skill", "lint"), "second registration remains").toBe(true);
    expect(host.remove(extra), "second registration removed").toBe(true);
    expect(host.remove(extra), "nothing left to remove").toBe(false);
    expect(pending.ok, "lint unknown again").toBe(false);
    expect(host.remove(owned), "source removed by identity").toBe(true);
    expect(host.remove(owned), "source already removed").toBe(false);
    expect(unknownAgent.ok, "agents no longer covered").toBe(true);

    const portable = prompt`Use $review and ${"$review"}`;
    expect(
      reading(host.render(portable, claudeCode)),
      "render with siblings"
    ).toEqual({
      diagnostics: ["error foreign-notation $review"],
      references: ["skill /review symbol", "argument $review text"],
    });
    expect(host.render("$review it").text, "render a string in foundry").toBe(
      "$review it"
    );
    expect(
      host.render("$other", codex, { sources: { skill: ["other"] } }).ok,
      "extra names"
    ).toBe(true);
    expect(
      host.render("$other", codex, { sources: owned }).ok,
      "extra source"
    ).toBe(false);
    expect(
      host.render("$ARGUMENTS", claudeCode, { surface: "template" })
        .diagnostics,
      "template surface"
    ).toEqual([]);
    expect(
      () => host.render("$other", codex, { strict: true }),
      "strict override"
    ).toThrow('Codex prompt has 1 error: Unknown skill "other".');

    host.strict = true;
    expect(() => host.codex`$nope`, "strict host").toThrow(PromptError);
    expect(host.codex`$review ${ref.agent("x")}`.ok, "warnings pass").toBe(
      true
    );
    host.strict = false;

    const templates = assemble({
      dialects: { claude: claudeCode },
      strict: true,
      surface: "template",
    });
    expect(templates.claude`$ARGUMENTS`.surface, "template host").toBe(
      "template"
    );
    expect(templates.claude`$ARGUMENTS`.diagnostics, "no warning").toEqual([]);
    expect(
      () => assemble({ dialects: { add: claudeCode } }),
      "reserved name"
    ).toThrow('"add" is reserved on prompts; name the dialect something else.');
  });
});

describe("diagnostics", () => {
  it("names every way a harness would read a prompt differently from the author", () => {
    const sources = { agent: ["reviewer"], skill: ["review"] };
    const host = assemble({ dialects: { claude: claudeCode, codex, pi } });
    const cases: [string, readonly Diagnostic[], unknown[][]][] = [
      [
        "template-only in a message",
        host.claude`Use $ARGUMENTS here`.diagnostics,
        [
          [
            "template-only",
            "warning",
            'Claude Code substitutes "$ARGUMENTS" only inside a skill or template file; in a message it is sent as literal text.',
          ],
        ],
      ],
      [
        "consumed by the harness",
        host.codex`!git status`.diagnostics,
        [
          [
            "consumed-by-harness",
            "warning",
            'Codex handles "!git status" itself; the model does not receive this message.',
          ],
        ],
      ],
      [
        "unknown built-in",
        check(codex, ["/nope"]),
        [
          [
            "consumed-by-harness",
            "warning",
            'Codex handles "/nope" itself; the model does not receive this message.',
          ],
          ["unresolved-reference", "error", 'Unknown command "nope".'],
        ],
      ],
      [
        "unknown variable",
        check(claudeCode, ["${NOPE}"], { surface: "template" }),
        [["unresolved-reference", "error", 'Unknown variable "NOPE".']],
      ],
      [
        "another harness's sigil",
        check(claudeCode, ["Please $review this"], {
          siblings: HARNESSES,
          sources,
        }),
        [
          [
            "foreign-notation",
            "error",
            '"$review" is Foundry notation; Claude Code reads a skill as "/review".',
          ],
        ],
      ],
      [
        "a sigil with no counterpart",
        check(codex, ['ask @"reviewer (agent)"'], {
          siblings: HARNESSES,
          sources,
        }),
        [
          [
            "foreign-notation",
            "error",
            '"@"reviewer (agent)"" is Foundry notation; Codex has no notation for an agent.',
          ],
        ],
      ],
      [
        "a harness sigil in a direct prompt",
        check(direct, ["Use /review here"], {
          siblings: [claudeCode, codex, pi],
          sources,
        }),
        [
          [
            "foreign-notation",
            "error",
            '"/review" is Claude Code notation; Direct has no notation for a skill.',
          ],
        ],
      ],
      [
        "a skill read back as a command",
        host.claude`${ref.skill("review")} src/`.diagnostics,
        [
          [
            "misread-reference",
            "error",
            'Claude Code reads "/review" as the command "review" here, not the skill "review" as written.',
          ],
          [
            "consumed-by-harness",
            "warning",
            'Claude Code handles "/review" itself; the model does not receive this message.',
          ],
        ],
      ],
      [
        "a command read back as a skill",
        host.claude`${ref.command("deploy")}`.diagnostics,
        [
          [
            "misread-reference",
            "error",
            'Claude Code reads "/deploy" as the skill "deploy" here, not the command "deploy" as written.',
          ],
        ],
      ],
      [
        "a template read back as a built-in",
        host.pi`${ref.template("clear")}`.diagnostics,
        [
          [
            "misread-reference",
            "error",
            'Pi reads "/clear" as the command "clear" here, not the template "clear" as written.',
          ],
          [
            "consumed-by-harness",
            "warning",
            'Pi handles "/clear" itself; the model does not receive this message.',
          ],
        ],
      ],
      [
        "a skill read back as arguments",
        prompt`${ref.skill("ARGUMENTS")}`.render(foundry, {
          surface: "template",
        }).diagnostics,
        [
          [
            "misread-reference",
            "error",
            'Foundry reads "$ARGUMENTS" as an argument here, not the skill "ARGUMENTS" as written.',
          ],
        ],
      ],
      [
        "a named argument read back as a skill",
        host.codex`Use ${ref.argument("files")}`.diagnostics,
        [
          [
            "misread-reference",
            "error",
            'Codex reads "$files" as the skill "files" here, not an argument as written.',
          ],
        ],
      ],
      [
        "a reference glued to a word",
        host.claude`see${ref.skill("review")}`.diagnostics,
        [
          [
            "unsupported-reference",
            "warning",
            'Claude Code does not read "/review" as a reference where it sits; it is sent as plain text.',
          ],
        ],
      ],
      [
        "no notation for the kind",
        host.codex`Ask ${ref.agent("reviewer")} to look.`.diagnostics,
        [
          [
            "unsupported-reference",
            "warning",
            'Codex has no notation for an agent reference; "agent "reviewer"" was written as plain text.',
          ],
        ],
      ],
      [
        "only at the start",
        prompt`Please use $pdf now`.render(pi).diagnostics,
        [
          [
            "unsupported-reference",
            "warning",
            'Pi only reads a skill reference at the start of a prompt; "skill "pdf"" was written as plain text.',
          ],
        ],
      ],
      [
        "prose for a name nobody has",
        prompt`Ask ${ref.agent("ghost")}`.render(direct, { sources })
          .diagnostics,
        [["unresolved-reference", "error", 'Unknown agent "ghost".']],
      ],
      [
        "findings in order of position",
        check(claudeCode, ["/clear $ARGUMENTS"]),
        [
          [
            "consumed-by-harness",
            "warning",
            'Claude Code handles "/clear" itself; the model does not receive this message.',
          ],
          [
            "template-only",
            "warning",
            'Claude Code substitutes "$ARGUMENTS" only inside a skill or template file; in a message it is sent as literal text.',
          ],
        ],
      ],
      [
        "nothing to question without a catalog",
        check(claudeCode, ['/nope and @"nobody (agent)"', " later"]),
        [],
      ],
    ];
    for (const [label, found, expected] of cases) {
      expect(findings(found), label).toEqual(expected);
    }
  });
});

describe("an editor reading a template literal", () => {
  it("highlights, lints, and points back at the source it read", () => {
    const raw = "Run \\${CLAUDE_SKILL_DIR}/x on @";
    const chunks = [
      "Run ${CLAUDE_SKILL_DIR}/x on @",
      " with $review and /",
      "",
    ];
    const parser = new Parser(claudeCode);
    const tokens = parser.tokenizeTemplate(chunks);
    expect(
      tokens.map((token) => [token.kind, token.text]),
      "tokens"
    ).toEqual([
      ["text", "Run "],
      ["variable", "${CLAUDE_SKILL_DIR}"],
      ["text", "/x on @"],
      ["hole", ""],
      ["text", " with "],
      ["argument", "$review"],
      ["text", " and /"],
      ["hole", ""],
    ]);
    expect(tokens[3]?.span, "hole span").toEqual({ end: 30, start: 30 });
    expect(
      tokens.map((token) => HIGHLIGHT_SCOPES[token.kind]),
      "scopes"
    ).toEqual([
      "text.prompt",
      "variable.other.constant.environment.prompt",
      "text.prompt",
      "meta.embedded.expression.prompt",
      "text.prompt",
      "variable.parameter.argument.prompt",
      "text.prompt",
      "meta.embedded.expression.prompt",
    ]);
    expect(
      Object.values(HIGHLIGHT_SCOPES).every((scope) =>
        PROMPT_SCOPE.test(scope)
      ),
      "every scope"
    ).toBe(true);
    expect(
      parser.tokenizeTemplate(["", "/clear"]).map((token) => token.kind),
      "start only in the first chunk"
    ).toEqual(["hole", "skill"]);

    const text = "/review @a.ts then $x and plain";
    const whole = parser.tokenize(text);
    expect(
      whole.map((token) => slice(text, token.span)),
      "tokens cover the text"
    ).toEqual(whole.map((token) => token.text));
    expect(whole.at(-1)?.span.end, "tokens reach the end").toBe(text.length);

    const found = check(claudeCode, chunks, {
      siblings: HARNESSES,
      sources: { skill: ["review"] },
    });
    expect(
      found.map((item) => [item.code, slice(chunks.join(""), item.span)]),
      "lint"
    ).toEqual([
      ["template-only", "${CLAUDE_SKILL_DIR}"],
      ["foreign-notation", "$review"],
    ]);
    const toRaw = cookedToRaw(raw);
    const [variable] = found;
    expect(
      variable &&
        raw.slice(toRaw(variable.span.start), toRaw(variable.span.end)),
      "raw source of the finding"
    ).toBe("\\${CLAUDE_SKILL_DIR}");
    expect(
      check(claudeCode, ["$review"], {
        siblings: [foundry, codex],
        sources: { skill: ["review"] },
      }).length,
      "one finding for two siblings"
    ).toBe(1);
    expect(
      check(codex, ["$review"], {
        sources: {
          covers: (kind) => kind === "skill",
          has: (_kind, name) => name === "review",
        },
      }),
      "a source object"
    ).toEqual([]);
  });
});

describe("a harness of one's own", () => {
  it("is composed from notations and writes what it cannot spell as prose", () => {
    const server: Notation = {
      consumes: false,
      id: "desk/server",
      kind: "mcp",
      match(text, at) {
        const matched = SERVER.exec(text.slice(at));
        return matched?.[1] === undefined
          ? null
          : {
              end: at + matched[0].length,
              reference: { kind: "mcp", name: matched[1] },
            };
      },
      position: "anywhere",
      surface: "message",
    };
    const desk = new Dialect({
      fallback: {
        agent: (reference) =>
          reference.kind === "agent" ? `[delegate:${reference.name}]` : "",
        mcp: (reference) =>
          reference.kind === "mcp" ? `mcp:${reference.name}` : "",
      },
      id: "desk",
      known: { variable: ["DESK_HOME"] },
      label: "Desk",
      notations: [
        notation.escape({ id: "desk/escape", sequence: "##" }),
        notation.invocation({
          id: "desk/command",
          kind: "command",
          known: true,
          position: "start",
          sigil: "::",
        }),
        notation.invocation({ id: "desk/skill", kind: "skill", sigil: "#" }),
        server,
        notation.mention({ id: "desk/file", sigil: "~" }),
        notation.variable({ id: "desk/variable" }),
        notation.placeholder({ forms: ["indexed", "rest"], id: "desk/arg" }),
        notation.inlineShell({ id: "desk/inline" }),
        notation.shellLine({ id: "desk/shell" }),
      ],
    });

    expect(desk.notation("desk/skill")?.kind, "notation by id").toBe("skill");
    expect(desk.notation("missing"), "unknown notation").toBeUndefined();
    expect(desk.write(ref.argument(1)), "indexed").toBe("$ARGUMENTS[1]");
    expect(desk.write(ref.argument()), "rest").toBe("$@");
    expect(desk.write(ref.argument("name")), "no named form").toBeNull();
    const named = new Dialect({
      id: "named",
      label: "Named",
      notations: [notation.placeholder({ forms: ["named"], id: "named/arg" })],
    });
    expect(
      [ref.argument(), ref.argument(1), ref.argument("name")].map((item) =>
        named.write(item)
      ),
      "named form only"
    ).toEqual([null, null, "$name"]);
    expect(desk.write(ref.shell("ls"), { atStart: false }), "inline").toBe(
      "!`ls`"
    );
    expect(desk.write(ref.file("a.ts")), "mention sigil").toBe("~a.ts");
    expect(
      desk.fallbackFor(ref.command("sync"), { atStart: false }),
      "default prose"
    ).toBe('command "sync"');

    const host = assemble({
      dialects: { claude: claudeCode, desk },
      sources: [{ command: ["sync"], mcp: ["github"], skill: ["review"] }],
    });
    const sync = host.desk`::sync now`;
    expect(reading(sync), "known command").toEqual({
      diagnostics: ["warning consumed-by-harness ::sync"],
      references: ["command ::sync text"],
    });
    expect(
      host.desk`::other`.references[0]?.kind,
      "unknown command falls through"
    ).toBeUndefined();
    const use = host.desk`Use #review on ~src/ with ##1, \${DESK_HOME}, ${ref.agent("bot")} and mcp:github`;
    expect(use.text, "desk text").toBe(
      "Use #review on ~src/ with ##1, ${DESK_HOME}, [delegate:bot] and mcp:github"
    );
    expect(reading(use), "desk reading").toEqual({
      diagnostics: [
        "warning template-only ${DESK_HOME}",
        "warning unsupported-reference [delegate:bot]",
      ],
      references: [
        "skill #review text",
        "file ~src/ text",
        "variable ${DESK_HOME} text",
        "mcp mcp:github text",
      ],
    });
    expect(host.desk`#nope`.ok, "custom notation is checked").toBe(false);

    const jira = host.desk`see ${ref.mcp("jira")}`;
    expect(jira.text, "fallback read back by a read-only notation").toBe(
      "see mcp:jira"
    );
    expect(findings(jira.diagnostics), "unknown name reported once").toEqual([
      [
        "unsupported-reference",
        "warning",
        'Desk has no notation for an mcp reference; "mcp:jira" was written as plain text.',
      ],
      ["unresolved-reference", "error", 'Unknown mcp "jira".'],
    ]);

    const spoken = new Dialect({
      fallback: (reference) => `<${reference.kind}>`,
      id: "spoken",
      label: "Spoken",
      notations: [],
      prose: true,
    });
    const said = prompt`Ask ${ref.agent("bot")} about @README.md`.render(
      spoken
    );
    expect(said.text, "one fallback for every kind").toBe(
      "Ask <agent> about <file>"
    );
    expect(said.diagnostics, "prose raises no warnings").toEqual([]);
  });
});

describe("prompt.skill", () => {
  it("preserves YAML frontmatter verbatim, parses and renders the body on the template surface", () => {
    const skill = prompt.skill`
---
name: security-review
description: Check @team/security and $HOME policies before shipping
---
$code-review $ARGUMENTS
Read @AGENTS.md, ask ${reviewer}, run !\`git diff\`, and check \${CLAUDE_SKILL_DIR}.
`;

    expect(isPrompt(skill), "is a Prompt").toBe(true);
    expect(skill.surface, "template surface").toBe("template");
    expect(skill.frontmatter, "frontmatter preserved verbatim").toBe(
      "\n---\nname: security-review\ndescription: Check @team/security and $HOME policies before shipping\n---\n"
    );
    expect(skill.references, "frontmatter sigils are not parsed").toEqual([
      { kind: "skill", name: "code-review" },
      { kind: "argument", selector: { by: "all" } },
      { kind: "file", path: "AGENTS.md" },
      { kind: "agent", name: "reviewer" },
      { command: "git diff", kind: "shell" },
      { kind: "variable", name: "CLAUDE_SKILL_DIR" },
    ]);
    expect(skill.text, "portable text includes frontmatter").toBe(
      [
        "",
        "---",
        "name: security-review",
        "description: Check @team/security and $HOME policies before shipping",
        "---",
        "$code-review $ARGUMENTS",
        'Read @AGENTS.md, ask @"reviewer (agent)", run !`git diff`, and check ${CLAUDE_SKILL_DIR}.',
        "",
      ].join("\n")
    );

    const inClaude = skill.render(claudeCode, { sources: catalog });
    expect(inClaude.surface, "defaults to template surface").toBe("template");
    expect(inClaude.text, "claude rendering").toBe(
      [
        "",
        "---",
        "name: security-review",
        "description: Check @team/security and $HOME policies before shipping",
        "---",
        "/code-review $ARGUMENTS",
        'Read @AGENTS.md, ask @"reviewer (agent)", run !`git diff`, and check ${CLAUDE_SKILL_DIR}.',
        "",
      ].join("\n")
    );
    expect(inClaude.diagnostics, "no template-only warnings in claude").toEqual(
      []
    );
    const bodyOffset = skill.frontmatter?.length ?? 0;
    expect(
      inClaude.tokens.find((token) => token.kind === "skill")?.span,
      "token spans are offset past frontmatter"
    ).toEqual({
      end: bodyOffset + "/code-review".length,
      start: bodyOffset,
    });

    const inPi = skill.render(pi, { sources: catalog });
    expect(
      inPi.text.slice(bodyOffset).startsWith("/skill:code-review $@"),
      "first body line has atStart: true for Pi"
    ).toBe(true);

    const inCodex = skill.render(codex, { sources: catalog });
    expect(
      inCodex.text.slice(bodyOffset).startsWith("$code-review $ARGUMENTS"),
      "codex skill + arguments"
    ).toBe(true);

    const inOpenCode = skill.render(opencode, { sources: catalog });
    expect(
      inOpenCode.text.slice(bodyOffset),
      "opencode renders bare agent, shell, and arguments, with prose fallback for skill"
    ).toBe(
      [
        'skill "code-review" $ARGUMENTS',
        "Read @AGENTS.md, ask @reviewer, run !`git diff`, and check `CLAUDE_SKILL_DIR`.",
        "",
      ].join("\n")
    );

    const inDirect = skill.render(direct, { sources: catalog });
    expect(inDirect.text.slice(bodyOffset), "direct prose rendering").toBe(
      [
        'skill "code-review" arguments',
        'Read `AGENTS.md`, ask agent "reviewer", run `git diff`, and check `CLAUDE_SKILL_DIR`.',
        "",
      ].join("\n")
    );

    const bodyOnly = prompt.skill("Use $code-review with $ARGUMENTS");
    expect(bodyOnly.frontmatter, "no frontmatter").toBeUndefined();
    expect(bodyOnly.surface, "string call is also template surface").toBe(
      "template"
    );
    expect(
      bodyOnly.render(claudeCode, { sources: catalog }).diagnostics,
      "no template-only warning"
    ).toEqual([]);

    const nested = prompt`Follow:\n${skill}`;
    expect(
      nested.text.includes("---"),
      "nesting splices body segments without duplicating frontmatter"
    ).toBe(false);

    const same = prompt.skill`
---
name: security-review
description: Check @team/security and $HOME policies before shipping
---
$code-review $ARGUMENTS
Read @AGENTS.md, ask ${reviewer}, run !\`git diff\`, and check \${CLAUDE_SKILL_DIR}.
`;
    expect(skill.equals(same), "equal skill prompts share fingerprint").toBe(
      true
    );
    expect(
      bodyOnly.equals(prompt("Use $code-review with $ARGUMENTS")),
      "template surface differs from message surface in fingerprint"
    ).toBe(false);

    const checked = check(foundry, [skill.text], {
      frontmatter: true,
      sources: { agent: ["reviewer"], skill: ["lint"] },
      surface: "template",
    });
    expect(
      checked.map((item) => [item.code, slice(skill.text, item.span)]),
      "check skips frontmatter and reports accurate body spans"
    ).toEqual([["unresolved-reference", "$code-review"]]);

    expect(frontmatterLength("---\nname: x\n---\nbody"), "crlf/lf").toBe(16);
    expect(frontmatterLength("plain body"), "no frontmatter").toBe(0);
    expect(frontmatterLength("---\nunclosed"), "unclosed frontmatter").toBe(0);
    expect(
      frontmatterLength("---\n---\n$code-review\n---\n$lint"),
      "empty YAML closes at second delimiter, not horizontal rule"
    ).toBe(8);
    expect(
      frontmatterLength("\n\n--- \nname: x\n--- \nbody"),
      "multiple leading blank lines and trailing spaces on delimiters"
    ).toBe(20);
    expect(
      frontmatterLength("---\nname: x\n---oops\nbody"),
      "malformed closing delimiter is ignored"
    ).toBe(0);

    const dynamicName = "dynamic-review";
    const interpolated = prompt.skill`
---
name: ${dynamicName}
description: Ignore $ghost in metadata
---
$code-review $ARGUMENTS
`;
    expect(interpolated.frontmatter, "interpolated frontmatter captured").toBe(
      "\n---\nname: dynamic-review\ndescription: Ignore $ghost in metadata\n---\n"
    );
    expect(
      interpolated.references,
      "interpolated frontmatter is not parsed as body"
    ).toEqual([
      { kind: "skill", name: "code-review" },
      { kind: "argument", selector: { by: "all" } },
    ]);
    expect(
      interpolated
        .render(pi, { sources: catalog })
        .text.slice(interpolated.frontmatter?.length ?? 0)
        .startsWith("/skill:code-review $@"),
      "interpolated frontmatter preserves atStart on first body line"
    ).toBe(true);

    const trailingOnClose = prompt.skill`---
name: x
---${"hello"}`;
    expect(
      trailingOnClose.frontmatter,
      "interpolation glued to closing delimiter is not frontmatter"
    ).toBeUndefined();

    const emptyYaml = prompt.skill("---\n---\n$code-review\n---\n$lint");
    expect(emptyYaml.frontmatter, "empty YAML frontmatter").toBe("---\n---\n");
    expect(emptyYaml.references, "body references after empty YAML").toEqual([
      { kind: "skill", name: "code-review" },
      { kind: "skill", name: "lint" },
    ]);

    const checkedInterpolated = check(
      foundry,
      ["---\nname: ", "\ndescription: $ghost\n---\n$missing"],
      {
        frontmatter: true,
        sources: { skill: ["lint"] },
        surface: "template",
      }
    );
    expect(
      checkedInterpolated.map((item) => [
        item.code,
        slice("---\nname: \ndescription: $ghost\n---\n$missing", item.span),
      ]),
      "check skips interpolated frontmatter with exact body span"
    ).toEqual([["unresolved-reference", "$missing"]]);
  });
});
