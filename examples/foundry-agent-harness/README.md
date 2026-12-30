# Foundry Agent Harness

An agent harness with a game-HUD terminal UI, built on `@foundry.sh/marbles` as
a library — no CLI, no `.foundry/marbles` folder, and no background Marbles
process. You enter a goal; a planner breaks it into a to-do list, a worker
executes each task while streaming replies and tool calls, and the finished
notes are stored as an artifact.

## Run

Build `@foundry.sh/marbles` from the repository root first, then start the
example (requires an installed, signed-in Claude Code CLI):

```sh
bun run build -F @foundry.sh/marbles
cd examples/foundry-agent-harness
bun run start
```

1. **Get Started menu:** Choose one of ten characters, a model (`sonnet`,
   `opus`, or `haiku`), and effort (`low`, `medium`, or `high`) using Left/Right
   and Up/Down (or Tab), then press Enter to lock the loadout for the mission.
2. **Mission screen:** Type a goal and press Enter. Follow-up goals continue the
   same planner and worker conversations. Use PgUp/PgDn to scroll, Up/Down to
   inspect skills and MCP servers in the status rail, and Ctrl+C to quit.
3. **Verdicts & XP:** When an encounter finishes (and the goal input is empty),
   a results card lets you press `A` to accept (banking XP toward levels), `R`
   to reject, or `Esc` to skip.

The status rail renders a live avatar (Kitty graphics protocol or Sixel where
supported, colored blocks otherwise) whose health tracks estimated context
occupancy against a 200,000-token window.

## How it uses Marbles

| Piece | Implementation |
| --- | --- |
| **Host engine** | `Engine` from `@foundry.sh/marbles/lib` with `MemorySessionStore`, `MemoryArtifactStore`, and a `Models` registry configured with `claudeCode` (`@foundry.sh/marbles/providers/claude-code`). |
| **Planner** | `agent` with structured `Output.object(...)` so each goal returns a typed list of 1–4 tasks in one persistent `engine.agents.session`. |
| **To-do list** | `tasks`: planned tasks chain via `dependsOn`, and the loop pulls `tasks.ready()` until done; the worker can append follow-up tasks via an in-process MCP server (`src/backlog.ts`, `add_todo`). |
| **Worker** | One `engine.agents.session` per mission streaming via `onText`, `onToolCall`, and `onToolResult`, backed by skills loaded via `skills.define(...)` from `.claude/skills/*/SKILL.md`. |
| **Artifacts** | `artifact`: each goal writes a version holding one Markdown file per completed task. |
| **Security** | Worker sessions run under a fail-closed `profile` (`runtimeMode: "approval-required"`, `unresolved: "deny"`, `maxSteps: 20`) and an `authority.approvalHook` in [`src/harness.ts`](./src/harness.ts) that permits only read-only tools (`Read`, `Glob`, `Grep`, `list_skills`, `load_skill`) plus the backlog MCP tool (`add_todo`) and denies everything else. |

Everything in Marbles stays in memory and ends with the process (Claude Code
still keeps its own session history on disk).

## Structure

| Path | Responsibility |
| --- | --- |
| [`src/harness.ts`](./src/harness.ts) | Immutable `Thread` runner, `equip(loadout)`, Marbles `Engine`, planner/worker sessions, and fail-closed `approvalHook`. |
| [`src/backlog.ts`](./src/backlog.ts) | In-process HTTP MCP server exposing `add_todo`. |
| [`src/model`](./src/model) | Pure data types and functions (`Thread`, `Encounter`, `Context`, `occupancyOf`, avatars, viewport, animation clock). |
| [`src/game`](./src/game) | Stateless encounter scoring (`factsOf`, `lineItems`, `scorecardOf`, `progressOf` — ranks S/A/B/C, XP toward `100 × level`). |
| [`src/hooks`](./src/hooks) | Stateful React/OpenTUI hooks for mission, thread, verdicts, draft, rail, portrait, scroll, viewport, and clock. |
| [`src/views`](./src/views) | Stateful screens (`AppView`, `BriefingView`, `HarnessView`, `LivePortrait`, `AvatarBoothView`). |
| [`src/components`](./src/components) | Presentational `layouts/` (`briefing`, `hud`, `avatar-booth`), `blocks/`, and TermCN `ui/` components. |
| [`stories`](./stories) & [`test`](./test) | [Textbook](https://textbook.sh) stories and offline Vitest suites. |

Nothing under `src/model`, `src/game`, `src/hooks`, `src/views`,
`src/components`, or `stories` imports `harness.ts` or `backlog.ts`, so the UI
renders and tests offline without a model or signed-in CLI.

## Stories and tests

```sh
bun run stories      # Open the Textbook story browser in the terminal
bun run stories:web  # Serve the story browser in a web browser
bun run test         # Run offline Vitest suites (model, game, hooks, layouts, views, harness, and all stories)
```

`test/stories-render.test.ts` renders every story once to ensure none throws,
renders empty, or leaks key listeners.

## TermCN components

`components.json` registers the [TermCN](https://www.termcn.dev) registry for
adding components via `bunx shadcn@latest add @termcn/opentui/<component>` (keep
`@opentui/react` pinned to the repository version). Copied `chat-message.tsx`
and `tool-call.tsx` are adapted to be stateless and controlled by props. Root
`biome.jsonc` skips `src/components/ui`, `src/hooks/use-theme.ts`, and
`src/lib/terminal-themes`, while `knip.json` ignores `src/components/ui` and
`src/hooks/use-theme.ts`.

## Customize

- **Switch harness provider:** Swap `claudeCode` from
  `@foundry.sh/marbles/providers/claude-code` for another provider (such as
  `codex`, `opencode`, or `pi`) and update `PROVIDER`, `MODELS`, and provider
  `settings` in [`src/harness.ts`](./src/harness.ts).
- **Persist state:** Pass persistent SQLite stores to `Engine` for runs,
  triggers, workspace records, sessions, and artifacts—or host the engine via
  `Marbles` from `@foundry.sh/marbles/sdk`, which wires durable SQLite stores
  from a `state` directory. See
  [Embedding the engine](../../apps/documentation/marbles/reference/embedding/engine.md).
- **Adjust tool permissions:** Edit `WORKER_ALLOWED_TOOLS` and the
  `authority.approvalHook` / `profile` configuration in
  [`src/harness.ts`](./src/harness.ts). See
  [Security](../../apps/documentation/marbles/concepts/security.md).
