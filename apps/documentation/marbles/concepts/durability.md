---
title: Durability
description: Learn what survives hot reloads, restarts, retries, and crashes in Marbles, and how to write steps that replay and repeat safely.
sidebar:
  label: Durability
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
  happened. Launch a fresh run (with a new enqueue key if keyed) to try again.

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
