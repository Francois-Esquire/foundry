---
title: Marbles Dashboard
description: Triage runs that need you, launch Marbles workflows, read the Feed, track usage, and ask the Marbles Wizard from the terminal TUI.
sidebar:
  label: Overview
date: 2026-12-04
lastModified: 2027-01-01
---

Run `marbles` from your project root to open the interactive terminal app. The
UI connects to the local background daemon that hosts your workspace; pressing
`q` closes the terminal UI while leaving your automations running (`marbles stop`
stops the daemon, and `marbles stop --workspace` detaches only the current
project).

## Five destinations

The header names five places. Click one, find it in Command K, or press its
key:

| Destination | Key | What it shows |
| --- | --- | --- |
| Dashboard | `h` or `Shift+D` | Activity across your runs, what is in progress, and what finished. |
| Runs | `3` | Runs that need you first, then failures, live work, the queue, and history. |
| Library | `m` | Every exported workflow, step, schedule, monitor, and observer, with launch and roll. |
| Usage | `Shift+U` | Spend, tokens, cost drivers, and provider limits; `u` opens the run usage breakdown. |
| Diagnostics | `d` or `Shift+L` | Host and run logs, then Infrastructure and Agent coverage (`Tab`). |

Settings (`Shift+S`) and Activity (`Shift+F`), where Feed posts, approvals,
and questions arrive, open from anywhere too.
Press `?` at any time for context-sensitive shortcuts, and `Esc` to step back
from an inspector, drawer, or search bar.

## Command K

`Ctrl+K` (or `⌘K`) opens one search over pages and resources. Before you type,
it lists what needs your attention: runs waiting on an approval or answer,
then failures, then live work and the next queued runs. The five
destinations, Workspaces, Settings, and **Ask the Wizard** follow. Type to
search every page and resource; `Tab` previews a match and `Enter` opens it.

## The Marbles Wizard

The Wizard explains what Marbles sees and proposes the next step. Open it
with **Ask the Wizard** in Command K, or with `Shift+W` from keyboard help.
On a failed or blocked run, `Shift+W` opens it with that run: the failed step,
its error, and recent logs. When the daemon could not load the workspace, it
starts from the load error instead.

The Wizard separates what it observed from what it infers. A proposal that
changes something, such as running a workflow again, enabling a detected
provider, or asking an agent for a read-only second opinion, runs only after
you press `y`. A run from another workspace is explained but not changed from
here. While it is open the dashboard
behind it ignores keys. `Esc` or `Ctrl+C` closes it and leaves you where you
were.

## Launching and answering work

- **Library (`m`).** Press `Enter` to open a step, workflow, or schedule,
  then `l` to launch it or `r` to roll a schedule immediately without waiting
  for its next slot. Definitions with a Zod `.input()` schema open an
  interactive input form. In Catalog (`Shift+C`), `l` launches the selected
  step or workflow without opening it.
- **Activity (`Shift+F`).** Open an entry with `Enter` in the Feed reader to
  read reports or artifacts
  from [`feed.post`](/marbles/core/runtime/feed).
  When a run pauses on [`run.ask.approval` or `run.ask.question`](/marbles/core/runtime/approvals),
  press `1`-`9` to pick a choice (approvals accept an optional note) or `a` to
  type a free-text reply. The suspended run resumes automatically.
- **Diagnostics (`d` or `Shift+L`).** Press `v` to raise the minimum log level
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
