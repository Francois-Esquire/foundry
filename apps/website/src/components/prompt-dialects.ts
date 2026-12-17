import { check, direct, foundry, Parser } from "@foundry/prompts";
import { claudeCode } from "@foundry/prompts/providers/claude-code";
import { codex } from "@foundry/prompts/providers/codex";
import { pi } from "@foundry/prompts/providers/pi";

export const dialects = [
  {
    dialect: claudeCode,
    note: "Claude Code uses a slash for skills and can call an agent by name.",
  },
  {
    dialect: codex,
    note: "Codex keeps the dollar sign. Marbles writes the agent’s name in plain English.",
  },
  {
    dialect: pi,
    note: "Pi reads /skill: only at the start of a message. Try moving the skill into a sentence.",
  },
  {
    dialect: direct,
    note: "Skills, files, and agents appear by name in plain text.",
  },
];
export const portable = new Parser(foundry);
export const template = new Parser(claudeCode);

export function checkTemplate(text: string) {
  return check(claudeCode, [text], {
    sources: { agent: ["editor"] },
    surface: "template",
  });
}
