// biome-ignore-all lint/suspicious/noTemplateCurlyInString: template notation under test is literal prompt text.
import {
  assemble,
  direct,
  foundry,
  HIGHLIGHT_SCOPES,
  Parser,
  prompt,
  type RenderedPrompt,
  ref,
} from "@foundry/prompts";
import {
  markdownInjection,
  promptGrammar,
  typescriptInjection,
} from "@foundry/prompts/grammar";
import {
  STOCK_DIALECT_LIST,
  STOCK_DIALECTS,
  templateDialectForPath,
} from "@foundry/prompts/providers";
import {
  ANTIGRAVITY_COMMANDS,
  antigravity,
} from "@foundry/prompts/providers/antigravity";
import { claudeCode } from "@foundry/prompts/providers/claude-code";
import { codex } from "@foundry/prompts/providers/codex";
import { GROK_COMMANDS, grok } from "@foundry/prompts/providers/grok";
import { HERMES_COMMANDS, hermes } from "@foundry/prompts/providers/hermes";
import {
  OPENCODE_AGENTS,
  OPENCODE_COMMANDS,
  opencode,
} from "@foundry/prompts/providers/opencode";
import { pi } from "@foundry/prompts/providers/pi";
import { describe, expect, it } from "vitest";

function marked(rendered: RenderedPrompt): string[] {
  return rendered.tokens
    .filter((token) => token.kind !== "text")
    .map((token) => `${token.kind}:${token.text}`);
}

describe("new harness dialects", () => {
  it("Antigravity reads commands, files, and shell lines, and falls back for skills and agents", () => {
    const prompts = assemble({ dialects: { antigravity } });

    for (const name of ANTIGRAVITY_COMMANDS) {
      const cmd = prompts.antigravity(`/${name}`);
      expect(cmd.references[0]?.kind, `/${name}`).toBe("command");
      expect(
        cmd.diagnostics.map((item) => item.code),
        `/${name} consumed`
      ).toEqual(["consumed-by-harness"]);
    }

    expect(
      marked(prompts.antigravity("/unknown-command")),
      "unknown slash command stays plain"
    ).toEqual([]);
    expect(
      marked(prompts.antigravity("please /planning later")),
      "command mid-sentence stays plain"
    ).toEqual([]);
    expect(
      marked(prompts.antigravity("Check @src/auth.ts and `@src/index.ts`.")),
      "file mentions including backtick boundaries"
    ).toEqual(["file:@src/auth.ts", "file:@src/index.ts"]);

    const shell = prompts.antigravity("!git status");
    expect(shell.references[0], "shell line at start").toMatchObject({
      command: "git status",
      kind: "shell",
    });
    expect(shell.diagnostics.map((item) => item.code)).toEqual([
      "consumed-by-harness",
    ]);
    expect(
      marked(prompts.antigravity("run !git status")),
      "shell mid-sentence stays plain"
    ).toEqual([]);

    expect(
      antigravity.write(ref.skill("code-review"), { atStart: true }),
      "no native skill sigil"
    ).toBeNull();
    expect(
      antigravity.write(ref.agent("reviewer"), { atStart: false }),
      "no native agent sigil"
    ).toBeNull();
  });

  it("Grok reads built-in commands, opening skills, and file mentions", () => {
    const prompts = assemble({ dialects: { grok } });

    for (const name of GROK_COMMANDS) {
      const cmd = prompts.grok(`/${name}`);
      expect(cmd.references[0]?.kind, `/${name}`).toBe("command");
      expect(
        cmd.diagnostics.map((item) => item.code),
        `/${name} consumed`
      ).toEqual(["consumed-by-harness"]);
    }

    const skill = prompts.grok("/code-review src/auth.ts");
    expect(skill.references[0], "opening skill").toMatchObject({
      arguments: "src/auth.ts",
      kind: "skill",
      name: "code-review",
    });
    expect(skill.diagnostics, "skill is sent to model").toEqual([]);

    expect(
      marked(prompts.grok("use /code-review on @src/auth.ts")),
      "skill only at start; file anywhere"
    ).toEqual(["file:@src/auth.ts"]);
    expect(
      marked(prompts.grok("!git status")),
      "no shell line notation"
    ).toEqual([]);
    expect(
      grok.write(ref.skill("code-review"), { atStart: true }),
      "skill written at start"
    ).toBe("/code-review");
    expect(
      grok.write(ref.skill("code-review"), { atStart: false }),
      "skill falls back mid-sentence"
    ).toBeNull();
  });

  it("Hermes reads built-in commands and opening skills, and falls back for files and agents", () => {
    const prompts = assemble({ dialects: { hermes } });

    for (const name of HERMES_COMMANDS) {
      const cmd = prompts.hermes(`/${name}`);
      expect(cmd.references[0]?.kind, `/${name}`).toBe("command");
      expect(
        cmd.diagnostics.map((item) => item.code),
        `/${name} consumed`
      ).toEqual(["consumed-by-harness"]);
    }

    const skill = prompts.hermes("/code-review focus on auth");
    expect(skill.references[0], "opening skill").toMatchObject({
      arguments: "focus on auth",
      kind: "skill",
      name: "code-review",
    });
    expect(skill.diagnostics, "skill sent to model").toEqual([]);

    expect(
      marked(prompts.hermes("use /code-review on @src/auth.ts")),
      "mid-sentence slash and @file are plain text"
    ).toEqual([]);
    expect(
      hermes.write(ref.file("src/auth.ts"), { atStart: false }),
      "no native file sigil"
    ).toBeNull();
  });

  it("OpenCode reads commands, templates, built-in and known @agents, @files, arguments, and shell", () => {
    const messages = assemble({
      dialects: { opencode },
      sources: [{ agent: ["security"] }],
    });
    const templates = assemble({
      dialects: { opencode },
      sources: [{ agent: ["security"] }],
      surface: "template",
    });

    for (const name of OPENCODE_COMMANDS) {
      const cmd = messages.opencode(`/${name}`);
      expect(cmd.references[0]?.kind, `/${name}`).toBe("command");
      expect(
        cmd.diagnostics.map((item) => item.code),
        `/${name} consumed`
      ).toEqual(["consumed-by-harness"]);
    }

    const tpl = messages.opencode("/review src/auth.ts");
    expect(tpl.references[0], "opening custom command template").toMatchObject({
      arguments: "src/auth.ts",
      kind: "template",
      name: "review",
    });
    expect(tpl.diagnostics, "template sent to model").toEqual([]);

    for (const name of OPENCODE_AGENTS) {
      const builtIn = new Parser(opencode).tokenize(`Ask @${name} to inspect`);
      expect(
        builtIn
          .filter((t) => t.kind !== "text")
          .map((t) => `${t.kind}:${t.text}`),
        `built-in agent @${name}`
      ).toEqual([`agent:@${name}`]);
    }

    const withAgents = messages.opencode(
      "Ask @security and @explore to inspect @src/auth.ts"
    );
    expect(marked(withAgents), "known agents vs file mentions").toEqual([
      "agent:@security",
      "agent:@explore",
      "file:@src/auth.ts",
    ]);
    expect(
      withAgents.diagnostics,
      "built-in @explore resolves alongside host agents"
    ).toEqual([]);
    expect(
      marked(messages.opencode("Inspect @explore.ts and ask @explore.")),
      "file named after built-in agent stays file while punctuated agent stays agent"
    ).toEqual(["file:@explore.ts", "agent:@explore"]);
    expect(
      prompt`Check ${ref.file("explore.ts")}`.render(opencode, { strict: true })
        .text,
      "typed file named after built-in agent round-trips under strict mode"
    ).toBe("Check @explore.ts");

    const shellLine = messages.opencode("!git diff");
    expect(shellLine.references[0], "shell line").toMatchObject({
      command: "git diff",
      kind: "shell",
    });
    expect(shellLine.diagnostics.map((item) => item.code)).toEqual([
      "consumed-by-harness",
    ]);

    const commandFile = templates.opencode(
      "Review $1 with $ARGUMENTS on @src/auth.ts\n!`git diff`"
    );
    expect(
      commandFile.references.map(
        ({ notation: _n, origin: _o, span: _s, ...r }) => r
      ),
      "command template file"
    ).toEqual([
      ref.argument(1),
      ref.argument(),
      ref.file("src/auth.ts"),
      ref.shell("git diff"),
    ]);
    expect(commandFile.diagnostics, "clean template diagnostics").toEqual([]);
    expect(
      marked(templates.opencode("Review $ARGUMENTS[1]")),
      "indexed arguments are not supported in OpenCode"
    ).toEqual([]);

    const inMessage = messages.opencode("Review $1 and !`git diff`");
    expect(
      inMessage.diagnostics.map((item) => [item.code, item.severity]),
      "template-only warnings in message"
    ).toEqual([
      ["template-only", "warning"],
      ["template-only", "warning"],
    ]);
  });
});

describe("cross-harness portable prompt compatibility matrix", () => {
  it("renders one portable prompt with opening skill across every dialect", () => {
    const portable = prompt`$code-review @src/auth.ts with @"explore (agent)" and ${ref.mcp("github")}`;

    const expected: Record<string, { text: string; warnings: string[] }> = {
      antigravity: {
        text: 'skill "code-review" @src/auth.ts with agent "explore" and MCP server "github"',
        warnings: [
          "unsupported-reference",
          "unsupported-reference",
          "unsupported-reference",
        ],
      },
      "claude-code": {
        text: '/code-review @src/auth.ts with @"explore (agent)" and MCP server "github"',
        warnings: ["unsupported-reference"],
      },
      codex: {
        text: '$code-review @src/auth.ts with agent "explore" and MCP server "github"',
        warnings: ["unsupported-reference", "unsupported-reference"],
      },
      direct: {
        text: 'skill "code-review" `src/auth.ts` with agent "explore" and MCP server "github"',
        warnings: [],
      },
      foundry: {
        text: '$code-review @src/auth.ts with @"explore (agent)" and MCP server "github"',
        warnings: ["unsupported-reference"],
      },
      grok: {
        text: '/code-review @src/auth.ts with agent "explore" and MCP server "github"',
        warnings: ["unsupported-reference", "unsupported-reference"],
      },
      hermes: {
        text: '/code-review `src/auth.ts` with agent "explore" and MCP server "github"',
        warnings: [
          "unsupported-reference",
          "unsupported-reference",
          "unsupported-reference",
        ],
      },
      opencode: {
        text: 'skill "code-review" @src/auth.ts with @explore and MCP server "github"',
        warnings: ["unsupported-reference", "unsupported-reference"],
      },
      pi: {
        text: '/skill:code-review @src/auth.ts with agent "explore" and MCP server "github"',
        warnings: ["unsupported-reference", "unsupported-reference"],
      },
    };

    for (const dialect of [foundry, direct, ...STOCK_DIALECT_LIST]) {
      const rendered = portable.render(dialect);
      const spec = expected[dialect.id];
      expect(rendered.text, `${dialect.id} text`).toBe(spec?.text);
      expect(
        rendered.diagnostics.map((d) => d.code),
        `${dialect.id} diagnostics`
      ).toEqual(spec?.warnings);
      expect(rendered.ok, `${dialect.id} has no errors`).toBe(true);
    }
  });

  it("handles mid-sentence skills, backtick boundaries, template paths, and sibling diagnostics", () => {
    const midSentence = prompt`Please run $code-review on @src/auth.ts`;

    expect(midSentence.render(claudeCode).text, "claude mid-sentence").toBe(
      "Please run /code-review on @src/auth.ts"
    );
    expect(midSentence.render(codex).text, "codex mid-sentence").toBe(
      "Please run $code-review on @src/auth.ts"
    );
    expect(midSentence.render(pi).text, "pi mid-sentence fallback").toBe(
      'Please run skill "code-review" on @src/auth.ts'
    );
    expect(midSentence.render(grok).text, "grok mid-sentence fallback").toBe(
      'Please run skill "code-review" on @src/auth.ts'
    );
    expect(
      midSentence.render(hermes).text,
      "hermes mid-sentence fallback"
    ).toBe('Please run skill "code-review" on `src/auth.ts`');
    expect(
      midSentence.render(antigravity).text,
      "antigravity mid-sentence fallback"
    ).toBe('Please run skill "code-review" on @src/auth.ts');
    expect(
      midSentence.render(opencode).text,
      "opencode mid-sentence fallback"
    ).toBe('Please run skill "code-review" on @src/auth.ts');

    const backticked = new Parser(codex).tokenize(
      "Run `$code-review` on `@src/auth.ts`"
    );
    expect(
      backticked
        .filter((t) => t.kind !== "text")
        .map((t) => `${t.kind}:${t.text}`),
      "backticks act as clean boundaries in Parser"
    ).toEqual(["skill:$code-review", "file:@src/auth.ts"]);

    expect(
      templateDialectForPath("/home/user/.config/opencode/commands/review.md"),
      "home OpenCode command path"
    ).toBe(opencode);
    expect(
      templateDialectForPath("/repo/.opencode/commands/review.md"),
      "workspace OpenCode command path"
    ).toBe(opencode);
    expect(
      templateDialectForPath("/repo/.hermes/skills/audit/SKILL.md"),
      "Hermes skill path takes precedence over generic SKILL.md"
    ).toBe(hermes);
    expect(
      templateDialectForPath("/repo/.cursor/commands/review.md"),
      "Grok command path"
    ).toBe(grok);

    const host = assemble({
      dialects: STOCK_DIALECTS,
      sources: [{ agent: ["security"], skill: ["code-review"] }],
    });

    expect(
      host.grok("$code-review").diagnostics.map((d) => d.code),
      "Codex skill syntax flagged in Grok"
    ).toEqual(["foreign-notation"]);
    expect(
      host.hermes("$code-review").diagnostics.map((d) => d.code),
      "Codex skill syntax flagged in Hermes"
    ).toEqual(["foreign-notation"]);
    expect(
      host.antigravity("/code-review").diagnostics.map((d) => d.code),
      "Claude skill syntax flagged in Antigravity"
    ).toEqual(["foreign-notation"]);
    expect(
      host.codex("@security").diagnostics.map((d) => d.code),
      "OpenCode agent syntax flagged in Codex when agent is known"
    ).toEqual(["foreign-notation"]);

    const liveHost = assemble({ dialects: STOCK_DIALECTS });
    const livePrompt = liveHost.codex("@security");
    expect(
      livePrompt.diagnostics,
      "no foreign-notation before agent is registered"
    ).toEqual([]);
    liveHost.add({ agent: ["security"] });
    expect(
      livePrompt.diagnostics.map((d) => d.code),
      "sibling readings refresh after host.add()"
    ).toEqual(["foreign-notation"]);
  });

  it("canonical @foundry/prompts/grammar exports valid rules for every non-prose dialect", () => {
    const scopes = new Set<string>(Object.values(HIGHLIGHT_SCOPES));
    const expectedIds = [
      "antigravity",
      "claude-code",
      "codex",
      "foundry",
      "grok",
      "hermes",
      "opencode",
      "pi",
    ];

    for (const id of expectedIds) {
      expect(
        typescriptInjection.repository,
        `typescriptInjection has #${id}-template`
      ).toHaveProperty(`${id}-template`);
      expect(
        typescriptInjection.repository,
        `typescriptInjection has #${id}-call`
      ).toHaveProperty(`${id}-call`);
    }

    expect(markdownInjection.injectTo).toEqual(["text.html.markdown.prompt"]);

    function collectScopes(value: unknown): string[] {
      if (Array.isArray(value)) {
        return value.flatMap(collectScopes);
      }
      if (typeof value !== "object" || value === null) {
        return [];
      }
      return Object.entries(value).flatMap(([key, child]) =>
        (key === "name" || key === "contentName") && typeof child === "string"
          ? child.split(" ")
          : collectScopes(child)
      );
    }

    const promptScopes = collectScopes([
      promptGrammar,
      typescriptInjection,
      markdownInjection,
    ]).filter((s) => s.endsWith(".prompt"));
    expect(promptScopes.length).toBeGreaterThan(0);
    for (const scope of promptScopes) {
      expect(scopes, `valid highlight scope ${scope}`).toContain(scope);
    }
  });
});
