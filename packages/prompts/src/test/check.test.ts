import { describe, expect, it } from "vitest";

import {
  assemble,
  check,
  cookedToRaw,
  Dialect,
  direct,
  isPromptReference,
  isSource,
  notation,
  Parser,
  prompt,
  REFERENCE,
  type Referenceable,
  ref,
  referenceOf,
} from "..";
import { claudeCode } from "../providers/claude-code";
import { codex } from "../providers/codex";
import { pi } from "../providers/pi";

const STOCK = [claudeCode, codex, pi] as const;
const prompts = assemble({ dialects: { claude: claudeCode, codex, pi } });

const MANY_REFERENCES = 32_000;
const LINEAR_TIME_BUDGET_MS = 1000;

describe("references by symbol", () => {
  const reviewer: Referenceable<"agent"> = {
    [REFERENCE]: () => ({ kind: "agent", name: "reviewer" }),
  };

  it("writes a value implementing the protocol in the dialect's notation", () => {
    const ask = prompts.claude`Ask ${reviewer} to look at @src/`;
    expect(ask.text).toBe('Ask @"reviewer (agent)" to look at @src/');
    expect(ask.references.map((r) => [r.kind, r.origin])).toEqual([
      ["agent", "symbol"],
      ["file", "text"],
    ]);
  });

  it("checks a symbolic reference against sources like any other", () => {
    const mine = assemble({
      dialects: { claude: claudeCode },
      sources: [{ agent: ["reviewer"] }],
    });
    expect(mine.claude`${reviewer}`.ok).toBe(true);
    expect(mine.claude`${ref.agent("nobody")}`.diagnostics[0]?.code).toBe(
      "unresolved-reference"
    );
  });

  it("tells branded references and Referenceables from arbitrary objects with a kind field", () => {
    expect(referenceOf(reviewer)).toEqual({ kind: "agent", name: "reviewer" });
    expect(referenceOf(ref.skill("x"))).toEqual({ kind: "skill", name: "x" });
    expect(referenceOf(ref.mcp("github"))).toEqual({
      kind: "mcp",
      name: "github",
    });
    expect(isPromptReference(ref.skill("x"))).toBe(true);
    expect(isPromptReference({ kind: "agent", name: "real" })).toBe(true);
    expect(isPromptReference({ kind: "custom", name: "fake" })).toBe(false);
    expect(isPromptReference({ kind: "file", name: "missing-path" })).toBe(
      false
    );
    expect(referenceOf({ id: "reviewer", kind: "agent" })).toBeNull();
    expect(referenceOf("text")).toBeNull();
    expect(referenceOf(3)).toBeNull();
    expect(referenceOf({})).toBeNull();
    expect(referenceOf(true)).toBeNull();
    expect(referenceOf(null)).toBeNull();
    expect(referenceOf({ kind: 1 })).toBeNull();
  });

  it("does not mistake a plain object with a kind field for an agent reference", () => {
    const fakeAgent = {
      id: "reviewer",
      kind: "agent",
      toString: () => "reviewer-obj",
    };
    const rendered = prompts.claude`Ask ${fakeAgent as never}`;
    expect(rendered.text).toBe("Ask reviewer-obj");
    expect(rendered.references).toEqual([]);
  });

  it("does not mistake Map or Set for a PromptSource", () => {
    expect(isSource(new Map() as never)).toBe(false);
    expect(isSource(new Set() as never)).toBe(false);
    expect(isSource({ has: () => true } as never)).toBe(false);
    expect(
      isSource({
        covers: () => true,
        has: () => true,
      })
    ).toBe(true);
  });

  it("requires explicit .text instead of accepting a RenderedPrompt as an interpolation", () => {
    const inner = prompts.claude`look at @src/a.ts`;
    // @ts-expect-error: nest a Prompt instead of a RenderedPrompt to avoid leaking dialect syntax.
    const invalid = () => prompt`Use ${inner}`;
    expect(typeof invalid).toBe("function");
    const outer = prompts.claude`Use ${inner.text}`;
    expect(outer.text).toBe("Use look at @src/a.ts");
    expect(outer.diagnostics).toEqual([]);
    expect(outer.references).toEqual([
      expect.objectContaining({
        kind: "file",
        origin: "text",
        path: "src/a.ts",
      }),
    ]);
  });

  it("preserves nested Prompt Value Object references without flattening them prematurely", () => {
    const inner = prompt`Use ${ref.skill("review")} on ${ref.file("src/a.ts")}`;
    const outer = prompts.codex`First: ${inner}`;
    expect(outer.text).toBe("First: Use $review on @src/a.ts");
    expect(outer.references.map((r) => [r.kind, r.origin])).toEqual([
      ["skill", "symbol"],
      ["file", "symbol"],
    ]);
  });

  it("writes a value that is not a reference as plain text", () => {
    expect(prompts.claude`Use ${{ a: 1 } as never}`.text).toBe(
      "Use [object Object]"
    );
    expect(prompts.claude`Is ${true as never}`.text).toBe("Is true");
    expect(prompts.claude`Is ${true as never}`.diagnostics).toEqual([]);
  });
});

describe("reading a template statically", () => {
  const parser = new Parser(claudeCode);

  it("keeps a hole per interpolation and never spans one", () => {
    const tokens = parser.tokenizeTemplate(["Review @", " with /review"]);
    expect(tokens.map((t) => [t.kind, t.text])).toEqual([
      ["text", "Review @"],
      ["hole", ""],
      ["text", " with "],
      ["skill", "/review"],
    ]);
    expect(tokens[1]?.span).toEqual({ end: 8, start: 8 });
    expect(tokens.at(-1)?.span).toEqual({ end: 21, start: 14 });
  });

  it("offers message start only to the first chunk", () => {
    const tokens = parser.tokenizeTemplate(["", "/clear"]);
    expect(tokens.map((t) => t.kind)).toEqual(["hole", "skill"]);
    expect(parser.tokenizeTemplate(["/clear", ""]).map((t) => t.kind)).toEqual([
      "command",
      "hole",
    ]);
  });
});

describe("cookedToRaw", () => {
  it("maps through escapes", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: raw template source under test.
    const raw = "a\\${b}\\`c\\n\\u0041\\u{1F600}d";
    const toRaw = cookedToRaw(raw);
    expect(toRaw(0)).toBe(0);
    expect(toRaw(1)).toBe(1);
    expect(toRaw(2)).toBe(3);
    expect(toRaw(5)).toBe(6);
    expect(toRaw(6)).toBe(8);
    expect(toRaw(7)).toBe(9);
    expect(toRaw(8)).toBe(11);
    expect(toRaw(9)).toBe(17);
    expect(toRaw(10)).toBe(17);
    expect(toRaw(11)).toBe(26);
    expect(toRaw(12)).toBe(raw.length);
  });

  it("drops a line continuation and clamps out-of-range offsets", () => {
    const toRaw = cookedToRaw("ab\\\ncd");
    expect(toRaw(2)).toBe(4);
    expect(toRaw(-1)).toBe(0);
    expect(toRaw(99)).toBe(6);
  });

  it("returns for a \\u{ that never closes, mapping monotonically", () => {
    const raw = "\\u{41 and more";
    const toRaw = cookedToRaw(raw);
    expect(toRaw(0)).toBe(0);
    expect(toRaw(1)).toBe(2);
    let previous = toRaw(0);
    for (let cooked = 1; cooked <= raw.length; cooked += 1) {
      const mapped = toRaw(cooked);
      expect(mapped).toBeGreaterThanOrEqual(previous);
      previous = mapped;
    }
    expect(toRaw(raw.length)).toBe(raw.length);
  });

  it("stays finite for an empty \\u{} and a brace far later", () => {
    expect(cookedToRaw("\\u{}x")(1)).toBe(4);
    expect(cookedToRaw("\\u{}x")(2)).toBe(5);
    const far = cookedToRaw("\\u{41 then }z");
    expect(far(1)).toBe(12);
    expect(far(2)).toBe(13);
  });
});

describe("check", () => {
  const codes = (found: readonly { code: string }[]) =>
    found.map((item) => item.code);

  it("reports the name-free findings with nothing configured", () => {
    expect(codes(check(claudeCode, ["Use $ARGUMENTS here"]))).toEqual([
      "template-only",
    ]);
    expect(codes(check(claudeCode, ["/clear"]))).toEqual([
      "consumed-by-harness",
    ]);
    expect(codes(check(codex, ["!git status"]))).toEqual([
      "consumed-by-harness",
    ]);
  });

  it("questions no skill or agent until a source lists some", () => {
    expect(check(claudeCode, ['/nope and @"nobody (agent)"'])).toEqual([]);
    expect(check(codex, ["$nope"])).toEqual([]);
    expect(check(codex, ["$review"], { sources: { agent: [] } })).toEqual([]);
  });

  it("still checks what the dialect itself knows", () => {
    expect(codes(check(codex, ["/nope"]))).toEqual([
      "consumed-by-harness",
      "unresolved-reference",
    ]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a cooked chunk with a harness variable.
    const variable = "${NOPE}";
    expect(
      codes(check(claudeCode, [variable], { surface: "template" }))
    ).toEqual(["unresolved-reference"]);
  });

  it("resolves against listed names and flags another dialect's sigil when siblings are provided", () => {
    const sources = { agent: ["reviewer"], skill: ["review"] };
    expect(
      check(claudeCode, ['/review-it @"reviewer (agent)"'], {
        siblings: STOCK,
        sources: { ...sources, skill: ["review-it"] },
      })
    ).toEqual([]);
    const found = check(claudeCode, ["Use $review and /nope"], {
      siblings: STOCK,
      sources,
    });
    expect(found.map((item) => [item.code, item.span])).toEqual([
      ["foreign-notation", { end: 11, start: 4 }],
      ["unresolved-reference", { end: 21, start: 16 }],
    ]);
    expect(found[0]?.message).toContain('reads a skill as "/review"');
  });

  it("flags foreign CLI notation inside a direct prompt when siblings and sources are provided", () => {
    const found = check(direct, ["Use /review here"], {
      siblings: STOCK,
      sources: { skill: ["review"] },
    });
    expect(found).toEqual([
      expect.objectContaining({
        code: "foreign-notation",
        message:
          '"/review" is Claude Code notation; Direct has no notation for a skill.',
        severity: "error",
      }),
    ]);
  });

  it("accepts a source object", () => {
    const source = {
      covers: (kind: string) => kind === "skill",
      has: (_kind: string, name: string) => name === "review",
    };
    expect(check(codex, ["$review"], { sources: source })).toEqual([]);
    expect(codes(check(codex, ["$nope"], { sources: source }))).toEqual([
      "unresolved-reference",
    ]);
  });

  it("never reports a hole", () => {
    expect(
      check(claudeCode, ["Review @", " with /", ""], { sources: { skill: [] } })
    ).toEqual([]);
  });

  it("reads a template surface", () => {
    expect(check(claudeCode, ["$ARGUMENTS"], { surface: "template" })).toEqual(
      []
    );
  });

  it("reads a custom dialect against explicit sibling dialects", () => {
    const custom = new Dialect({
      id: "custom",
      label: "Custom",
      notations: [
        notation.invocation({ id: "custom/skill", kind: "skill", sigil: "#" }),
      ],
    });
    const sources = { skill: ["review"] };
    expect(check(custom, ["#review"], { siblings: STOCK, sources })).toEqual(
      []
    );
    const message = (chunks: string[]) =>
      check(custom, chunks, { siblings: STOCK, sources }).map(
        (item) => item.message
      );
    expect(message(["Use $review"])).toEqual([
      '"$review" is Codex notation; Custom reads a skill as "#review".',
    ]);
    expect(message(["/skill:review"])).toEqual([
      '"/skill:review" is Pi notation; Custom reads a skill as "#review".',
    ]);
  });

  it("does not flag a sigil the own dialect shares with another", () => {
    const custom = new Dialect({
      id: "custom",
      label: "Custom",
      notations: [
        notation.invocation({ id: "custom/skill", kind: "skill", sigil: "$" }),
      ],
    });
    const found = check(custom, ["Use $review"], {
      siblings: STOCK,
      sources: { skill: ["review"] },
    });
    expect(codes(found)).not.toContain("foreign-notation");
    expect(found).toEqual([]);
  });

  it("checks many references in another dialect's notation in linear time", () => {
    const sources = { skill: ["review"] };
    const started = performance.now();
    const found = check(claudeCode, ["$review ".repeat(MANY_REFERENCES)], {
      siblings: STOCK,
      sources,
    });
    const elapsed = performance.now() - started;
    expect(found).toHaveLength(MANY_REFERENCES);
    expect(new Set(codes(found))).toEqual(new Set(["foreign-notation"]));
    expect(elapsed).toBeLessThan(LINEAR_TIME_BUDGET_MS);
  });

  it("checks many references mixing notations in linear time", () => {
    const pairs = MANY_REFERENCES / 2;
    const body = `/skill:review ${"$review /review ".repeat(pairs)}`;
    const started = performance.now();
    const found = check(claudeCode, [body], {
      siblings: STOCK,
      sources: { skill: ["review"] },
    });
    const elapsed = performance.now() - started;
    expect(found).toHaveLength(pairs + 1);
    expect(new Set(codes(found))).toEqual(new Set(["foreign-notation"]));
    expect(found[0]?.message).toContain("is Pi notation");
    expect(found[1]?.message).toContain("is Codex notation");
    expect(elapsed).toBeLessThan(LINEAR_TIME_BUDGET_MS);
  });

  it("orders findings by position", () => {
    const found = check(claudeCode, ["/clear $ARGUMENTS"]);
    expect(found.map((item) => item.span.start)).toEqual([0, 7]);
  });
});

describe("Dialect.known", () => {
  it("lists what the harness itself knows, as written in the spec", () => {
    expect([...(claudeCode.known.command as Iterable<string>)]).toContain(
      "clear"
    );
    expect([...(claudeCode.known.variable as Iterable<string>)]).toContain(
      "CLAUDE_SKILL_DIR"
    );
    expect(pi.known.variable).toBeUndefined();
  });
});
