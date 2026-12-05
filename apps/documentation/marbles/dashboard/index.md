---
title: Dashboard overview
description: Run and inspect Marbles workflows in the terminal dashboard, browse the catalog, follow the Feed, and check provider usage and settings.
sidebar:
  label: Overview
---

Run `marbles` from your project root to open the interactive terminal app. The
UI connects to the local background daemon that hosts your workspace; pressing
`q` closes the terminal UI while leaving your automations running (`marbles stop`
stops the daemon, and `marbles stop --workspace` detaches only the current
project).

## Six views, one keyboard

Switch top-level views from anywhere with `Shift` plus the view letter:

| Shortcut | View | What it shows |
| --- | --- | --- |
| `Shift+D` | Dashboard | Run counts, success rate, median run and queue times, tracked spend, workflow rankings, Latest activity, upcoming schedule, and the run tree. |
| `Shift+C` | Catalog | Every exported step, workflow, schedule, monitor, and observer discovered from `.foundry/marbles/`. |
| `Shift+F` | Feed | Published `feed.result` / `feed.artifact` reports and open `run.ask` prompts waiting on a human. |
| `Shift+U` | Usage | Provider accounts, live subscription limits, and per-model list prices. |
| `Shift+L` | Diagnostics | Live host and run logs with level, source, and text filters. |
| `Shift+S` | Settings | Persistent TUI theme and workspace rail toggle. |

Press `?` at any time for context-sensitive shortcuts, and `Esc` to step back
from an inspector, drawer, or search bar.

## Launching and answering work

- **Catalog (`Shift+C`).** Use `1` and `2` to focus Triggers and Marbles. Press
  `l` on any step or workflow to launch it; definitions with a Zod `.input()`
  schema open an interactive input form. Press `r` on a schedule to roll it
  immediately without waiting for its next slot.
- **Feed (`Shift+F`).** Open an entry with `Enter` to read reports or artifacts
  from [`feed.result` and `feed.artifact`](/marbles/core/runtime/feed).
  When a run pauses on [`run.ask.approval` or `run.ask.question`](/marbles/core/runtime/approvals),
  press `1`-`9` to pick a choice (approvals accept an optional note) or `a` to
  type a free-text reply. The suspended run resumes automatically.
- **Diagnostics (`Shift+L` or `d`).** Press `v` to raise the minimum log level
  (`debug`, `info`, `warn`, `error`), `o` to switch between all lines, run
  lines, and host lines, `/` to search, `f` to toggle follow mode, and `Enter`
  on any run log line to jump straight into that run's inspector.
- **Multiple workspaces.** When the daemon hosts more than one project, press
  `w` to open the workspace picker, `Shift+W` in Feed to cycle workspace scope
  (or `x` to view every workspace together), and `Shift+W` in Settings to toggle
  the workspace rail.

## Go deeper

- [Economics & usage](/marbles/dashboard/economics): understand what workflows
  cost, how often they run, how long they take, and how much provider headroom
  you have left.
- [Runs, threads & streams](/marbles/dashboard/runs-and-streams): read live
  agent threads in the Run Inspector, steer or pause active steps, and see how
  each stream item maps back to your TypeScript code.
