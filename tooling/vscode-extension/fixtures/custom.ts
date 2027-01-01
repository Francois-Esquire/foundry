import { assemble } from "@foundry/prompts";
import { claudeCode } from "@foundry/prompts/providers/claude-code";

const mine = assemble({ dialects: { claude: claudeCode, house: claudeCode } });

export const known = mine.claude`/code-review @src`;
export const unknown = mine.house`/code-review @src`;
