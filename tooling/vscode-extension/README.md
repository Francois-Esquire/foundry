# Foundry Prompts for VS Code

Highlights what a prompt references — skills, agents, files, commands,
templates, arguments, harness variables, MCP servers, and shell — across
Foundry's portable `prompt` / `prompt.skill` tags, all seven stock harness
dialects, and skill/prompt template files. References map to standard TextMate
scopes, so stock themes color them automatically. In template files, a bundled
language server also provides semantic-token highlighting and diagnostics
(unknown skills or agents, foreign harness notation, and more).

## Highlighting

### TypeScript and JavaScript

TextMate grammar injections highlight prompts inside tagged templates and
single-argument string calls:

| Code | Read as |
| --- | --- |
| ``prompt`…` ``, `prompt("…")`, ``x.prompt`…` ``, `x.prompt("…")` | Foundry (portable message) |
| ``prompt.skill`…` ``, `prompt.skill("…")`, ``x.prompt.skill`…` ``, `x.prompt.skill("…")` | Foundry (portable skill template, with YAML frontmatter) |
| ``x.antigravity`…` ``, `x.antigravity("…")` | Antigravity |
| ``x.claude`…` ``, `x.claude("…")` | Claude Code |
| ``x.codex`…` ``, `x.codex("…")` | Codex |
| ``x.grok`…` ``, `x.grok("…")` | Grok (Cursor) |
| ``x.hermes`…` ``, `x.hermes("…")` | Hermes |
| ``x.opencode`…` ``, `x.opencode("…")` | OpenCode |
| ``x.pi`…` ``, `x.pi("…")` | Pi |

Any qualifier works before a dialect member, so `mine.claude` from `assemble`
highlights too.

![Claude Code prompts in TypeScript](media/claude-code.png)

### Skill and prompt templates

- **TextMate injection** colors Claude Code references inside VS Code's built-in
  `prompt-basics` scopes (`SKILL.md`, `.claude/agents/*.md`,
  `.claude/rules/**/*.md`, `*.prompt.md`), excluding comments, fenced code
  blocks, and inline code.
- **Semantic-token highlighting** from the language server covers every
  supported template path listed below (including dialects whose files open as
  plain `markdown`). Semantic tokenization skips YAML frontmatter and masks
  fenced code blocks and inline code spans (preserving inline shell `` !`…` ``).
  Plain markdown files outside those paths are left alone.

![A SKILL.md body](media/skill.png)

## Diagnostics

A language server started by the extension over stdio checks each open template
with `check` from `@foundry/prompts`. The file path selects the dialect:

| Template path | Read as |
| --- | --- |
| `.codex/prompts/*.md` | Codex |
| `.pi/prompts/*.md`, `.pi/agent/prompts/*.md` | Pi |
| `.opencode/commands/*.md`, `.config/opencode/commands/*.md` | OpenCode |
| `.cursor/commands/*.md(x)`, `.cursor/agents/*.md(x)`, `.cursor/rules/*.md(x)` | Grok (Cursor) |
| `.hermes/skills/*/SKILL.md` | Hermes |
| `SKILL.md`, `.claude/**/*.md`, `.agents/agents/*.md`, `*.prompt.md` | Claude Code |

YAML frontmatter is skipped by both semantic highlighting and diagnostics.
Fenced code blocks and inline code are masked for semantic-token highlighting,
but are **not** masked for diagnostics: `check` inspects the body as prompt
text, so a reference like `/name` inside a fenced block is still checked.

### Settings

Known skills and agents come from two workspace-folder settings with the same
syntax as
[`settings.foundry.prompts`](https://github.com/Francois-Esquire/foundry/tree/main/tooling/linting#settings):
an entry containing a path separator or leading dot is a directory to list, and
anything else is a literal name.

```jsonc
{
  "foundry.prompts.skills": ["code-review", ".claude/skills"],
  "foundry.prompts.agents": [".claude/agents"]
}
```

When unset (`null`), the server discovers existing workspace directories
automatically:

- **`foundry.prompts.skills`**: `.agents/skills`, `.claude/skills`,
  `.cursor/skills`, `.hermes/skills`, and `.opencode/skills`.
- **`foundry.prompts.agents`**: `.agents/agents`, `.claude/agents`,
  `.cursor/agents`, and `.opencode/agents`.

If none of those directories exist in the workspace folder for a kind, that
kind is not questioned. In a multi-root workspace each folder keeps its own
settings and directories, and files resolve against the nearest enclosing
folder. Open templates re-check and refresh semantic tokens when settings,
workspace folders, or watched directories change.

## Install

Requires VS Code 1.110 or newer for built-in prompt, skill, and agent language
support.

Install **Foundry Prompts** (`foundry-sh.prompts`) from the Visual Studio
Marketplace:

```sh
code --install-extension foundry-sh.prompts
```

Every release also attaches `prompts.vsix` to its
[`vscode-extension-v…` GitHub Release](https://github.com/Francois-Esquire/foundry/releases).
Download it and run **Extensions: Install from VSIX…**, or install via CLI
(also works in VS Code 1.110+ forks such as `cursor`):

```sh
code --install-extension ./prompts.vsix
```

Uninstall with `code --uninstall-extension foundry-sh.prompts`.

## Limitations

- **Custom dialect keys** (`mine.house`): TextMate grammars only recognize
  `prompt`, `prompt.skill`, and the seven stock dialect names.
- **Diagnostics in TypeScript and JavaScript**: the extension checks template
  files; use
  [`@foundry/linting`](https://github.com/Francois-Esquire/foundry/tree/main/tooling/linting)
  (ESLint, Oxlint, or Biome) for diagnostics on prompts in code.
- **Older editors**: versions and forks based on VS Code before 1.110 are
  outside the supported range.
