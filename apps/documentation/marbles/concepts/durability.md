---
title: Marbles Durability
description: Learn what survives hot reloads, restarts, retries, and crashes in Marbles, and how to write steps that replay and repeat safely.
sidebar:
  label: Durability
date: 2026-11-24
lastModified: 2027-01-01
---

What happens if you close the dashboard, edit a workflow file, restart the
daemon, or lose power mid-run? Durability answers those four questions plainly:

- **Waiting on a person (`run.ask` or pause).** Survives closing the dashboard,
  editing files, `marbles stop`, and crashes. The next daemon adopts the
  suspended run and puts its prompt back in the Feed.
- **Queued runs waiting for a pool slot.** Adopted on restart and run when a
  slot opens.
- **Finished child steps.** Their JSON results stay saved in `marbles.db` and
  are reused when the run continues.
- **A step killed mid-body.** Marked `interrupted` rather than silently
  re-executed, because Marbles cannot know which external side effects already
  happened. Launch a fresh run (with a new enqueue key if keyed) to try again,
  or opt the workflow into [run retry](#retry-a-whole-run).

## Replay is different from retry

Continuing a paused or waiting step is **replay**. Repeating a failed step
under a `.config({ retry })` policy is **retry**.

When an approval is answered, Marbles replays the unfinished step body from the
top and reconnects recorded operations by call order:

| Operation during replay | What happens |
| --- | --- |
| `reviewer.session(...)` / `agent.session(...)` | Reopens the recorded session with its transcript. |
| `session.generate(...)` / `.stream(...)` | Runs again if reached; explicit turns are not cached. |
| `reviewer.generate(...)` / `.stream(...)` | Reuses a completed one-shot reply when recorded. |
| `run.ask.*` | Returns the recorded answer immediately. |
| `durable([name,] fn, deps?)` | Returns the retained JSON value without running `fn` again. |
| `artifact.write(...)` inside a run | Returns what it recorded instead of writing a duplicate. |
| `feed.post({ artifact, ... })` | Reuses the artifact link recorded for that post. |
| `run.enqueue(...)` | Returns the previously enqueued run for the same definition at that position. |
| `run.exec`, raw `fs`, or `fetch` | Runs again. Put non-repeatable work in an earlier step or after the final `run.ask`. |

Put `run.ask.approval` at the start of its own step, with analysis in an
earlier child step and the push or deploy in the code after the approval.

## Retry a failed attempt

Retries are opt-in and scoped to one step:

```ts
import { agent, step } from "@foundry.sh/marbles";

export const reviewer = agent({
  prompt: "Review README.md for clarity. Do not edit files.",
});

export const reviewWithRetries = step("review-with-retries")
  .config({
    retry: {
      maxAttempts: 3,
      backoff: { kind: "exponential", initial: "1s", max: "10s" },
    },
    timeout: "5m",
  })
  .do(async () => (await reviewer.generate("Review README.md.")).text);
```

`maxAttempts` includes the first attempt. A retry runs the step body fresh
(new commands, new model turns), except for [`durable()`](/marbles/core/runtime/durability)
blocks whose successful JSON values stay cached across retries. Finished child
steps keep their results. Return [`bail(reason)`](/marbles/core/runtime/durability#bail)
to fail immediately without retrying.

## Retry a whole run

A step's `retry` cannot help once the process running it is gone. Opt a
workflow into run retry to have Marbles try the run again:

```ts
import { step, workflow } from "@foundry.sh/marbles";

const build = step("build").exec("bun run build");
const publish = step("publish").exec("bun run publish");

export const release = workflow("release")
  .config({ retry: { maxAttempts: 3 } })
  .next(build)
  .next(publish);
```

- **What triggers it.** Any failed attempt: a step that throws after its own
  retries, a process that died, or a lease that expired. `bail(reason)` and a
  cancelled run are never retried.
- **What the next attempt keeps.** The run ID, every finished step, every
  `durable()` value, and every answered `run.ask`. Only the step that was
  interrupted or failed runs again, so its side effects outside `durable()`
  can repeat.
- **What observers see.** `run.failed` comes only when no attempt is left. A
  failed attempt that will be retried sends `run.queued`.
- **Options.** `maxAttempts` includes the first attempt. `backoff` and
  `maxElapsed` take the same shapes as a step's `retry`; there is no
  `shouldRetry`.
- **Scope.** The setting applies when the workflow is launched as a run. A
  workflow nested inside another runs under its parent's setting.
- **Who picks up the run.** An engine recovers a dead owner's runs when it
  starts. The daemon also checks every two seconds. An embedded engine checks
  on a timer only when its host sets
  [`recoveryIntervalMs`](/marbles/reference/embedding/engine#host-settings).

## Keep identities separate and repeatable

Different records outlive different failures. Pass durable IDs between stages
instead of temporary paths or live handles:

| Record | Stored in | Outlives |
| --- | --- | --- |
| Run ID (`rn-...`) | `$FOUNDRY_ROOT/marbles/marbles.db` | Dashboard closes, daemon restarts. |
| Task ID (`tk-...`) | `$FOUNDRY_ROOT/marbles/marbles.db` | Multiple runs and revision attempts. |
| Session ref | `$FOUNDRY_ROOT/marbles/marbles.db` | Individual steps and runs. |
| Artifact version | `$FOUNDRY_ROOT/artifacts/` | Temporary Git worktrees and sandboxes. |

Because step retries and retried observer handlers can re-enter your code, pass
a deduplication `{ key }` to `run.enqueue(...)` and save outputs as artifacts
or commits before a worktree cleans up.

For database layout, restart adoption details, and concurrency pool rules, see
[State](/marbles/reference/operations/state) and
[Configuration](/marbles/core/configuration#concurrency-pools).

Next: [Security](/marbles/concepts/security).
