# Marbles

A local TypeScript runtime, daemon, terminal Control Room, and MCP server for autonomous workflows and coding agents.

[![npm: @foundry.sh/marbles](https://img.shields.io/npm/v/@foundry.sh/marbles?label=%40foundry.sh%2Fmarbles&color=1c1a17)](https://www.npmjs.com/package/@foundry.sh/marbles)
[![License: MIT](https://img.shields.io/badge/license-MIT-3f3f46)](https://github.com/Francois-Esquire/foundry/blob/main/LICENSE)

**[Interactive walkthrough](https://foundry.sh/marbles/#walkthrough)** · **[Docs](https://francois-esquire.github.io/foundry/marbles)** · **[Primitives](https://francois-esquire.github.io/foundry/marbles/primitives)** · **[Solutions](https://francois-esquire.github.io/foundry/marbles/use-cases)** · **[Field Notes](https://foundry.sh/field-notes/)**

## Install

Headless commands run on Node.js or Bun. The interactive terminal dashboard requires Bun.

```sh
bun add --global @foundry.sh/marbles
marbles                  # Opens the onboarding wizard & Control Room (no API key needed)
```

Install in your project for TypeScript editor types:

```sh
bun add --dev @foundry.sh/marbles
```

Codex and Pi talk directly to their CLIs on `PATH`. Claude Code uses the optional Agent SDK alongside Marbles:

```sh
bun add --global @anthropic-ai/claude-agent-sdk@0.3.330 @anthropic-ai/sdk@1.12.0
```

### Offline docs & agent skill

Every `@foundry.sh/marbles` package ships its own version-matched `llms.txt` and curated skill:

```sh
marbles skill install    # Installs into .agents/skills/marbles and .claude/skills/marbles (--global for ~)
marbles docs             # Lists bundled references offline
marbles docs api         # Prints the API reference for this installed version
```

## Write one workflow

Put your automations in `.foundry/marbles/`. Save this as `.foundry/marbles/release-notes.ts`:

```ts
import { agent, feed, run, step, workflow } from "@foundry.sh/marbles";

const writer = agent({
  model: "claude-sonnet-4-6",
  prompt: "Draft concise release notes from the git log.",
});

const tests = step("tests").exec(["bun", "run", "test"]);
const draft = step("draft", async () => {
  const { text } = await writer.generate("Summarize changes since the last tag.");
  return text;
});

const signOff = step("sign-off", async ({ draft: notes }: { draft: string }) => {
  const answer = await run.ask.approval({
    body: notes,
    title: "Publish these release notes?",
  });
  if (answer.choice === "approve") {
    await feed.post({ caption: notes, title: "Release notes approved" });
  }
  return answer;
});

export const releaseNotes = workflow("release-notes")
  .parallel({ draft, tests })
  .next(signOff);
```

Run it from your project root:

```sh
marbles list
marbles trigger release-notes           # Run in the foreground
marbles trigger release-notes --async   # Queue in the daemon and print its run ID
marbles watch <runId>                   # Replay and follow a run's live output
```

For a zero-provider starter step, run `marbles` on an empty workspace and approve the `inventory` starter, or run `marbles setup workspace --starter inventory`.

## Control Room & Wizard

Running `marbles` attaches the workspace to the local daemon (keeping schedules, monitors, and source reloads running) and opens **Control Room** (see the [interactive walkthrough](https://foundry.sh/marbles/#walkthrough)):

- **Five destinations:** `Dashboard` (`Shift+D`), `Runs` (`3`), `Library` (`m`), `Usage` (`Shift+U`), and `Diagnostics` (`Shift+L`).
- **Attention-first triage:** Runs waiting on approval or paused (`◆`) appear first, followed by latest workflow failures (`×`), running (`◉`), and queued (`○`).
- **Command K (`Ctrl+K` / `⌘K`):** Opens with urgent and live runs first, then destinations and instant search across specialist pages (`Cost drivers`, `Infrastructure`, `Agent coverage`, `Provider limits`).
- **Run controls:** Inside a run, steer live agents (`s`), pause/resume (`p`), answer pending approvals (`i`), inspect steps and streams (`[` / `]`), or open the **Marbles Wizard** (`Shift+W`) for approval-gated diagnosis.

## CLI & MCP

| Command | What it does |
| --- | --- |
| `marbles` | Attach workspace, start daemon if needed, and open Control Room. |
| `marbles trigger <name> [--async] [--key <k>]` | Run a step, workflow, schedule, or monitor (foreground or queued). |
| `marbles watch <runId>` | Replay and follow saved output until completion. |
| `marbles start` / `marbles stop [--workspace]` | Manage the background daemon or stop hosting the current workspace. |
| `marbles mcp` | Serve the global stdio MCP server (`claude mcp add --scope user marbles -- marbles mcp`). |
| `marbles docs [topic]` / `marbles skill [install\|show\|path]` | Read bundled docs or install the curated skill offline. |
| `marbles setup [--yes]` | Configure providers, MCP, skills, and starter automations. |

Pass `--json` to data commands (`list`, `trigger`, `workspaces`, `tasks`, `runs`, `sessions`, `artifacts`, `sandboxes`, `settings`) for structured stdout.

## Embedding & SDK

- `@foundry.sh/marbles` — authoring primitives (`step`, `workflow`, `agent`, `durable`, `schedule`, `monitor`, `observe`, `artifact`, `tasks`, `worktree`, `sandbox`, `usage`, `budget`, `feed`, `prompt`, `defineConfig`).
- `@foundry.sh/marbles/sdk` — Node/Bun SDK (`Marbles`) for hosting workspaces programmatically.
- `@foundry.sh/marbles/lib` — portable Web-standard host layer (`Engine`, `Catalog`, stores).
- `@foundry.sh/marbles/providers/*` — opt-in provider adapters (`claude-code`, `codex`, `gateway`, `pi`, `vercel`, `cursor`, `opencode`, `antigravity`, `hermes`).

## Documentation

| Topic | Guide |
| --- | --- |
| Getting started & onboarding | [Installation](https://francois-esquire.github.io/foundry/marbles/get-started/installation) · [Quickstart](https://francois-esquire.github.io/foundry/marbles/get-started/quickstart) |
| Primitives & complete systems | [Primitives map](https://francois-esquire.github.io/foundry/marbles/primitives) · [Seven Solutions](https://francois-esquire.github.io/foundry/marbles/use-cases) |
| Control Room & Wizard | [Marbles UI](https://francois-esquire.github.io/foundry/marbles/get-started/marbles-ui) · [Dashboard](https://francois-esquire.github.io/foundry/marbles/dashboard) |
| Reference | [API](https://francois-esquire.github.io/foundry/marbles/reference/api) · [CLI](https://francois-esquire.github.io/foundry/marbles/reference/cli) · [MCP](https://francois-esquire.github.io/foundry/marbles/reference/mcp) |
| Operations & architecture | [State](https://francois-esquire.github.io/foundry/marbles/reference/operations/state) · [Security](https://francois-esquire.github.io/foundry/marbles/concepts/security) · [Troubleshooting](https://francois-esquire.github.io/foundry/marbles/reference/operations/troubleshooting) |
| Embedding & contributing | [Embedding](https://francois-esquire.github.io/foundry/marbles/reference/embedding/engine) · [Contributing](https://francois-esquire.github.io/foundry/marbles/contributing) |
