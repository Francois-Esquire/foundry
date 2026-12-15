import type { TokenKind } from "@foundry/prompts";

const skill = { bold: true, color: "#203e58" };
const agent = { bold: true, color: "#663d59" };
const argument = { bold: true, color: "#824233" };

export const promptInk = new Map<TokenKind, { bold: boolean; color: string }>([
  ["skill", skill],
  ["command", skill],
  ["template", skill],
  ["file", { bold: false, color: "#315e4c" }],
  ["agent", agent],
  ["mcp", agent],
  ["argument", argument],
  ["variable", argument],
  ["shell", argument],
]);
