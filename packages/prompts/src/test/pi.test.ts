import { assemble, ref } from "@foundry/prompts";
import { PI_COMMANDS, pi } from "@foundry/prompts/providers/pi";
import { describe, expect, it } from "vitest";

const prompts = assemble({ dialects: { pi } });

describe("Pi", () => {
  it("reads messages the way Pi does", () => {
    const skill = prompts.pi("/skill:pdf-tools extract");
    expect(skill.references[0], "skill").toMatchObject({
      arguments: "extract",
      kind: "skill",
      name: "pdf-tools",
    });
    expect(skill.tokens[0]?.text, "skill token").toBe("/skill:pdf-tools");

    expect(
      prompts.pi('/component Button "click handler"').references[0],
      "prompt template"
    ).toMatchObject({
      arguments: 'Button "click handler"',
      kind: "template",
      name: "component",
    });
    for (const name of PI_COMMANDS) {
      expect(prompts.pi(`/${name}`).references[0]?.kind, `/${name}`).toBe(
        "command"
      );
    }
    expect(
      prompts.pi("please /skill:foo and /review").references,
      "invocations only open a message"
    ).toEqual([]);

    expect(
      prompts
        .pi("Create $1 with features: $@ and $ARGUMENTS")
        .references.map((item) => item.kind === "argument" && item.selector),
      "placeholders"
    ).toEqual([{ by: "position", index: 1 }, { by: "all" }, { by: "all" }]);
    expect(
      prompts.pi("@README.md summarize").references[0],
      "file"
    ).toMatchObject({ kind: "file", path: "README.md" });
    expect(prompts.pi("!npm run lint").references[0], "shell").toMatchObject({
      command: "npm run lint",
      kind: "shell",
    });
    const localShell = prompts.pi("!!git status");
    expect(localShell.references[0], "local-only shell").toMatchObject({
      command: "git status",
      kind: "shell",
    });
    expect(
      localShell.diagnostics.map((item) => item.code),
      "local-only shell consumed by harness"
    ).toEqual(["consumed-by-harness"]);
    expect(pi.write(ref.shell("git status"), { atStart: true })).toBe(
      "!git status"
    );

    expect(pi.write(ref.argument()), "all arguments").toBe("$@");
    expect(
      prompts.pi`${ref.skill("pdf", "now")}`.text,
      "skill written at the start"
    ).toBe("/skill:pdf now");
    expect(pi.known.variable, "no variables").toBeUndefined();
  });
});
