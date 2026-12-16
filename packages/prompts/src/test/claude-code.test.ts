// biome-ignore-all lint/suspicious/noTemplateCurlyInString: ${NAME} is harness variable notation under test, not a JS placeholder.
import { assemble, type RenderedPrompt, ref } from "@foundry/prompts";
import {
  CLAUDE_CODE_COMMANDS,
  CLAUDE_CODE_VARIABLES,
  claudeCode,
} from "@foundry/prompts/providers/claude-code";
import { describe, expect, it } from "vitest";

const messages = assemble({ dialects: { claude: claudeCode } });
const templates = assemble({
  dialects: { claude: claudeCode },
  surface: "template",
});

function marked(rendered: RenderedPrompt): string[] {
  return rendered.tokens
    .filter((token) => token.kind !== "text")
    .map((token) => `${token.kind}:${token.text}`);
}

describe("Claude Code", () => {
  it("reads messages and skill files the way Claude Code does", () => {
    const opening = messages.claude("/code-review ultra 123\nthen summarize");
    expect(opening.references, "skill opening the message").toEqual([
      {
        arguments: "ultra 123",
        kind: "skill",
        name: "code-review",
        notation: "claude-code/skill",
        origin: "text",
        span: { end: 12, start: 0 },
      },
    ]);
    expect(opening.diagnostics, "skill is sent to the model").toEqual([]);

    const namespaced = messages.claude("Then run /design:critique on it.");
    expect(namespaced.references[0], "plugin skill mid-sentence").toEqual(
      expect.objectContaining({ kind: "skill", name: "design:critique" })
    );
    expect(
      namespaced.references[0],
      "no arguments mid-sentence"
    ).not.toHaveProperty("arguments");

    expect(marked(messages.claude("/clear")), "built-in at the start").toEqual([
      "command:/clear",
    ]);
    expect(
      marked(messages.claude("please /clear it")),
      "built-in mid-sentence"
    ).toEqual(["skill:/clear"]);
    for (const name of CLAUDE_CODE_COMMANDS) {
      const built = messages.claude(`/${name}`);
      expect(built.references[0]?.kind, `/${name}`).toBe("command");
      expect(
        built.diagnostics.map((item) => item.code),
        `/${name} diagnostics`
      ).toEqual(["consumed-by-harness"]);
    }

    expect(
      marked(messages.claude("Explain @src/auth.ts, then @src/components/.")),
      "file mentions without punctuation"
    ).toEqual(["file:@src/auth.ts", "file:@src/components/"]);
    expect(marked(messages.claude("@.")), "punctuation only").toEqual([]);
    expect(
      marked(messages.claude('@"code-reviewer (agent)" look at the changes')),
      "subagent"
    ).toEqual(['agent:@"code-reviewer (agent)"']);
    expect(
      marked(
        messages.claude(
          "mail me@example.com about a/b tests, US$5, https://x.io/y, /usr/bin"
        )
      ),
      "sigils inside words"
    ).toEqual([]);
    expect(
      marked(
        messages.claude(
          "!`unterminated\n` !`a\nb` then !` ` !`date` and !`never closes"
        )
      ),
      "inline shell on one line"
    ).toEqual(["shell:!`date`"]);

    const shellLine = messages.claude("!git status");
    expect(shellLine.references[0], "bash mode at start").toMatchObject({
      command: "git status",
      kind: "shell",
    });
    expect(
      shellLine.diagnostics.map((item) => item.code),
      "bash mode consumed by harness"
    ).toEqual(["consumed-by-harness"]);
    expect(
      marked(messages.claude("run !git status")),
      "bash mode ignored mid-sentence"
    ).toEqual([]);

    const message = messages.claude("Log $ARGUMENTS to ${CLAUDE_SESSION_ID}");
    expect(
      message.diagnostics.map((item) => [item.code, item.severity]),
      "template notation in a message"
    ).toEqual([
      ["template-only", "warning"],
      ["template-only", "warning"],
    ]);
    expect(message.ok, "warnings only").toBe(true);

    const skillFile = templates.claude(
      "Migrate $ARGUMENTS[0] from $1 to $target in ${CLAUDE_SKILL_DIR}. Diff: !`gh pr diff` and $ARGUMENTS. Keep ${1} and ${OPEN as is."
    );
    expect(
      skillFile.references.map((item) => {
        const { notation, origin, span, ...reference } = item;
        return reference;
      }),
      "skill file"
    ).toEqual([
      ref.argument(0),
      ref.argument(1),
      ref.argument("target"),
      ref.variable("CLAUDE_SKILL_DIR"),
      ref.shell("gh pr diff"),
      ref.argument(),
    ]);
    expect(skillFile.diagnostics, "skill file diagnostics").toEqual([]);
    for (const name of CLAUDE_CODE_VARIABLES) {
      expect(templates.claude(`\${${name}}`).ok, name).toBe(true);
    }
    const unknown = templates.claude("${NOPE}");
    expect(unknown.diagnostics[0], "unknown variable").toMatchObject({
      code: "unresolved-reference",
      severity: "error",
    });

    const written = messages.claude`Use ${ref.skill("lint", "--fix")} with ${ref.agent("reviewer")} on ${ref.file("src/")}, ${ref.argument(2)} ${ref.argument("name")} ${ref.argument()} ${ref.variable("CLAUDE_SKILL_DIR")} ${ref.shell("ls")}`;
    expect(written.text, "written in Claude Code notation").toBe(
      'Use /lint --fix with @"reviewer (agent)" on @src/, $2 $name $ARGUMENTS ${CLAUDE_SKILL_DIR} !`ls`'
    );
    expect(
      written.references.every((item) => item.origin === "symbol"),
      "every reference read back"
    ).toBe(true);
  });
});
