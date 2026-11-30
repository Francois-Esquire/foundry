import { assemble, type RenderedPrompt, ref } from "@foundry/prompts";
import { CODEX_COMMANDS, codex } from "@foundry/prompts/providers/codex";
import { describe, expect, it } from "vitest";

const prompts = assemble({ dialects: { codex } });

function marked(rendered: RenderedPrompt): string[] {
  return rendered.tokens
    .filter((token) => token.kind !== "text")
    .map((token) => `${token.kind}:${token.text}`);
}

describe("Codex", () => {
  it("reads messages the way Codex does", () => {
    expect(
      prompts
        .codex("use $slack:search and $alpha")
        .references.map((item) => item.kind === "skill" && item.name),
      "skills anywhere"
    ).toEqual(["slack:search", "alpha"]);

    const custom = prompts.codex(
      '/prompts:draftpr FILES="src/a.ts src/b.ts" PR_TITLE="Add hero"'
    );
    expect(custom.references[0], "custom prompt").toMatchObject({
      arguments: 'FILES="src/a.ts src/b.ts" PR_TITLE="Add hero"',
      kind: "template",
      name: "draftpr",
    });
    expect(custom.tokens[0]?.text, "custom prompt token").toBe(
      "/prompts:draftpr"
    );

    for (const name of CODEX_COMMANDS) {
      expect(prompts.codex(`/${name}`).ok, `/${name}`).toBe(true);
    }
    expect(
      prompts.codex("/nope").diagnostics.map((item) => item.code),
      "unknown command"
    ).toEqual(["consumed-by-harness", "unresolved-reference"]);
    expect(marked(prompts.codex("not /review here")), "mid-sentence").toEqual(
      []
    );

    const placeholders = prompts.codex(
      "Stage $FILES then $1 and $ARGUMENTS, $ARGUMENTS[2]; use $review-skill"
    );
    expect(marked(placeholders), "placeholders apart from skills").toEqual([
      "argument:$FILES",
      "argument:$1",
      "argument:$ARGUMENTS",
      "argument:$ARGUMENTS[2]",
      "skill:$review-skill",
    ]);

    expect(marked(prompts.codex("costs $$5 and $$alpha")), "escapes").toEqual([
      "escape:$$",
      "escape:$$",
    ]);
    expect(
      marked(prompts.codex("Read @foo.ts @schema.ts and explain")),
      "files"
    ).toEqual(["file:@foo.ts", "file:@schema.ts"]);

    const shell = prompts.codex("!ls -la");
    expect(shell.references[0], "shell line").toMatchObject({
      command: "ls -la",
      kind: "shell",
    });
    expect(
      shell.diagnostics.map((item) => item.code),
      "shell is run by the harness"
    ).toEqual(["consumed-by-harness"]);
    for (const text of ["run it!ls", "!", "!   \nls"]) {
      expect(marked(prompts.codex(text)), text).toEqual([]);
    }

    expect(
      prompts.codex`${ref.shell("git status")}`.text,
      "shell written at the start"
    ).toBe("!git status");
    expect(
      prompts.codex`${ref.template("draftpr", "X=1")}`.text,
      "template written at the start"
    ).toBe("/prompts:draftpr X=1");
    expect(
      codex.write(ref.agent("reviewer")),
      "no notation for agents"
    ).toBeNull();
  });
});
