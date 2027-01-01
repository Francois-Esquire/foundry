---
title: Marbles Continuous Loops
description: Move from running scripts by hand to reactive Marbles pipelines built with tasks, observe, keyed run.enqueue, and bounded loops.
sidebar:
  label: Continuous loops
date: 2026-12-04
lastModified: 2027-01-01
---

Running a workflow with `marbles trigger` saves typing, but it still waits on
you. Most real engineering work does not happen in one shot. An issue lands,
someone implements a branch, tests fail, feedback goes back, checks pass, and
someone approves the pull request.

Continuous loops model that whole cycle in code so work keeps moving while you
do something else.

## Separate what creates work from what runs it

A fragile cron job mixes finding work with doing work. If the script crashes
halfway through, you lose track of what was found, what failed, and what still
needs attention.

Marbles splits the loop into three independent pieces:

```text
you, a schedule, a monitor, an MCP client
                  │
                  ▼
                tasks  ──▶  observe  ──▶  run.enqueue(..., { key })
                  ▲                                │
                  └──── results, retries, tags ◀───┘
```

1. **Producers create tasks.** A `schedule`, a file or HTTP `monitor`, a shell
   command (`marbles tasks create`), or an external coding agent over MCP drops
   a task into `tasks` with tags, metadata, and optional `dependsOn` edges.
2. **Observers react to changes.** `observe(tasks, handler)` runs after every
   committed write. It queries `tasks.ready()` for unblocked work rather than
   tracking state in memory.
3. **Keyed enqueues run the work.** The observer calls `run.enqueue(...)` with
   a deduplication key and returns immediately. The heavy run executes in its
   own concurrency pool without blocking the observer.

Because the backlog lives on disk in `marbles.db`, you can inspect it, pause
it, reprioritize it, or feed it from another tool at any time.

## Keyed enqueue and idempotent dispatch

Observer handlers receive every matching committed event in `{ id, type, timestamp, scope, data, signal }`
shape, and retry throwing or timed-out calls up to `options.retries` (default
`1`). If your handler throws after enqueuing a run, the retry sees the same
event again. Without a key, that retry would launch a second duplicate run.

Pass a deterministic `key` to `run.enqueue`:

```ts
import { observe, run, tasks } from "@foundry.sh/marbles";

export const dispatch = observe(tasks, async () => {
  const ready = await tasks.ready({ tags: { all: ["review"] } });
  for (const task of ready.items) {
    const attempt = Number(task.metadata.attempt ?? 0);
    await run.enqueue(
      "review",
      { task: task.id },
      { key: `review:${task.id}:attempt-${attempt}` }
    );
    await tasks.start(task.id, {
      expectedRevision: task.revision,
      requireReady: true,
    });
  }
});
```

Three habits make this pattern solid in production:

- **Enqueue first, claim second.** If `run.enqueue` fails, the task stays
  `open` and the next delivery tries again. Once `tasks.start` succeeds with
  `expectedRevision` and `requireReady`, the task leaves `tasks.ready()` and
  later passes skip it.
- **Advance the key for deliberate retries.** A key matches whatever happened
  to its run, including `failed`. Storing an `attempt` counter in task metadata
  and bumping it when a run fails or gets sent back for revisions gives the
  reopened task a fresh key.
- **Decouple modules with by-name enqueue.** A dispatcher does not need to
  import every workflow it triggers. Calling
  `run.enqueue("review", { task: task.id }, { key })` shares the exact
  same key space as `run.enqueue(reviewWorkflow, ...)`.

## Keep loops bounded

An unbounded loop running overnight can burn through a weekly model quota on a
single broken test. Put hard ceilings in your code:

- Cap revision loops explicitly (for example `maxAttempts = 3`), then retag
  the task `needs-owner` instead of reopening it.
- Watch failures with `observe(run, handler, { types: ["run.failed", "run.cancelled"] })`
  so broken runs get logged, tagged, or escalated rather than silently stalling.
- Route background loops to a dedicated concurrency pool in
  [Configuration](/marbles/core/configuration#concurrency-pools) so a sudden
  burst of tasks cannot starve interactive runs or peg your laptop.

See [Make it automatic](/marbles/get-started/outer-loop) for a runnable
70-line example, and the [Software Factory](/marbles/use-cases/software-factory)
for a multi-stage loop that takes a task to an approved pull request.

Next: [Working with agents](/marbles/concepts/working-with-agents).
