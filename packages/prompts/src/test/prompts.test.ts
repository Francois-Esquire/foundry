import { describe, expect, it } from "vitest";

import {
  assemble,
  Dialect,
  direct,
  foundry,
  HIGHLIGHT_SCOPES,
  isPrompt,
  notation,
  Parser,
  Prompt,
  PromptError,
  prompt,
  RenderedPrompt,
  ref,
} from "..";
import { claudeCode } from "../providers/claude-code";
import { codex } from "../providers/codex";
import { pi } from "../providers/pi";

const prompts = assemble({
  dialects: { claude: claudeCode, codex, pi },
});

const PROMPT_SCOPE = /\.prompt$/;
const MANY_REFERENCES = 32_000;
const LINEAR_TIME_BUDGET_MS = 1000;

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("composable Prompt Value Object", () => {
  it("parses Foundry syntax ($skill, @file, agent) directly without ref and translates across dialects", () => {
    const review = prompt`$inspect on @AGENTS.md and ask @"reviewer (agent)"`;

    expect(review).toBeInstanceOf(Prompt);
    expect(isPrompt(review)).toBe(true);
    expect(review.references).toEqual([
      { kind: "skill", name: "inspect" },
      { kind: "file", path: "AGENTS.md" },
      { kind: "agent", name: "reviewer" },
    ]);
    expect(review.render(foundry).text).toBe(
      '$inspect on @AGENTS.md and ask @"reviewer (agent)"'
    );
    expect(review.text).toBe(
      '$inspect on @AGENTS.md and ask @"reviewer (agent)"'
    );
    expect(String(review)).toBe(
      '$inspect on @AGENTS.md and ask @"reviewer (agent)"'
    );
    expect(review.render(claudeCode).text).toBe(
      '/inspect on @AGENTS.md and ask @"reviewer (agent)"'
    );
    expect(review.render(codex).text).toBe(
      '$inspect on @AGENTS.md and ask agent "reviewer"'
    );
    expect(review.render(pi).text).toBe(
      '/skill:inspect on @AGENTS.md and ask agent "reviewer"'
    );
    expect(review.render(direct).text).toBe(
      'skill "inspect" on `AGENTS.md` and ask agent "reviewer"'
    );
    expect(review.render(direct).diagnostics).toEqual([]);
  });

  it("keeps interpolated runtime strings literal instead of parsing Foundry sigils from them", () => {
    const dynamic = "$not-a-skill @not-a-file";
    const built = prompt`Use $inspect for ${dynamic}`;
    expect(built.references).toEqual([{ kind: "skill", name: "inspect" }]);
    expect(built.render(claudeCode).text).toBe(
      "Use /inspect for $not-a-skill @not-a-file"
    );
  });

  it("accepts structural and parser-produced PromptReference interpolations without branding", () => {
    const [parsed] = prompt`Use $inspect`.render(foundry).references;
    expect(parsed).toBeDefined();
    const reinterpolated = prompt`Again ${parsed as never} and ${{ kind: "skill", name: "lint" }}`;
    expect(reinterpolated.render(claudeCode).text).toBe(
      "Again /inspect and /lint"
    );
  });

  it("composes nested prompts without flattening inner references prematurely", () => {
    const header = prompt`Use $inspect on @AGENTS.md.`;
    const body = prompt`Ask @"reviewer (agent)" and consult ${ref.mcp("github")}.`;
    const combined = prompt`${header}\n${body}`;

    expect(combined.references).toEqual([
      { kind: "skill", name: "inspect" },
      { kind: "file", path: "AGENTS.md" },
      { kind: "agent", name: "reviewer" },
      { kind: "mcp", name: "github" },
    ]);
    expect(combined.render(claudeCode).text).toBe(
      'Use /inspect on @AGENTS.md.\nAsk @"reviewer (agent)" and consult MCP server "github".'
    );
    expect(combined.render(codex).text).toBe(
      'Use $inspect on @AGENTS.md.\nAsk agent "reviewer" and consult MCP server "github".'
    );
    expect(combined.render(direct).text).toBe(
      'Use skill "inspect" on `AGENTS.md`.\nAsk agent "reviewer" and consult MCP server "github".'
    );
  });

  it("provides deterministic structural identity without exposing host-specific keys", () => {
    const a = prompt`Use $inspect on ${"AGENTS.md"}`;
    const b = prompt`${prompt`Use ${ref.skill("inspect")}`} on AGENTS.md`;
    const c = prompt`Use $other on AGENTS.md`;

    expect(a.equals(b)).toBe(true);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.equals(c)).toBe(false);
    expect("key" in a).toBe(false);
  });

  it("validates unresolved references even when rendering with direct or fallback prose", () => {
    const ask = prompt`Use $missing and ask @"ghost (agent)"`;
    const inDirect = ask.render(direct, {
      sources: { agent: ["reviewer"], skill: ["inspect"] },
    });
    expect(inDirect.ok).toBe(false);
    expect(inDirect.diagnostics.map((d) => [d.code, d.message])).toEqual([
      ["unresolved-reference", 'Unknown skill "missing".'],
      ["unresolved-reference", 'Unknown agent "ghost".'],
    ]);

    const inCodex = ask.render(codex, {
      sources: { agent: ["reviewer"], skill: ["missing"] },
    });
    expect(inCodex.ok).toBe(false);
    expect(inCodex.diagnostics.map((d) => d.code)).toEqual([
      "unsupported-reference",
      "unresolved-reference",
    ]);
  });

  it("renders Pi start-only skills cleanly as semantic fallback mid-sentence instead of broken /skill: text", () => {
    const mid = prompt`Please use $pdf now`;
    const rendered = mid.render(pi);
    expect(rendered.text).toBe('Please use skill "pdf" now');
    expect(rendered.references).toEqual([]);
    expect(rendered.diagnostics).toEqual([
      expect.objectContaining({
        code: "unsupported-reference",
        message:
          'Pi only reads a skill reference at the start of a prompt; "skill "pdf"" was written as plain text.',
        severity: "warning",
      }),
    ]);

    const leading = prompt`$pdf now`.render(pi);
    expect(leading.text).toBe("/skill:pdf now");
    expect(leading.diagnostics).toEqual([]);
    expect(leading.references).toEqual([
      expect.objectContaining({
        arguments: "now",
        kind: "skill",
        name: "pdf",
        origin: "symbol",
      }),
    ]);
  });

  it("supports custom per-kind dialect fallbacks", () => {
    const custom = new Dialect({
      fallback: {
        agent: (reference) =>
          reference.kind === "agent" ? `[delegate:${reference.name}]` : "",
      },
      id: "custom-api",
      label: "Custom API",
      notations: [],
      prose: true,
    });
    const rendered =
      prompt`Ask ${ref.agent("reviewer")} about ${ref.file("README.md")}`.render(
        custom
      );
    expect(rendered.text).toBe("Ask [delegate:reviewer] about `README.md`");
    expect(rendered.diagnostics).toEqual([]);
  });

  it("supports strict mode on Prompt.render", () => {
    const broken = prompt`${ref.skill("review")} src/`;
    expect(() => broken.render(claudeCode, { strict: true })).toThrow(
      PromptError
    );
  });
});

describe("authoring with assembled prompts", () => {
  it("returns a RenderedPrompt whose text is what the harness receives", () => {
    const target = "src/auth";
    const review = prompts.claude`Review @${target} with /code-review.`;
    expect(review).toBeInstanceOf(RenderedPrompt);
    expect(review.text).toBe("Review @src/auth with /code-review.");
    expect(String(review)).toBe(review.text);
    expect(review.references.map((r) => r.kind)).toEqual(["file", "skill"]);
    expect(review.dialect).toBe(claudeCode);
    expect(review.diagnostics).toEqual([]);
    expect(review.ok).toBe(true);
  });

  it("authors from plain text too", () => {
    const review = prompts.codex("use $review");
    expect(review.references[0]).toMatchObject({
      kind: "skill",
      name: "review",
    });
    expect(prompts.pi.dialect).toBe(pi);
  });

  it("writes a typed reference in each dialect's own notation", () => {
    const skill = ref.skill("code-review");
    expect(prompts.claude`Use ${skill}.`.text).toBe("Use /code-review.");
    expect(prompts.codex`Use ${skill}.`.text).toBe("Use $code-review.");
    expect(prompts.pi`${skill}`.text).toBe("/skill:code-review");
    expect(prompts.claude`${ref.agent("reviewer")} go`.text).toBe(
      '@"reviewer (agent)" go'
    );
    expect(
      prompts.claude`${ref.argument(1)} ${ref.argument("name")}`.text
    ).toBe("$1 $name");
    expect(prompts.codex`${ref.argument()}`.text).toBe("$ARGUMENTS");
    expect(prompts.claude`${ref.variable("CLAUDE_SKILL_DIR")}`.text).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: harness variable syntax, not a JS placeholder.
      "${CLAUDE_SKILL_DIR}"
    );
  });

  it("warns when a dialect cannot write a reference, using semantic fallback text", () => {
    const ask = prompts.codex`Ask ${ref.agent("reviewer")} to look.`;
    expect(ask.text).toBe('Ask agent "reviewer" to look.');
    expect(ask.diagnostics).toEqual([
      expect.objectContaining({
        code: "unsupported-reference",
        message:
          'Codex has no notation for an agent reference; "agent "reviewer"" was written as plain text.',
        severity: "warning",
        span: { end: 20, start: 4 },
      }),
    ]);
    expect(ask.ok).toBe(true);
  });

  it("uses cooked strings so \\${ writes a literal substitution", () => {
    const run = prompts.claude`Run \${CLAUDE_SKILL_DIR}/x and !\`git status\``;
    // biome-ignore lint/suspicious/noTemplateCurlyInString: harness variable syntax, not a JS placeholder.
    expect(run.text).toBe("Run ${CLAUDE_SKILL_DIR}/x and !`git status`");
    expect(run.references.map((r) => r.kind)).toEqual(["variable", "shell"]);
  });

  it("renders a Prompt through assemble.render using assembled sources and siblings", () => {
    const mine = assemble({
      dialects: { claude: claudeCode, codex },
      sources: [{ skill: ["review"] }],
    });
    const authored = prompt`Use $review and ${"$review"}`;
    const rendered = mine.render(authored, claudeCode);
    expect(rendered.text).toBe("Use /review and $review");
    expect(rendered.diagnostics).toEqual([
      expect.objectContaining({
        code: "foreign-notation",
        severity: "error",
      }),
    ]);
  });
});

describe("what exists", () => {
  it("reports unresolved references for covered kinds only", () => {
    const mine = assemble({
      dialects: { claude: claudeCode },
      sources: [{ agent: ["reviewer"], skill: (name) => name === "review" }],
    });
    expect(mine.claude`/review then @"reviewer (agent)" @any/file`.ok).toBe(
      true
    );
    const bad = mine.claude`/nope then @"nobody (agent)"`;
    expect(bad.diagnostics.map((d) => [d.code, d.message])).toEqual([
      ["unresolved-reference", 'Unknown skill "nope".'],
      ["unresolved-reference", 'Unknown agent "nobody".'],
    ]);
    expect(bad.ok).toBe(false);
  });

  it("reads diagnostics live, so a source added later resolves an earlier prompt", () => {
    const mine = assemble({
      dialects: { claude: claudeCode },
      sources: [{ skill: ["review"] }],
    });
    const later = mine.claude`/review and /lint`;
    expect(later.ok).toBe(false);
    mine.add({ skill: ["lint"] });
    expect(later.ok).toBe(true);
  });

  it("reads a listed iterable once and a predicate live", () => {
    const names = new Set(["a"]);
    const listed = assemble({ dialects: {}, sources: [{ skill: names }] });
    const live = assemble({
      dialects: {},
      sources: [{ skill: (name) => names.has(name) }],
    });
    names.add("b");
    expect(listed.has("skill", "b")).toBe(false);
    expect(live.has("skill", "b")).toBe(true);
  });

  it("resolves when any layer has the name and covers when any layer covers the kind", () => {
    const mine = assemble({
      dialects: {},
      sources: [{ skill: ["a"] }, { file: ["x.ts"], skill: ["b"] }],
    });
    expect(mine.covers("skill")).toBe(true);
    expect(mine.covers("file")).toBe(true);
    expect(mine.covers("agent")).toBe(false);
    expect(mine.has("skill", "a")).toBe(true);
    expect(mine.has("skill", "b")).toBe(true);
    expect(mine.has("skill", "c")).toBe(false);
  });

  it("extends a harness's built-in commands", () => {
    expect(prompts.codex`/mine`.ok).toBe(false);
    expect(prompts.claude`/mine`.references[0]?.kind).toBe("skill");
    const mine = assemble({
      dialects: { claude: claudeCode, codex, pi },
      sources: [{ command: ["mine"] }],
    });
    expect(mine.codex`/mine`.ok).toBe(true);
    for (const authored of [mine.claude`/mine`, mine.pi`/mine`]) {
      expect(authored.references[0]?.kind).toBe("command");
      expect(authored.ok).toBe(true);
    }
  });

  it("errors when a written reference is read back as something else", () => {
    const built = prompts.claude`${ref.skill("review")} src/`;
    expect(built.text).toBe("/review src/");
    expect(built.references[0]).toMatchObject({
      kind: "command",
      name: "review",
    });
    expect(built.diagnostics).toEqual([
      expect.objectContaining({
        code: "misread-reference",
        message:
          'Claude Code reads "/review" as the command "review" here, not the skill "review" as written.',
        reference: { kind: "skill", name: "review" },
        severity: "error",
        span: { end: 7, start: 0 },
      }),
      expect.objectContaining({ code: "consumed-by-harness" }),
    ]);
    expect(built.ok).toBe(false);
    expect(
      prompts.claude`${ref.command("deploy")}`.diagnostics[0]
    ).toMatchObject({
      code: "misread-reference",
      message:
        'Claude Code reads "/deploy" as the skill "deploy" here, not the command "deploy" as written.',
    });
    expect(prompts.pi`${ref.template("clear")}`.diagnostics[0]).toMatchObject({
      code: "misread-reference",
      message:
        'Pi reads "/clear" as the command "clear" here, not the template "clear" as written.',
    });
  });

  it("authors a prompt with many interpolated references in linear time", () => {
    const strings = Array.from({ length: MANY_REFERENCES + 1 }, () => " ");
    const template = Object.assign([...strings], { raw: strings });
    const skills = Array.from({ length: MANY_REFERENCES }, (_, index) =>
      ref.skill(index === 0 ? "first" : "review")
    );
    const started = performance.now();
    const built = prompts.claude(template, ...skills);
    const elapsed = performance.now() - started;
    expect(built.references).toHaveLength(MANY_REFERENCES);
    expect(built.references.every((item) => item.origin === "symbol")).toBe(
      true
    );
    expect(built.diagnostics).toEqual([]);
    expect(elapsed).toBeLessThan(LINEAR_TIME_BUDGET_MS);
  });

  it("tells a skill from a command of the same name by where it sits", () => {
    const mine = assemble({
      dialects: { claude: claudeCode },
      sources: [{ command: ["mine"], skill: ["mine"] }],
    });
    expect(mine.claude`${ref.skill("mine")}`.ok).toBe(false);
    expect(mine.claude`${ref.command("mine")}`.ok).toBe(true);
    const mid = mine.claude`use ${ref.skill("mine")}`;
    expect(mid.references[0]).toMatchObject({ kind: "skill", name: "mine" });
    expect(mid.ok).toBe(true);
  });

  it("merges authoring diagnostics with checking, ordered by position", () => {
    const mine = assemble({ dialects: { codex }, sources: [{ skill: [] }] });
    const mixed = mine.codex`$nope ${ref.agent("x")}`;
    expect(mixed.diagnostics.map((d) => d.code)).toEqual([
      "unresolved-reference",
      "unsupported-reference",
    ]);
  });

  it("reads prompts on the template surface when assembled for it", () => {
    const template = assemble({
      dialects: { claude: claudeCode },
      surface: "template",
    });
    expect(prompts.claude`$ARGUMENTS`.diagnostics[0]).toMatchObject({
      code: "template-only",
    });
    expect(template.claude`$ARGUMENTS`.diagnostics).toEqual([]);
    expect(template.claude`$ARGUMENTS`.surface).toBe("template");
  });
});

describe("strict", () => {
  it("throws from the tag when anything referenced is not present", () => {
    const strict = assemble({
      dialects: { claude: claudeCode },
      sources: [{ skill: ["review"] }],
      strict: true,
    });
    expect(strict.claude`/review`.ok).toBe(true);
    expect(() => strict.claude`/review then /nope`).toThrow(PromptError);
    const error = thrown(() => strict.claude`/nope`);
    expect(error).toBeInstanceOf(PromptError);
    const failure = error as PromptError;
    expect(failure.message).toBe(
      'Claude Code prompt has 1 error: Unknown skill "nope".'
    );
    expect(failure.prompt.text).toBe("/nope");
    expect(failure.diagnostics[0]?.code).toBe("unresolved-reference");
  });

  it("does not throw on warnings", () => {
    const strict = assemble({ dialects: { codex }, strict: true });
    expect(strict.codex`$ARGUMENTS ${ref.agent("x")}`.ok).toBe(true);
  });

  it("throws when a written reference is read back as something else", () => {
    const strict = assemble({ dialects: { claude: claudeCode }, strict: true });
    expect(() => strict.claude`${ref.skill("review")}`).toThrow(
      'Claude Code prompt has 1 error: Claude Code reads "/review" as the command "review" here, not the skill "review" as written.'
    );
  });

  it("can be switched on an assembled instance", () => {
    const mine = assemble({ dialects: { codex }, sources: [{ skill: [] }] });
    expect(mine.codex`$nope`.ok).toBe(false);
    mine.strict = true;
    expect(() => mine.codex`$nope`).toThrow(PromptError);
    mine.strict = false;
  });
});

describe("foreign notation", () => {
  const mine = assemble({
    dialects: { claude: claudeCode, codex, pi },
    sources: [{ agent: ["reviewer"], skill: ["review"] }],
  });

  it("reports a known skill written with another dialect's sigil, with the right spelling", () => {
    const wrong = mine.claude`Please $review this`;
    expect(wrong.diagnostics).toEqual([
      expect.objectContaining({
        code: "foreign-notation",
        message:
          '"$review" is Codex notation; Claude Code reads a skill as "/review".',
        severity: "error",
        span: { end: 14, start: 7 },
      }),
    ]);
    expect(wrong.ok).toBe(false);
    expect(mine.codex`Please /skill:review this`.ok).toBe(true);
    expect(mine.codex`/skill:review this`.diagnostics[0]).toMatchObject({
      code: "foreign-notation",
      message:
        '"/skill:review" is Pi notation; Codex reads a skill as "$review".',
    });
  });

  it("uses grammatically correct article when the own dialect has no notation for an agent", () => {
    expect(mine.codex`ask @"reviewer (agent)"`.diagnostics[0]?.message).toBe(
      '"@"reviewer (agent)"" is Claude Code notation; Codex has no notation for an agent.'
    );
  });

  it("stays quiet for names the host does not have and for agreeing readings", () => {
    expect(mine.claude`costs $5 and $unknown; see @src/x`.ok).toBe(true);
    expect(mine.claude`/review`.ok).toBe(true);
    expect(mine.pi`/skill:review now`.ok).toBe(true);
    expect(prompts.claude`$review`.ok).toBe(true);
  });
});

describe("assembling", () => {
  it("makes a tag per named dialect, including a composed one", () => {
    const custom = new Dialect({
      id: "custom",
      label: "Custom",
      notations: [
        notation.invocation({ id: "custom/skill", kind: "skill", sigil: "#" }),
        ...claudeCode.notations.filter((n) => n.kind === "file"),
      ],
    });
    const mine = assemble({
      dialects: { claude: claudeCode, custom },
      sources: [{ skill: ["review"] }],
    });
    const use = mine.custom`Use #review on @src/.`;
    expect(use.references).toEqual([
      expect.objectContaining({ kind: "skill", name: "review" }),
      expect.objectContaining({ kind: "file", path: "src/" }),
    ]);
    expect(use.ok).toBe(true);
    expect(mine.custom`#nope`.ok).toBe(false);
    expect(mine.claude`/review`.ok).toBe(true);
    expect(custom.write(ref.skill("review"))).toBe("#review");
  });

  it("refuses a dialect named after a utility", () => {
    expect(() => assemble({ dialects: { add: claudeCode } })).toThrow(
      '"add" is reserved on prompts; name the dialect something else.'
    );
  });
});

describe("tokens", () => {
  it("cover the whole text contiguously", () => {
    const text = "/review @a.ts then $x and plain";
    const tokens = new Parser(claudeCode).tokenize(text);
    expect(tokens[0]?.span.start).toBe(0);
    expect(tokens.at(-1)?.span.end).toBe(text.length);
    for (const [index, token] of tokens.entries()) {
      const previous = tokens[index - 1];
      if (previous) {
        expect(token.span.start).toBe(previous.span.end);
      }
      expect(text.slice(token.span.start, token.span.end)).toBe(token.text);
    }
  });

  it("map every kind to a highlight scope", () => {
    for (const token of new Parser(claudeCode).tokenize("/x @y $z")) {
      expect(HIGHLIGHT_SCOPES[token.kind]).toMatch(PROMPT_SCOPE);
    }
  });
});

describe("removing a source", () => {
  it("takes a source out by identity", () => {
    const skills = {
      covers: (kind: string) => kind === "skill",
      has: () => false,
    };
    const mine = assemble({ dialects: { claude: claudeCode } });
    mine.add(skills);
    const checked = mine.claude`/lint`;
    expect(checked.ok).toBe(false);
    expect(mine.remove(skills)).toBe(true);
    expect(checked.ok).toBe(true);
    expect(mine.remove(skills)).toBe(false);
  });

  it("removes plain-object PromptNames layers by identity", () => {
    const names = { skill: ["review"] };
    const mine = assemble({ dialects: { claude: claudeCode } });
    mine.add(names);
    const unresolved = mine.claude`/lint`;
    expect(mine.has("skill", "review")).toBe(true);
    expect(unresolved.ok).toBe(false);
    expect(mine.remove(names)).toBe(true);
    expect(mine.covers("skill")).toBe(false);
    expect(unresolved.ok).toBe(true);
    expect(mine.remove(names)).toBe(false);
  });

  it("removes repeated plain-object PromptNames registrations one at a time", () => {
    const names = { skill: ["review"] };
    const mine = assemble({ dialects: { claude: claudeCode } });
    mine.add(names).add(names);
    expect(mine.remove(names)).toBe(true);
    expect(mine.has("skill", "review")).toBe(true);
    expect(mine.remove(names)).toBe(true);
    expect(mine.covers("skill")).toBe(false);
    expect(mine.remove(names)).toBe(false);
  });
});
