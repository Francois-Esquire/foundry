import { ref } from "@foundry/prompts";
import { prompts } from "./prompts";

export const clear = prompts.claude`/clear`;
export const review = prompts.claude`/code-review on @src/auth, then ask @"reviewer (agent)".`;

const file = "src/session.ts";
export const interpolated = prompts.claude`Review @${file} with ${ref.skill("security")} and /test-plan.`;

export const template = prompts.claude`
  Arguments: $ARGUMENTS, $ARGUMENTS[0], $1, and $topic.
  Read \${CLAUDE_SKILL_DIR}/refs/style.md first.
  Current branch: !\`git branch --show-current\`.
`;

export const called = prompts.claude("/compact keep the plan");

export const path = "a/b/c and user@host";
