import { assemble } from "@foundry/prompts";
import { claudeCode } from "@foundry/prompts/providers/claude-code";
import { codex } from "@foundry/prompts/providers/codex";
import { pi } from "@foundry/prompts/providers/pi";

export const prompts = assemble({
  dialects: { claude: claudeCode, codex, pi },
});
