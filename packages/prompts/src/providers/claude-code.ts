import { COMMANDS } from "../commands";
import { Dialect } from "../dialect";
import { notation } from "../notation";

export const CLAUDE_CODE_COMMANDS: readonly string[] = COMMANDS["claude-code"];

export const CLAUDE_CODE_VARIABLES: readonly string[] = [
  "CLAUDE_PLUGIN_ROOT",
  "CLAUDE_SESSION_ID",
  "CLAUDE_SKILL_DIR",
];

export const claudeCode = new Dialect({
  id: "claude-code",
  known: { command: CLAUDE_CODE_COMMANDS, variable: CLAUDE_CODE_VARIABLES },
  label: "Claude Code",
  notations: [
    notation.invocation({
      id: "claude-code/command",
      kind: "command",
      known: true,
      position: "start",
      sigil: "/",
    }),
    notation.invocation({ id: "claude-code/skill", kind: "skill", sigil: "/" }),
    notation.agentMention({ id: "claude-code/agent" }),
    notation.mention({ id: "claude-code/file" }),
    notation.variable({ id: "claude-code/variable" }),
    notation.placeholder({
      forms: ["all", "indexed", "positional", "named"],
      id: "claude-code/argument",
    }),
    notation.inlineShell({ id: "claude-code/shell" }),
  ],
});
