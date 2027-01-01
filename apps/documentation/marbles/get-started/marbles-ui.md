---
title: Marbles Dashboard & Approvals
description: Monitor live runs in the Marbles terminal dashboard, inspect logs and agent turns, track usage, and answer approvals in the Feed.
sidebar:
  label: Dashboard and approvals
date: 2026-11-24
lastModified: 2027-01-01
---

An automation you cannot see is hard to trust. Run `marbles` from your project
root to open the interactive terminal dashboard while the background daemon
keeps your workspace hosted.

## Where things live

| What you want to see | Where to look |
| --- | --- |
| Runs waiting on you, failed, or live | Runs (`3`), empty Command K (`Ctrl+K`), `marbles runs` |
| One run's steps, logs, and live agent turns | Run inspector, or `marbles watch <runId>` |
| Open approvals and questions | Activity (`Shift+F`), or `i` on a waiting run |
| Reports and saved artifacts | Activity and its Feed reader, `marbles artifacts` |
| Registered steps, workflows, schedules, monitors, observers | Library (`m`), `marbles list` |
| Hosted workspaces and daemon status | `marbles workspaces` |
| Task backlog | `marbles tasks list`, `marbles tasks list --ready` |
| Agent conversations | `marbles sessions` |
| Spend, workflow counts, and provider limits | Usage (`Shift+U`), or `u` for the run usage breakdown |
| Why something failed, and what to do next | The Marbles Wizard (`Shift+W`) |

## Navigate the dashboard

The header names five destinations. Click one, press its key, or find it in
Command K:

- **Dashboard (`h`).** Activity across your runs, what is in progress, and
  what finished.
- **Runs (`3`).** Runs that need you first, then failures, live work, the
  queue, and history.
- **Library (`m`).** Every exported step, workflow, and trigger. Press
  `Enter` to open an item, then `l` to launch it or `r` to roll a schedule;
  definitions with an `.input()` schema open a form. In Catalog (`Shift+C`),
  `l` launches the selected step or workflow directly.
- **Usage (`Shift+U`).** Spend, tokens, cost drivers, and live provider
  limits; `u` opens the run usage breakdown.
- **Diagnostics (`d`).** Live host and run logs, then Infrastructure and Agent
  coverage.

`Ctrl+K` opens Command K. Before you type, it lists the runs that need you,
then failures and live work, then the destinations and **Ask the Wizard**.
Press `Enter` on any run to open its inspector, where agent turns stream as a
live thread of text, tool calls, media blocks, and approval requests. While a
step is running:

| Key | Action |
| --- | --- |
| `s` | Steer an active agent turn or send input to a running command |
| `p` | Pause the step, or resume it with an optional prompt |
| `k` | Cancel the run |
| `i` | Jump to the Feed prompt this step is waiting on |
| `d` | View logs in Diagnostics |

On a failed or blocked run, `Shift+W` opens the
[Marbles Wizard](/marbles/dashboard#the-marbles-wizard) with that run. It
explains what it observed, what it infers, and the next step it proposes, and
changes nothing until you approve.

Press `?` for every shortcut, or see the [Dashboard guide](/marbles/dashboard)
for the full view reference, [Economics & usage](/marbles/dashboard/economics),
and [Runs, threads & streams](/marbles/dashboard/runs-and-streams). Pressing `q`
closes the dashboard while leaving the daemon running in the background
(`marbles stop` stops the daemon; `marbles stop --workspace` detaches only the
current project).

## Pause a workflow for approval

Add `run.ask.approval(...)` anywhere a human should sign off before a side
effect happens:

```ts
import { run, step } from "@foundry.sh/marbles";

export const gatedDeploy = step("gated-deploy").do(async () => {
  const decision = await run.ask.approval({
    title: "Deploy to production?",
    body: "All checks passed on main.",
  });
  if (!decision.approved) {
    return { deployed: false, note: decision.note };
  }
  await run.exec(["bun", "run", "deploy"]);
  return { deployed: true };
});
```

When `gated-deploy` reaches `run.ask.approval`, Marbles saves the run as
`suspended`, releases its pool slot, posts the prompt in the Feed, and lists
the run first in Runs and Command K. Press a
number key to approve or reject (with an optional note). The run resumes and
continues automatically, even if you quit the dashboard or restarted the daemon
in the meantime.

## Track spend and balance across providers

Press `Shift+U` to open Usage for spend, tokens, cost drivers, live
subscription headroom, and model prices, or `u` for the per-run breakdown,
without leaving the terminal. See
[Economics & usage](/marbles/dashboard/economics) for how workflow rankings,
run counts, and provider limits fit together.

Inside your scripts, read `workflow.stats` for live turn and token counts, or
call `usage.share("claude-code")` to switch routes automatically before hitting a
weekly cap. See [Budgets and routing](/marbles/concepts/budgets-and-routing)
for subscription spillover, model tiering, and dollar caps.

## Inspect from the shell

Every read-only inspection command supports `--json` for scripting:

```sh
marbles list              # validate modules and print registered exports
marbles workspaces        # daemon status and every hosted workspace
marbles runs              # recent runs and step statuses
marbles watch <runId>     # stream live output until a run settles
```

`marbles watch` exits `0` on completion and `1` on failure or cancellation.
Closing the watcher never cancels the run.

Next: [Make it automatic](/marbles/get-started/outer-loop) wires schedules,
monitors, and a reactive task backlog so work starts without you.
