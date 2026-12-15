# Foundry Prompts for VS Code

Highlights what a prompt references: skills, agents, files, commands,
templates, arguments, harness variables, and shell. It works inside the
`prompt` template tag exported from `@foundry.sh/marbles`, `@foundry/prompts`
dialect tags, and Claude skill files. References use standard TextMate scopes, so stock themes colour
them. In a template it also reports what the lint plugin reports for a
prompt: an unknown skill or agent, another vendor's notation, and so on.

| Where | Read as |
| --- | --- |
| ``prompt`…` ``, `x.prompt("…")` | Foundry (portable) |
| ``prompts.claude`…` ``, `x.claude("…")` | Claude Code |
| ``prompts.codex`…` ``, `x.codex("…")` | Codex |
| ``prompts.pi`…` ``, `x.pi("…")` | Pi |
| `SKILL.md`, `.claude/agents/*.md`, `.claude/rules/**/*.md`, `*.prompt.md` | Claude Code template |

Any qualifier works before the dialect member, so `mine.claude` from
`assemble` highlights too. The markdown files rely on the language ids VS
Code's built-in `prompt-basics` gives them. Plain markdown is left alone.

![Claude Code prompts in TypeScript](media/claude-code.png)

![A SKILL.md body](media/skill.png)

## Diagnostics

A language server, started by the extension over stdio, checks each template
as it is opened and edited with `check` from `@foundry/prompts`. The path
alone decides which dialect reads a file:

| Template | Read as |
| --- | --- |
| `SKILL.md`, `.claude/**/*.md`, `.agents/agents/*.md`, `*.prompt.md` | Claude Code |
| `.codex/prompts/*.md` | Codex |
| `.pi/prompts/*.md` | Pi |

Frontmatter is skipped. Fenced code blocks are not: the parser reads them
as prompt text, so `/name` inside one is checked.

What exists comes from two settings, with the meaning
[`settings.foundry.prompts`](https://github.com/Francois-Esquire/foundry/tree/main/tooling/linting#settings)
gives them: an entry with a slash or a leading dot is a directory to list,
anything else is a name.

```jsonc
{
  "foundry.prompts.skills": ["code-review", ".claude/skills"],
  "foundry.prompts.agents": [".claude/agents"]
}
```

Unset, a kind is listed from `.claude/skills` or `.claude/agents` in the
workspace folder, and is not questioned at all when that directory is
missing. In a multi-root workspace each folder has its own settings and its
own directories, and a file is checked against the nearest folder that
contains it. Open templates are checked again when a setting, the folders,
or a listed directory changes. Prompts inside TypeScript and JavaScript are not
checked here yet; `tooling/linting` covers those.

## Install

Requires VS Code 1.110 or newer for the built-in prompt, skill, and Claude-file language support.

Install **Foundry Prompts** (`foundry-sh.prompts`) from the Visual Studio
Marketplace once it is published there:

```sh
code --install-extension foundry-sh.prompts
```

Every release also attaches its VSIX to a
[`vscode-extension-v…` GitHub release](https://github.com/Francois-Esquire/foundry/releases).
Download `prompts.vsix` and run **Extensions: Install from VSIX…**, or:

```sh
code --install-extension ./prompts.vsix
```

Other editors based on VS Code 1.110 or newer take the same file through their own CLI, such as
`cursor --install-extension ./prompts.vsix`. Uninstall with
`code --uninstall-extension foundry-sh.prompts`. A local build from before the
rename installed as `foundry.foundry-prompts`; remove it with
`code --uninstall-extension foundry.foundry-prompts`.

## Build locally

From the repository root:

```sh
bun install --frozen-lockfile
bun run test --filter=@foundry/vscode-extension
```

Testing builds `tooling/vscode-extension/dist/prompts.vsix` first. From this
directory, `bun run editor:install` builds it and installs it into VS Code,
replacing an earlier copy. The workspace package `@foundry/vscode-extension` is private and
never goes to npm; packaging stages the Marketplace manifest as `prompts` and
ships only the grammars, the bundled client and server (`dist/extension.cjs`,
`dist/server.cjs`), README, license, and changelog. README images load
from GitHub at the packaged commit. `dist/extension.json` records the
identity, source commit, whether the sources were committed, and the archive's
SHA-256 digest.

## Develop

Run `bun run build` here, then the "Prompts extension" launch configuration
(F5) from the repository root. It opens a window with only this extension loaded, on `fixtures/`.
After changing a grammar, run `bun run grammar` here, then "Developer:
Reload Window" in that window. "Developer: Inspect Editor Tokens and
Scopes" shows the scope under the cursor.

## Grammars

The extension and both sites use `@foundry/prompts/grammar`. Edit the rules in
`packages/prompts/src/grammar.ts` and run `bun run grammar` here to update
`syntaxes/`. The extension manifest supplies the injection targets.
The grammar mirrors the parser's notations with regular expressions.
The tests run each grammar through a
TextMate engine (Shiki's) and compare what it highlights with what
`Parser` reads. They also paint the references with Dark+, Light+ and
the GitHub themes VS Code's 2026 themes take their palette from, and fail
if any kind comes out the colour of the text around it.

The tests also record where the grammar and parser knowingly differ. A
grammar reads one line at a time, so:

- A command opens a message only on the backtick's own line.
- A sigil directly after `${…}` is not read as a reference.
- `\$ARGUMENTS` is not read as a placeholder.

## Not yet

- **Custom dialect keys** (`mine.house`): no grammar can know which dialect they are.
- **`.claude/commands/*.md`**: VS Code opens these as plain markdown, and an injection there would colour every README.
- **Diagnostics in TypeScript and JavaScript**: only templates are checked. `tooling/linting` checks prompts in code through ESLint, Oxlint, or Biome, and their extensions show the findings.
- **Older editors**: versions and forks based on VS Code before 1.110 are outside the supported editor range.

## Releases

Release Please versions this extension independently.
CI builds and tests each VSIX, releases attach it, and the Marketplace
receives those same bytes after approval.
[CONTRIBUTING](https://github.com/Francois-Esquire/foundry/blob/main/CONTRIBUTING.md#publishing-the-vs-code-extension)
describes the flow and its one-time setup.
