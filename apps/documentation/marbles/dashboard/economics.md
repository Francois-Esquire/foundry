---
title: Marbles Economics & Usage
description: Inspect per-workflow spend, invocation counts, timing, provider limits, and model pricing in the Marbles TUI and tie them back to code.
sidebar:
  label: Economics & usage
date: 2026-12-04
lastModified: 2027-01-01
---

Once automations run on schedules and triggers, you need to see more than
whether a single run succeeded. You need to know which workflow runs most
often, which one takes the longest, what each workflow and agent costs, and how
much subscription headroom remains before a limit hits.

The terminal UI splits this into two complementary places: **workspace
economics** on the Dashboard (`Shift+D` and `u`), and the **Usage**
destination (`Shift+U`), whose pages run from spend to provider accounts and
pricing.

## Workflow counts, reliability, and rankings (`Shift+D`)

The Dashboard operating header summarizes every recorded run in the workspace:

- **Run counts by state.** Live totals for `running`, `waiting` (paused or
  awaiting approval), `queued`, `complete`, `failed`, and `cancelled`.
- **Success rate and latency.** Overall pass rate across settled runs, plus
  median run duration and median queue wait time.
- **Tracked spend.** Combined reported and estimated USD spend alongside total
  agent turns recorded in the workspace.
- **Workflow rankings.** Side-by-side rankings of your workflows by **total
  spend** and by **elapsed time with invocation count** (for example,
  `12m 10s · 14 runs`). This surfaces both expensive workflows and high-frequency
  workflows that quietly dominate runtime.

## Per-workflow and per-agent breakdown (`u`)

Press `u` on the Dashboard view to open the full **Usage breakdown** drawer
(scroll with `↑`/`↓`, close with `Esc` or `u`):

- **Total workspace spend and tokens** across recorded runs.
- **By workflow:** cost and token counts attributed to each workflow name, so
  you can compare a nightly sweep against a per-PR review.
- **By agent:** cost and token counts grouped by agent ID, showing whether one
  agent definition (or model tier) accounts for most of your bill.
- **Outside runs and completeness notes.** If any turns happened outside a run,
  were recovered from transcripts, could not be attributed, remain unsaved, or
  had an unreadable record, the drawer prints explicit warnings rather than
  silently hiding missing spend.

## Usage pages, provider limits, and model prices (`Shift+U`)

Press `Shift+U` to open **Usage**, per-run token history grouped by workflow
and agent. `Tab` walks its related pages in order: **Cost drivers** (ranked
USD spend), **Run spend** (per run), **Project mix** (runs in the snapshot),
then **Provider accounts & limits**. That last page has two tabs, switched
with `Tab`, `[`, or `]`:

- **Accounts & Limits.** Lists every signed-in subscription account (registered
  under its configured provider ID, such as `"claude-code"` and `"codex"` —
  check configured IDs with `usage.list()`) alongside any custom budget account
  registered via `usage.add(...)`. Move between accounts with `j`/`k` or
  `↑`/`↓` to inspect hourly and weekly utilization bars, reset countdowns,
  per-model quota windows, billing type, and recorded spend. Press `r` to force
  a fresh live query against configured providers.
- **Model Prices.** Displays list pricing across configured providers and
  models (input, output, cache read, cache write, and context window size) so
  you can pick cheaper tiers without leaving the terminal.

## Tie dashboard numbers back to your code

Every figure in the Dashboard and Usage views maps directly to an authoring
primitive you can read or act on in TypeScript:

| What you see in the TUI | How to read or control it in code | Where to learn more |
| --- | --- | --- |
| Per-workflow spend, turns, and tokens | Read `workflow.stats` or `run.stats` inside a step and publish summaries with `feed.post(...)` | [Runtime / Execution](/marbles/core/runtime/execution) |
| Subscription utilization and reset windows | Call `await usage.share("claude-code", "weekly")` or `await usage.query("claude-code")` inside a deferred `agent(...)` | [Core / Agents / Models & usage](/marbles/core/agents/models-and-usage) |
| Custom dollar caps and budget accounts | Register a spend reader with `usage.add(...)` and gate steps with `await usage.budget(name)` | [Concepts / Budgets and routing](/marbles/concepts/budgets-and-routing) |
| Model prices and tier choices | Route routine steps to cheaper models with `reviewer.extend({ model })` and check availability with `models.available(...)` | [Concepts / Budgets and routing](/marbles/concepts/budgets-and-routing) |
| High invocation count or queue wait | Adjust `schedule(...)` cadence, coalesce triggers, or raise concurrency limits in `defineConfig({ pools })` | [Core / Configuration](/marbles/core/configuration) |

Next: [Runs, threads & streams](/marbles/dashboard/runs-and-streams).
