import { BUILTIN_AGENTS } from "./builtins";
import { COMMANDS } from "./commands";
import { Dialect } from "./dialect";
import { notation } from "./notation";

export const ANTIGRAVITY_COMMANDS: readonly string[] = COMMANDS.antigravity;
export const CLAUDE_CODE_COMMANDS: readonly string[] = COMMANDS["claude-code"];
export const CLAUDE_CODE_VARIABLES: readonly string[] = [
  "CLAUDE_PLUGIN_ROOT",
  "CLAUDE_SESSION_ID",
  "CLAUDE_SKILL_DIR",
];
export const CODEX_COMMANDS: readonly string[] = COMMANDS.codex;
export const GROK_COMMANDS: readonly string[] = COMMANDS.grok;
export const HERMES_COMMANDS: readonly string[] = COMMANDS.hermes;
export const OPENCODE_COMMANDS: readonly string[] = COMMANDS.opencode;
export const OPENCODE_AGENTS: readonly string[] = BUILTIN_AGENTS.opencode;
export const PI_COMMANDS: readonly string[] = COMMANDS.pi;

export const antigravity = new Dialect({
  id: "antigravity",
  known: { command: ANTIGRAVITY_COMMANDS },
  label: "Antigravity",
  locations: {
    skills: { home: [".gemini/config/skills"] },
  },
  notations: [
    notation.invocation({
      id: "antigravity/command",
      kind: "command",
      known: true,
      position: "start",
      sigil: "/",
    }),
    notation.mention({ id: "antigravity/file" }),
    notation.shellLine({ id: "antigravity/shell" }),
  ],
});

export const claudeCode = new Dialect({
  id: "claude-code",
  known: { command: CLAUDE_CODE_COMMANDS, variable: CLAUDE_CODE_VARIABLES },
  label: "Claude Code",
  locations: {
    agents: { home: [".claude/agents"], workspace: [".claude/agents"] },
    commands: { home: [".claude/commands"], workspace: [".claude/commands"] },
    skills: { home: [".claude/skills"], workspace: [".claude/skills"] },
    templateFiles: [
      /(?:\/SKILL\.md|\/\.claude\/(?:.+\/)?[^/]+\.md|\/\.agents\/agents\/[^/]+\.md|\.prompt\.md)$/,
    ],
  },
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
    notation.shellLine({ id: "claude-code/shell-line" }),
  ],
});

export const codex = new Dialect({
  id: "codex",
  known: { command: CODEX_COMMANDS },
  label: "Codex",
  locations: {
    skills: { home: [".codex/skills"] },
    templateFiles: [/\/\.codex\/prompts\/[^/]+\.md$/],
    templates: { home: [".codex/prompts"], workspace: [".codex/prompts"] },
  },
  notations: [
    notation.escape({ id: "codex/escape", sequence: "$$" }),
    notation.invocation({
      id: "codex/template",
      kind: "template",
      position: "start",
      sigil: "/prompts:",
    }),
    notation.invocation({
      id: "codex/command",
      kind: "command",
      position: "start",
      sigil: "/",
    }),
    notation.mention({ id: "codex/file" }),
    notation.placeholder({
      forms: ["all", "indexed", "positional", "named-upper"],
      id: "codex/argument",
    }),
    notation.invocation({ id: "codex/skill", kind: "skill", sigil: "$" }),
    notation.shellLine({ id: "codex/shell" }),
  ],
});

export const grok = new Dialect({
  id: "grok",
  known: { command: GROK_COMMANDS },
  label: "Grok",
  locations: {
    agents: { home: [".cursor/agents"], workspace: [".cursor/agents"] },
    commands: { home: [".cursor/commands"], workspace: [".cursor/commands"] },
    skills: { home: [".cursor/skills"], workspace: [".cursor/skills"] },
    templateFiles: [/\/\.cursor\/(?:commands|agents|rules)\/[^/]+\.mdx?$/],
  },
  notations: [
    notation.invocation({
      id: "grok/command",
      kind: "command",
      known: true,
      position: "start",
      sigil: "/",
    }),
    notation.invocation({
      id: "grok/skill",
      kind: "skill",
      position: "start",
      sigil: "/",
    }),
    notation.mention({ id: "grok/file" }),
  ],
});

export const hermes = new Dialect({
  id: "hermes",
  known: { command: HERMES_COMMANDS },
  label: "Hermes",
  locations: {
    skills: { home: [".hermes/skills"], workspace: [".hermes/skills"] },
    templateFiles: [/\/\.hermes\/skills\/[^/]+\/SKILL\.md$/],
  },
  notations: [
    notation.invocation({
      id: "hermes/command",
      kind: "command",
      known: true,
      position: "start",
      sigil: "/",
    }),
    notation.invocation({
      id: "hermes/skill",
      kind: "skill",
      position: "start",
      sigil: "/",
    }),
  ],
});

export const opencode = new Dialect({
  id: "opencode",
  known: { agent: OPENCODE_AGENTS, command: OPENCODE_COMMANDS },
  label: "OpenCode",
  locations: {
    agents: {
      home: [".config/opencode/agents"],
      workspace: [".opencode/agents"],
    },
    skills: {
      home: [".config/opencode/skills"],
      workspace: [".opencode/skills"],
    },
    templateFiles: [
      /\/(?:\.config\/opencode|\.opencode)\/commands\/[^/]+\.md$/,
    ],
    templates: {
      home: [".config/opencode/commands"],
      workspace: [".opencode/commands"],
    },
  },
  notations: [
    notation.invocation({
      id: "opencode/command",
      kind: "command",
      known: true,
      position: "start",
      sigil: "/",
    }),
    notation.invocation({
      id: "opencode/template",
      kind: "template",
      position: "start",
      sigil: "/",
    }),
    notation.bareAgentMention({
      id: "opencode/agent",
      known: true,
    }),
    notation.mention({ id: "opencode/file" }),
    notation.placeholder({
      forms: ["all", "positional"],
      id: "opencode/argument",
    }),
    notation.inlineShell({ id: "opencode/inline-shell" }),
    notation.shellLine({ id: "opencode/shell" }),
  ],
});

export const pi = new Dialect({
  id: "pi",
  known: { command: PI_COMMANDS },
  label: "Pi",
  locations: {
    templateFiles: [/\/\.pi\/(?:agent\/)?prompts\/[^/]+\.md$/],
    templates: { home: [".pi/agent/prompts"], workspace: [".pi/prompts"] },
  },
  notations: [
    notation.invocation({
      id: "pi/skill",
      kind: "skill",
      position: "start",
      sigil: "/skill:",
    }),
    notation.invocation({
      id: "pi/command",
      kind: "command",
      known: true,
      position: "start",
      sigil: "/",
    }),
    notation.invocation({
      id: "pi/template",
      kind: "template",
      position: "start",
      sigil: "/",
    }),
    notation.mention({ id: "pi/file" }),
    notation.placeholder({
      forms: ["positional", "rest", "all"],
      id: "pi/argument",
    }),
    notation.localShellLine({ id: "pi/shell-local" }),
    notation.shellLine({ id: "pi/shell" }),
  ],
});

export const STOCK_DIALECTS = {
  antigravity,
  claude: claudeCode,
  codex,
  grok,
  hermes,
  opencode,
  pi,
} as const satisfies Record<string, Dialect>;

export type StockDialectKey = keyof typeof STOCK_DIALECTS;

export const STOCK_DIALECT_LIST: readonly Dialect[] =
  Object.values(STOCK_DIALECTS);

const TEMPLATE_MATCH_ORDER: readonly Dialect[] = [
  codex,
  pi,
  opencode,
  grok,
  hermes,
  antigravity,
  claudeCode,
];

export function templateDialectForPath(path: string): Dialect | undefined {
  for (const dialect of TEMPLATE_MATCH_ORDER) {
    if (
      dialect.locations.templateFiles?.some((pattern) => pattern.test(path))
    ) {
      return dialect;
    }
  }
  return undefined;
}
