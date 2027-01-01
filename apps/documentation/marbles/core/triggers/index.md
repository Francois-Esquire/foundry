---
title: Marbles Triggers
description: Start Marbles workflows on a schedule, monitor files and HTTP sources for changes, or use an observer to respond to workspace events.
sidebar:
  label: Overview
date: 2026-12-04
lastModified: 2027-01-01
---

Triggers are how behavior happens without you typing a command. Marbles gives
you three trigger primitives covering every reason an automation starts:

| Trigger | Driven by | Typical job |
| --- | --- | --- |
| [`schedule`](/marbles/core/triggers/schedules) | **Time** (calendar slots & intervals) | Nightly reviews, weekly reports, periodic heartbeats, inline scheduled callbacks. |
| [`monitor`](/marbles/core/triggers/monitors) | **The world** (file globs & HTTP URLs) | Watch docs or configs for edits, patrol upstream releases or status pages. |
| [`observe`](/marbles/core/triggers/observers) | **Workspace state** (committed events) | Dispatch ready `tasks`, react to failed runs, react to shared artifacts or new sessions. |

Exports in this pillar: `schedule`, `monitor`, `observe`.

## Export to register

Every trigger must be exported (`export const ...`) at module top level.
Unexported schedules, monitors, and observers are never registered and produce a
load warning in `marbles list`:

```ts
import { feed, monitor, observe, run, schedule, step } from "@foundry.sh/marbles";

export const audit = step("audit").exec("bun run lint");

export const nightly = schedule(audit).at({ hour: 2 });
export const docsWatch = monitor("docs/**/*.md")
  .name("docs")
  .every("5m")
  .do(async () => {
    await run.enqueue(audit);
  });
export const onFailure = observe(
  run,
  (event) => feed.log.warn(`Run ${event.data.runId} failed`),
  { types: ["run.failed"] }
);
```

## How triggers connect to the daemon

Triggers run continuously whenever the workspace is hosted by the Marbles daemon
(`marbles` or `marbles start`). You can also test any schedule or monitor on
demand with `marbles trigger <key>`, or inspect all registered triggers and
observers with `marbles list` and `marbles workspaces`.

Trigger continuity is distinct from [run durability](/marbles/concepts/durability):
a later poll, clock tick, or event starts a new run or handler call, while a
retry repeats a failed attempt inside one run.

## Direct launch vs. the outer loop

Every trigger can either launch work directly or feed the workspace
[backlog](/marbles/core/tasks):

- **Direct launch** fits independent rituals, such as `schedule(weekly).at(...)`
  or a `monitor` given a workflow (`monitor(source).do(review)`).
- **Task-driven dispatch** fits work that should wait on dependencies, carry
  metadata, or stay visible in the backlog. Have a `schedule` or `monitor`
  call `tasks.create(...)` and let an `observe(tasks, ...)` handler enqueue
  runs with `{ key }`.

Start with:
- [Schedules](/marbles/core/triggers/schedules)
- [Monitors](/marbles/core/triggers/monitors)
- [Observers](/marbles/core/triggers/observers)
