# Terminal UI stories

Marbles' terminal UI is developed with [Textbook](https://textbook.sh)
stories. From `apps/marbles`:

```sh
bun run stories
bun run stories:web
```

`stories` opens the story browser in the terminal; `stories:web` serves it in a
browser at `http://localhost:8008/`. Both load every `stories/**/*.stories.tsx`
file. Stories render the real views and components with deterministic data from
`stories/fixtures/` (`snapshot.ts`, `scenarios.ts`, `control-room.ts`,
`feed.ts`, `inspector.ts`, and `provider-usage.ts`), which the tests share. They
do not start schedules, connect to models, or read persisted state.

Story files mirror the source they show: `stories/ui/`, `stories/blocks/`
(including `stories/blocks/control-room/` and `stories/blocks/workflow/`), and
`stories/layouts/` follow `src/components/`, and `stories/views/` follows
`src/tui/views/`. Unbuilt future TUI explorations with simulated data live in
[`stories/next/`](./next/README.md) (`Next/*`) and are removed once their
features graduate into `src/`. Titles use the same grouping (`UI/Tabs`,
`Blocks/Activity`, `Blocks/Room Shell`, `Blocks/Workflow Map`,
`Layouts/Control Room`, `Views/Control Room`). Each state is its own story.
`stories/frame.tsx` gives a story a fixed-size themed frame, and
`stories/render-react-story.tsx` mounts React content for Textbook.

A view story reaches a state the way a user would, by pressing keys:
`stories/views/replay-keys.tsx` wraps the view in `ReplayKeys` with a replay,
`{ keys, shows }`. It presses `keys` in order into the view, then counts as
finished; `shows` is text that only the state the story describes puts on
screen, such as a page title, a dialog prompt, or an error message. Each
replayed key event carries `replay: true`, which tells Textbook's browser to
pass the key straight to the story instead of reading it as a browser shortcut.

`test/stories.test.ts` runs every story in-process through Vitest (and is also
exposed as the dedicated `"stories"` Vitest project):

```sh
bun run test:stories
bun run test:stories -t "Views/Control Room"
STORY_FILTER="Views/Control Room" bun run test:stories
STORY_SCREENSHOTS=1 bun run test:stories -t "Views/Control Room"
```

- Every story file is swept in one shared OpenTUI test renderer to verify it
  renders a non-blank frame, settles any `ReplayKeys` sequences to their
  `shows` state, logs no warnings or errors, and releases all `keypress`
  listeners on unmount.
- Stories authored with `defineStory` from `stories/story.ts` can declare
  `viewport`, `tags`, `kittyKeyboard`, and an interactive `play(ctx)` scenario.
  Each story with `play` registers as its own Vitest test under
  `story play scenarios` (`"<Group Title> / <Story Name>"`), so `-t` filters
  segments and subsegments directly.
- `ctx.ansi()`, `ctx.svg()`, and `ctx.snapshot(label?)` render deterministic
  zero-browser 24-bit ANSI and monospace SVG captures from OpenTUI's span
  buffer. Setting `STORY_SCREENSHOTS=1` writes SVG snapshots to
  `.cache/story-screenshots/`.

## Control Room navigation

| Keys | Action |
| --- | --- |
| Ctrl+K / ⌘K / `/` | Open the command menu to jump to any page or search runs, steps, definitions, triggers, posts, and inventory |
| Tab / Space in menu | Preview (`peek`) the selected non-page match |
| Shift+D / C / F / U / L / S | Open Dashboard / Catalog & triggers / Activity / Usage / Diagnostics / Settings |
| `d` / `h` | Open Diagnostics / return to the Dashboard (Home) from anywhere |
| `Shift+W` | Open the Wizard (from a failed or blocked run, starts with that run) |
| `m` / `3` / `u` | Open Library / Runs / Usage breakdown from list pages |
| Tab | Switch between Activity and In progress on Dashboard, cycle related pages on other Control Room pages, or switch lists in Catalog |
| `←` / `→` on Activity | Filter Activity entries (All, Approvals, Results, Activity, Feedback, Artifacts) |
| Space on a post | Expand or fold the selected Activity entry |
| `r` on a post / resource page | Open the linked run / refresh inventory |
| `w` / `g` | Open the workspace scope switcher / toggle single-workspace vs. Global view |
| `↑` / `↓` | Select rows, scroll expanded posts or details, or navigate workflow steps |
| Enter / Esc | Open the selected item or step thread / step back or close overlays |
| `o` on a run or step | Toggle timing, usage, and metadata facts vs. workflow map / step thread |
| `[` / `]` on a run or step | Switch inspector tabs (Overview, Input, Output, Logs, Stream) |
| `s` / `i` / `p` / `k` | Steer or interact / answer waiting request / pause or resume / cancel run or stop activity |
| `a` / `e` | Jump to an active step / latest failure |
| `b` | Return from step or activity details to its run |
| `l` / `f` / `v` / `x` | Launch definition / filter runs / toggle trigger configuration / clear filters |
| `v` / `o` / `f` / `/` / `x` in Diagnostics | Minimum level / source / follow / search / clear log filters |
| Tab / `↑` `↓` / `[` `]` / `p` / Shift+W in Settings | Switch scope / change theme / select provider / toggle provider / toggle workspace rail |
| `?` | Open keyboard help; Esc or `?` closes it |
| `q` / Ctrl+C | Open the quit confirmation; Ctrl+C again quits immediately |

## Composition

- `src/components/ui/`: adapted termcn Badge, Tabs, Key Value, JSON, Log, Dialog, themed text, and the theme singleton, plus panels, selectable rows, actions, tags, words, sparkle field, text input, and form focus. Nothing in `ui/` imports blocks or layouts.
- `src/components/blocks/`: domain components, organized with `control-room/` (`activity.tsx`, `list.tsx`, `ribbon.tsx`, `section.tsx`, `shell.tsx`, `summary.tsx`) and `workflow/` (`message.tsx`, `run-map.tsx`, `step.tsx`) alongside shared blocks (catalog, feed list/meta/reader, run inspector/overview/stream, provider usage, operating overview, logs, settings, workspaces, keyboard help, quit dialog, prompt/search bars, launch argument form, and setup/splash cards). Blocks import no layouts.
- `src/components/layouts/`: chrome with `ReactNode` slots. `dashboard.tsx` arranges the outer four regions (header, above, body with main/rail/drawer, below) and exports `dashboardMain`; `control-room.tsx` arranges the wide split vs. narrow single-column Control Room body (`RoomLayout`) and exports `roomLayout`; `catalog.tsx`, `feed.tsx`, `setup-flow.tsx`, and `splash.tsx` arrange their dedicated views.
- Components are presentational: props and callbacks in, rendering out. They import React, OpenTUI, other components, and `model/` types (and `lib/` types only where `model/` has none), never `cli/` or `tui/`; `test/components-imports.test.ts` enforces it and the layering above. Blocks that select take the selection type as a type parameter.
- `src/tui/views/dashboard.tsx`: mounts the Control Room shell inside `DashboardLayout`, delegating header, body, footer, and command menu to `src/tui/views/control-room.tsx`, workflow run maps and step threads to `src/tui/views/workflow.tsx`, catalog/feed/accounts/breakdown/inspector surfaces to `dashboard-main.tsx` (`dashboard-catalog.tsx`, `dashboard-usage.tsx`, `feed.tsx`, `inspector.tsx`), and Logs/Settings drawers to `dashboard-drawer.tsx`.
- `src/tui/state/commands/`: modular command tables (`drawer.ts`, `feed.ts`, `navigation.ts`, `room.ts`, `run.ts`, `types.ts`) composed by `src/tui/state/dashboard-commands.ts` to drive key handling, footer hints, and keyboard help.
- `src/tui/state/control-room/`: Control Room navigation and projections (`attention.ts`, `pages.ts`, `model.ts`, `reducer.ts`, `rows.ts`, `search.ts`, `summary.ts`, `inventory.ts`, `navigation.ts`, `workflow.ts`, `use-activity.ts`), backed by `src/tui/client-inventory.ts` in the live CLI.
- `src/tui/state/`: dashboard state reducer (`dashboard-state.ts`), hook orchestration (`use-dashboard.ts`, `use-feed.ts`), model/tree/rows/metrics/inspector/usage/stream helpers (`dashboard-model.ts`, `dashboard-tree.ts`, `dashboard-rows.ts`, `dashboard-metrics.ts`, `dashboard-views.ts`, `feed-model.ts`, `feed-answer.ts`, `inspector.ts`, `operating-model.ts`, `provider-usage.ts`, `run-actions.ts`, `run-stream.ts`, `splash-model.ts`, `usage-format.ts`), and `src/tui/theme.ts`.
- `src/model/`: plain snapshot, metrics, connection, settings, usage, JSON, and log entry types shared by the runtime layer and `src/components/`.

The host supplies a snapshot and a close callback. Components do not query state,
invoke workflows, or own the renderer. Runs have distinct IDs and contain observed
step instances with stable IDs and nested children. Definitions remain separate
from executions, so workflows and standalone steps appear before they have runs.
Only observed steps belong in the run tree; future dynamic steps are not inferred.

Inputs, results, and trigger configuration accept JSON values. Log entries carry
stable IDs and optional step IDs. Timestamps and elapsed times are display-ready
strings supplied by the host. The live CLI uses `src/cli` and `src/tui` to map
engine records into the same views. Run `bun run start` or `bun run start -- trigger <name>`
for real configuration, triggers, execution history, and shutdown. Story fixtures
remain isolated from that runtime.

## termcn source

Vendored from the [OpenTUI registry](https://termcn.dev/docs/registry) on 2026-09-22:

- `https://termcn.dev/r/opentui/badge.json`
- `https://termcn.dev/r/opentui/tabs.json`
- `https://termcn.dev/r/opentui/key-value.json`
- `https://termcn.dev/r/opentui/json.json`
- `https://termcn.dev/r/opentui/log.json`
- `https://termcn.dev/r/opentui/dialog.json`
- `https://termcn.dev/r/opentui/use-theme.json`
- `https://termcn.dev/r/opentui/theme-default.json`
- `https://termcn.dev/r/opentui/types.json`

Local adaptations use the repository's `~/` alias and Ultracite formatting. Tabs
are controlled by the host and never write terminal escape sequences. JSON uses
unambiguous paths for array items and object keys. Keyboard handlers honor focus;
logs retain their position when follow is paused. Dialog adds a modal backdrop,
scrollable body, mouse actions, and a default cancel choice on each open. Theme
files live under `components/ui`; unused provider and motion APIs are omitted.

The setup composition adapts termcn's [OpenTUI Setup Flow](https://www.termcn.dev/docs/templates/opentui/setup-flow)
and Select components. Form input uses OpenTUI input/textarea primitives, with
keyboard focus and mouse actions. Views receive snapshots and callbacks; the
live host creates configs and dispatches runs.
