---
title: Make it automatic
description: Trigger Marbles automations on schedules or file monitors, then connect a tasks backlog and observe so ready work dispatches itself.
sidebar:
  label: Make it automatic
---

Running `marbles trigger` by hand is useful, but the point of scripting a
ritual is letting something else start it. Start with a direct `schedule` or
`monitor`, then add a `tasks` backlog when work needs dependencies, retries
across runs, or multiple producers.

## Start with a schedule or monitor

The quickstart reviewer runs with your local harness's permissions, even
when you're away. Configure the harness for [read-only access](/marbles/concepts/security)
before you automate reviews of uncommitted work.

Export a `schedule` or `monitor` from any file in `.foundry/marbles/`:

```ts
import { monitor, schedule } from "@foundry.sh/marbles";
import { prePush } from "./pre-push";

export const nightlyCheck = schedule(prePush).at({ hour: 2 });

export const sourceWatch = monitor("src/**/*.ts")
  .name("source")
  .every("10m")
  .do(({ files }) => {
    if (files?.modified.length) {
      return prePush();
    }
  });
```

Start the background daemon with `marbles start`. Schedules tick on their clock
and monitors poll on their cadence even after you close your terminal. Test the
monitor immediately with `marbles trigger source`, and stop the daemon anytime
with `marbles stop`.

## Write the loop

Direct triggers work well for standalone checks. When work comes from several
places (you, a monitor, a schedule, or an MCP client) or needs dependency
ordering, put `tasks` and `observe` in the middle.

Save this complete module in a scratch project as
`.foundry/marbles/outer-loop.ts` (it needs no model account):

<include>./_example/outer-loop.ts</include>

Four pieces make the loop work:

- `check-task` runs tests with `run.exec`, records the exit code on task
  metadata, and completes the task. Taking `task` in its input links every run
  to the task it served.
- `claim` moves a task from `open` to `active` atomically. `requireReady: true`
  refuses tasks with unfinished dependencies, and `expectedRevision` rejects
  stale reads.
- `dispatchChecks` observes `tasks`. After every committed task change, it
  queries `tasks.ready()` for unblocked tasks tagged `checks`, calls
  `run.enqueue(...)` with a deduplication key, and claims each task.
- `flagFailures` observes `run` for `run.failed` and `run.cancelled` events,
  reads the run with `run.get(event.data.runId)`, increments `attempt`, and
  retags the task `needs-owner`.

Because `dispatchChecks` queries `tasks.ready()` on every change, tasks with
`dependsOn` edges created in code (`tasks.create({ dependsOn: [first.id], ... })`)
automatically unlock and dispatch the moment their prerequisite completes.

## Run it

Start the daemon and queue two tasks from the CLI:

```sh
marbles start
marbles tasks create "Check the release branch" --tag checks --json
marbles tasks create "Check docs links" --tag checks --json
```

A few seconds later, inspect the tasks and runs:

```sh
marbles tasks list --json
marbles runs
```

Both tasks finish `completed` with `exitCode` in metadata. If a check run
fails or is cancelled, `flagFailures` bumps `attempt` and retags it
`needs-owner`. After fixing the cause, reopen it with:

```sh
marbles tasks update <id> --status open --tag checks
```

The observer sees the reopened task and enqueues `attempt-1` with a fresh
deduplication key. Stop the daemon with `marbles stop` when done.

For the full rules behind keyed `run.enqueue`, observer delivery and retries,
and task claims, see [Continuous loops](/marbles/concepts/continuous-loops)
and [Tasks](/marbles/core/tasks).

## Feed the loop from triggers

Any schedule or monitor can drop work into `tasks`:

```ts
import { monitor, schedule, tasks } from "@foundry.sh/marbles";

export const nightly = schedule("nightly-checks")
  .at({ hour: 2 })
  .do(async () => {
    await tasks.create({ tags: ["checks"], title: "Nightly checks" });
  });

export const onSourceEdit = monitor("src/**/*.ts")
  .name("source-checks")
  .do(async () => {
    await tasks.create({ tags: ["checks"], title: "Source changed" });
  });
```

Next: [Call from your coding agent](/marbles/get-started/mcp-shortcuts).
