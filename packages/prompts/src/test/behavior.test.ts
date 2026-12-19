// biome-ignore-all lint/suspicious/noTemplateCurlyInString: ${NAME} is harness variable notation under test, not a JS placeholder.
import {
  assemble,
  check,
  cookedToRaw,
  Dialect,
  isPromptReference,
  isSource,
  notation,
  Parser,
  PromptError,
  prompt,
  ref,
  referenceOf,
} from "@foundry/prompts";
import { claudeCode } from "@foundry/prompts/providers/claude-code";
import { codex } from "@foundry/prompts/providers/codex";
import { pi } from "@foundry/prompts/providers/pi";
import { describe, expect, it } from "vitest";

const STOCK = [claudeCode, codex, pi] as const;
const prompts = assemble({ dialects: { claude: claudeCode, codex, pi } });
const MANY_REFERENCES = 32_000;
const LONG_PUNCTUATION_RUN = 50_000;
const EMPTY_SHELL_MARKERS = 120_000;

function marked(text: string): string[] {
  return new Parser(claudeCode)
    .tokenize(text)
    .filter((token) => token.kind !== "text")
    .map((token) => `${token.kind}:${token.text}`);
}

describe("authoring", () => {
  it("keeps an interpolated runtime string literal instead of parsing its sigils", () => {
    const dynamic = "$not-a-skill @not-a-file";
    const built = prompt`Use $inspect for ${dynamic}`;
    expect(built.references).toEqual([{ kind: "skill", name: "inspect" }]);
    expect(built.render(claudeCode).text).toBe(
      "Use /inspect for $not-a-skill @not-a-file"
    );
  });

  it("writes nothing for a false, null or undefined interpolation so a section can be conditional", () => {
    const truncated = false as boolean;
    const note: string | undefined = undefined;
    const built = prompt`Review the diff.${truncated && " It was truncated."}${note}${null} Count: ${0}`;
    expect(built.render(claudeCode).text).toBe("Review the diff. Count: 0");
    const shown = prompt`Review the diff.${(true as boolean) && " It was truncated."}`;
    expect(shown.render(claudeCode).text).toBe(
      "Review the diff. It was truncated."
    );
  });

  it("accepts a reference read from a rendered prompt as an interpolation", () => {
    const [parsed] = prompt`Use $inspect`.render().references;
    const again = prompt`Again ${parsed ?? ref.skill("x")} and ${{ kind: "skill", name: "lint" }}`;
    expect(again.render(claudeCode).text).toBe("Again /inspect and /lint");
  });

  it("writes a value that only looks like a reference as plain text", () => {
    const fakeAgent = {
      id: "reviewer",
      kind: "agent",
      toString: () => "reviewer-obj",
    };
    const asked = prompts.claude`Ask ${fakeAgent as never}`;
    expect(asked.text).toBe("Ask reviewer-obj");
    expect(asked.references).toEqual([]);
    expect(prompts.claude`Use ${{ a: 1 } as never}`.text).toBe(
      "Use [object Object]"
    );
    const flag = prompts.claude`Is ${true as never}`;
    expect(flag.text).toBe("Is true");
    expect(flag.diagnostics).toEqual([]);
  });

  it("tells references from arbitrary objects with a kind field", () => {
    const cases: [unknown, boolean][] = [
      [{ kind: "agent", name: "real" }, true],
      [{ command: "ls", kind: "shell" }, true],
      [{ kind: "argument", selector: { by: "all" } }, true],
      [{ kind: "argument", selector: { by: "name", name: 1 } }, false],
      [{ kind: "argument", selector: null }, false],
      [{ kind: "argument", selector: { index: 1 } }, false],
      [{ kind: "custom", name: "fake" }, false],
      [{ kind: "file", name: "missing-path" }, false],
      [{ id: "reviewer", kind: "agent" }, false],
      [{ kind: 1 }, false],
      [{}, false],
      ["text", false],
      [3, false],
      [true, false],
      [null, false],
    ];
    for (const [value, expected] of cases) {
      expect(isPromptReference(value), JSON.stringify(value)).toBe(expected);
      expect(referenceOf(value) !== null, JSON.stringify(value)).toBe(expected);
    }
  });

  it("does not mistake a Map or Set for a source", () => {
    expect(isSource(new Map() as never)).toBe(false);
    expect(isSource(new Set() as never)).toBe(false);
    expect(isSource({ has: () => true } as never)).toBe(false);
    expect(isSource({ covers: () => true, has: () => true })).toBe(true);
  });

  it("ignores a kind listed as undefined", () => {
    const host = assemble({ dialects: {}, sources: [{ skill: undefined }] });
    expect(host.covers("skill")).toBe(false);
  });

  it("requires .text to nest a rendered prompt", () => {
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

  it("keeps the references of a nested prompt as symbols", () => {
    const inner = prompt`Use ${ref.skill("review")} on ${ref.file("src/a.ts")}`;
    const outer = prompts.codex`First: ${inner}`;
    expect(outer.text).toBe("First: Use $review on @src/a.ts");
    expect(outer.references.map((item) => [item.kind, item.origin])).toEqual([
      ["skill", "symbol"],
      ["file", "symbol"],
    ]);
  });

  it("refuses a template with an invalid escape sequence", () => {
    expect(() => prompt`bad \unicode`).toThrow(
      "Prompt template contains an invalid escape sequence; write `\\${` for a literal `${`."
    );
  });

  it("writes a cooked \\${ as a literal substitution", () => {
    const run = prompts.claude`Run \${CLAUDE_SKILL_DIR}/x and !\`git status\``;
    expect(run.text).toBe("Run ${CLAUDE_SKILL_DIR}/x and !`git status`");
    expect(run.references.map((item) => item.kind)).toEqual([
      "variable",
      "shell",
    ]);
  });

  it("clones and freezes caller-owned reference objects so later mutations cannot alter the prompt or its fingerprint", () => {
    const skill = { kind: "skill", name: "review" };
    const arg = {
      kind: "argument",
      selector: { by: "name", name: "files" },
    };
    const built = prompt`Run ${skill as never} on ${arg as never}`;
    const expected = prompt`Run ${ref.skill("review")} on ${ref.argument("files")}`;
    skill.name = "tampered";
    arg.selector.name = "tampered";
    expect(built.fingerprint, "fingerprint unaffected").toBe(
      expected.fingerprint
    );
    expect(built.references, "references unaffected").toEqual([
      { kind: "skill", name: "review" },
      { kind: "argument", selector: { by: "name", name: "files" } },
    ]);
    expect(built.render(claudeCode).text, "rendered unaffected").toBe(
      "Run /review on $files"
    );
    expect(Object.isFrozen(built.references[0]), "reference frozen").toBe(true);
    expect(
      Object.isFrozen(
        (built.references[1] as { readonly selector: object }).selector
      ),
      "selector frozen"
    ).toBe(true);
  });

  it("reports merged references as misread-reference errors and throws under strict mode", () => {
    const mergedSkill = prompt`${ref.skill("foo")}bar`;
    const rendered = mergedSkill.render();
    expect(rendered.ok, "merged skill is an error").toBe(false);
    expect(rendered.diagnostics, "misread-reference error").toEqual([
      expect.objectContaining({
        code: "misread-reference",
        severity: "error",
      }),
    ]);
    expect(
      () => mergedSkill.render(undefined, { strict: true }),
      "strict mode throws PromptError"
    ).toThrow(PromptError);

    const claudeMerged = mergedSkill.render(claudeCode);
    expect(claudeMerged.diagnostics, "claude merged skill").toEqual([
      expect.objectContaining({
        code: "misread-reference",
        severity: "error",
      }),
    ]);
  });

  it("distinguishes argument selectors in read-back comparison", () => {
    const cases = [
      ["positional merged into another index", prompt`${ref.argument(1)}2`],
      ["named merged into another name", prompt`${ref.argument("foo")}bar`],
      [
        "named ARGUMENTS read back as all-arguments",
        prompt`${ref.argument("ARGUMENTS")}`,
      ],
    ] as const;
    for (const [label, candidate] of cases) {
      const rendered = candidate.render(undefined, { surface: "template" });
      expect(rendered.ok, label).toBe(false);
      expect(rendered.diagnostics, label).toEqual([
        expect.objectContaining({
          code: "misread-reference",
          severity: "error",
        }),
      ]);
    }
  });
});

describe("reading by position", () => {
  it("tells a skill from a command of the same name by where it sits", () => {
    const host = assemble({
      dialects: { claude: claudeCode },
      sources: [{ command: ["mine"], skill: ["mine"] }],
    });
    expect(host.claude`${ref.skill("mine")}`.ok).toBe(false);
    expect(host.claude`${ref.command("mine")}`.ok).toBe(true);
    const mid = host.claude`use ${ref.skill("mine")}`;
    expect(mid.references[0]).toMatchObject({ kind: "skill", name: "mine" });
    expect(mid.ok).toBe(true);
  });

  it("writes a Pi skill mid-sentence as prose, not broken /skill: text", () => {
    const mid = prompt`Please use $pdf now`.render(pi);
    expect(mid.text).toBe('Please use skill "pdf" now');
    expect(mid.references).toEqual([]);
    const leading = prompt`$pdf now`.render(pi);
    expect(leading.text).toBe("/skill:pdf now");
    expect(leading.diagnostics).toEqual([]);
    expect(leading.references[0]).toMatchObject({
      arguments: "now",
      kind: "skill",
      name: "pdf",
      origin: "symbol",
    });
  });

  it("extends a harness's built-in commands", () => {
    expect(prompts.codex`/mine`.ok).toBe(false);
    expect(prompts.claude`/mine`.references[0]?.kind).toBe("skill");
    const host = assemble({
      dialects: { claude: claudeCode, codex, pi },
      sources: [{ command: ["mine"] }],
    });
    expect(host.codex`/mine`.ok).toBe(true);
    for (const authored of [host.claude`/mine`, host.pi`/mine`]) {
      expect(authored.references[0]?.kind).toBe("command");
      expect(authored.ok).toBe(true);
    }
  });

  it("offers the start of a message only to the first template chunk", () => {
    const parser = new Parser(claudeCode);
    expect(
      parser.tokenizeTemplate(["/clear", ""]).map((token) => token.kind)
    ).toEqual(["command", "hole"]);
    const tokens = parser.tokenizeTemplate(["Review @", " with /review"]);
    expect(tokens.map((token) => [token.kind, token.text])).toEqual([
      ["text", "Review @"],
      ["hole", ""],
      ["text", " with "],
      ["skill", "/review"],
    ]);
    expect(tokens[1]?.span).toEqual({ end: 8, start: 8 });
    expect(tokens.at(-1)?.span).toEqual({ end: 21, start: 14 });
  });

  it("never reports a hole", () => {
    expect(
      check(claudeCode, ["Review @", " with /", ""], { sources: { skill: [] } })
    ).toEqual([]);
  });
});

describe("foreign notation", () => {
  const host = assemble({
    dialects: { claude: claudeCode, codex, pi },
    sources: [{ agent: ["reviewer"], skill: ["review"] }],
  });

  it("stays quiet for names the host does not have and for agreeing readings", () => {
    expect(host.claude`costs $5 and $unknown; see @src/x`.ok).toBe(true);
    expect(host.claude`/review`.ok).toBe(true);
    expect(host.pi`/skill:review now`.ok).toBe(true);
    expect(prompts.claude`$review`.ok).toBe(true);
  });

  it("flags a Pi skill only where Pi reads one", () => {
    expect(host.codex`Please /skill:review this`.ok).toBe(true);
    expect(host.codex`/skill:review this`.diagnostics[0]).toMatchObject({
      code: "foreign-notation",
      message:
        '"/skill:review" is Pi notation; Codex reads a skill as "$review".',
    });
  });

  it("names the right spelling for a dialect of one's own", () => {
    const custom = new Dialect({
      id: "custom",
      label: "Custom",
      notations: [
        notation.invocation({ id: "custom/skill", kind: "skill", sigil: "#" }),
      ],
    });
    const sources = { skill: ["review"] };
    const messages = (text: string) =>
      check(custom, [text], { siblings: STOCK, sources }).map(
        (item) => item.message
      );
    expect(messages("#review")).toEqual([]);
    expect(messages("Use $review")).toEqual([
      '"$review" is Codex notation; Custom reads a skill as "#review".',
    ]);
    expect(messages("/skill:review")).toEqual([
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
    expect(
      check(custom, ["Use $review"], {
        siblings: STOCK,
        sources: { skill: ["review"] },
      })
    ).toEqual([]);
  });
});

describe("removing a source", () => {
  it("removes repeated name registrations one at a time", () => {
    const names = { skill: ["review"] };
    const host = assemble({ dialects: { claude: claudeCode } });
    host.add(names).add(names);
    expect(host.remove(names)).toBe(true);
    expect(host.has("skill", "review")).toBe(true);
    expect(host.remove(names)).toBe(true);
    expect(host.covers("skill")).toBe(false);
    expect(host.remove(names)).toBe(false);
  });
});

describe("linear time", () => {
  it("authors a prompt with many interpolated references", () => {
    const strings = Array.from({ length: MANY_REFERENCES + 1 }, () => " ");
    const template = Object.assign([...strings], { raw: strings });
    const skills = Array.from({ length: MANY_REFERENCES }, (_, index) =>
      ref.skill(index === 0 ? "first" : "review")
    );
    const result = prompts.claude(template, ...skills);
    expect(result.references).toHaveLength(MANY_REFERENCES);
    expect(result.references.every((item) => item.origin === "symbol")).toBe(
      true
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("checks many references in another dialect's notation", () => {
    const result = check(claudeCode, ["$review ".repeat(MANY_REFERENCES)], {
      siblings: STOCK,
      sources: { skill: ["review"] },
    });
    expect(result).toHaveLength(MANY_REFERENCES);
    expect(new Set(result.map((item) => item.code))).toEqual(
      new Set(["foreign-notation"])
    );
  });

  it("checks many references mixing notations", () => {
    const pairs = MANY_REFERENCES / 2;
    const body = `/skill:review ${"$review /review ".repeat(pairs)}`;
    const result = check(claudeCode, [body], {
      siblings: STOCK,
      sources: { skill: ["review"] },
    });
    expect(result).toHaveLength(pairs + 1);
    expect(result[0]?.message).toContain("is Pi notation");
    expect(result[1]?.message).toContain("is Codex notation");
  });

  it("trims a long run of punctuation after a mention", () => {
    const dots = ".".repeat(LONG_PUNCTUATION_RUN);
    expect([marked(`@${dots}`), marked(`@${dots}a`)]).toEqual([
      [],
      [`file:@${dots}a`],
    ]);
  });

  it("passes over many empty inline shell markers", () => {
    const markers = "!` ` ".repeat(EMPTY_SHELL_MARKERS);
    expect(marked(`${markers}\n!\`date\``)).toEqual(["shell:!`date`"]);
  });
});

describe("cookedToRaw", () => {
  it("maps through escapes", () => {
    const raw = "a\\${b}\\`c\\n\\u0041\\u{1F600}d";
    const toRaw = cookedToRaw(raw);
    const mapped = [0, 1, 2, 5, 6, 7, 8, 9, 10, 11, 12].map(toRaw);
    expect(mapped).toEqual([0, 1, 3, 6, 8, 9, 11, 17, 17, 26, raw.length]);
  });

  it("maps hex escapes and every line continuation", () => {
    const toRaw = cookedToRaw("\\x41\\r\\n\\\r\nb\\\rc\\ d\\ e");
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8].map(toRaw)).toEqual([
      0, 4, 6, 11, 14, 17, 20, 21, 21,
    ]);
  });

  it("drops a line continuation and clamps out-of-range offsets", () => {
    const toRaw = cookedToRaw("ab\\\ncd");
    expect(toRaw(2)).toBe(4);
    expect(toRaw(-1)).toBe(0);
    expect(toRaw(99)).toBe(6);
  });

  it("maps monotonically through a \\u{ that never closes", () => {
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

  it("maps cooked offsets across unescaped CRLF template newlines", () => {
    const raw = "line1\r\n$review\r\nend";
    const toRaw = cookedToRaw(raw);
    // Cooked is "line1\n$review\nend": "$review" sits at [6, 13), "end" at [14, 17).
    expect(raw.slice(toRaw(6), toRaw(13)), "second line slice").toBe("$review");
    expect(raw.slice(toRaw(14), toRaw(17)), "third line slice").toBe("end");
    expect(toRaw(17), "end of cooked reaches end of raw").toBe(raw.length);
  });
});

describe("Claude Code reading", () => {
  it("keeps a plugin skill's arguments off a mid-sentence mention", () => {
    const [reference] = prompts.claude("use /design:critique").references;
    expect(reference).toMatchObject({ kind: "skill", name: "design:critique" });
    expect(reference).not.toHaveProperty("arguments");
  });

  it("keeps sentence punctuation out of a file path", () => {
    expect(prompts.claude("look at @src/auth.ts.").references[0]).toMatchObject(
      { kind: "file", path: "src/auth.ts" }
    );
  });
});
