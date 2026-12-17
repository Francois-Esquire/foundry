import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCode } from "@foundry/prompts/providers/claude-code";
import { codex } from "@foundry/prompts/providers/codex";
import { pi } from "@foundry/prompts/providers/pi";
import { describe, expect, it } from "vitest";
import { resolveSettings } from "../../prompts/settings";

const names = (
  value: Iterable<string> | ((name: string) => boolean) | undefined
) =>
  value === undefined || typeof value === "function"
    ? value
    : [...value].sort();

describe("resolveSettings", () => {
  it("defaults to stock dialects, no sources, and the message surface", () => {
    const resolved = resolveSettings({}, "/");
    expect(Object.keys(resolved.dialects).sort()).toEqual([
      "antigravity",
      "claude",
      "codex",
      "grok",
      "hermes",
      "opencode",
      "pi",
    ]);
    expect(resolved.sources).toBeUndefined();
    expect(resolved.surface).toBe("message");
  });

  it("maps extra member names to stock dialects", () => {
    const resolved = resolveSettings(
      { foundry: { prompts: { dialects: { house: "claude", other: "pi" } } } },
      "/"
    );
    expect(resolved.dialects.house).toBe(claudeCode);
    expect(resolved.dialects.other).toBe(pi);
    expect(resolved.dialects.codex).toBe(codex);
  });

  it("takes names as written and lists directories", () => {
    const cwd = mkdtempSync(join(tmpdir(), "foundry-prompts-"));
    try {
      mkdirSync(join(cwd, ".claude/skills/review"), { recursive: true });
      mkdirSync(join(cwd, ".claude/skills/.hidden"), { recursive: true });
      writeFileSync(join(cwd, ".claude/skills/notes.txt"), "");
      mkdirSync(join(cwd, ".claude/agents"), { recursive: true });
      writeFileSync(join(cwd, ".claude/agents/reviewer.md"), "");
      writeFileSync(join(cwd, ".claude/agents/.draft.md"), "");
      writeFileSync(join(cwd, ".claude/agents/README.txt"), "");
      const resolved = resolveSettings(
        {
          foundry: {
            prompts: {
              agents: [".claude/agents", "planner"],
              skills: ["plugin:lint", ".claude/skills", join(cwd, "missing/")],
            },
          },
        },
        cwd
      );
      expect(names(resolved.sources?.skill)).toEqual(["plugin:lint", "review"]);
      expect(names(resolved.sources?.agent)).toEqual(["planner", "reviewer"]);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  });

  it("covers a kind as soon as it is listed, even empty", () => {
    expect(
      resolveSettings({ foundry: { prompts: { skills: [] } } }, "/").sources
    ).toEqual({
      skill: [],
    });
    expect(
      resolveSettings({ foundry: { prompts: { agents: [] } } }, "/").sources
    ).toEqual({
      agent: [],
    });
  });

  it("reads the surface", () => {
    expect(
      resolveSettings({ foundry: { prompts: { surface: "template" } } }, "/")
        .surface
    ).toBe("template");
  });

  it("rejects malformed settings", () => {
    expect(() => resolveSettings({ foundry: { prompts: 1 } }, "/")).toThrow(
      "prompts"
    );
    expect(() =>
      resolveSettings({ foundry: { prompts: { surface: "file" } } }, "/")
    ).toThrow("surface");
    expect(() =>
      resolveSettings({ foundry: { prompts: { skills: "review" } } }, "/")
    ).toThrow("skills");
    expect(() =>
      resolveSettings({ foundry: { prompts: { agents: [1] } } }, "/")
    ).toThrow("agents");
    expect(() =>
      resolveSettings({ foundry: { prompts: { dialects: ["claude"] } } }, "/")
    ).toThrow("dialects");
    expect(() =>
      resolveSettings(
        { foundry: { prompts: { dialects: { house: "cursor" } } } },
        "/"
      )
    ).toThrow("house");
  });
});
