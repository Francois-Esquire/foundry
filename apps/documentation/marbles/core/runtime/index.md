---
title: Runtime
description: Use the Marbles runtime to pause a step for human input, keep results across retries, fail a step without retrying, and post progress to the Feed.
sidebar:
  label: Overview
---

Marbles callbacks receive only their own data, with no `ctx` parameter to
plumb through helper functions. Instead, four ambient runtime exports bind
automatically to whatever run is currently executing:

| Export | Role |
| --- | --- |
| [`run`](/marbles/core/runtime/execution) | Control and inspect the active run (`exec`, `ask`, `invoke`, `enqueue`, `stats`, and metadata), plus query history (`get`, `list`). |
| [`durable`](/marbles/core/runtime/durability) | Memoize a JSON-returning work block across retries, replays, callback schedules, and restarts. |
| [`bail`](/marbles/core/runtime/durability#bail) | Fail a step immediately without triggering its retry policy. |
| [`feed`](/marbles/core/runtime/feed) | Post milestones, results, linked artifact versions, and structured logs to the run and dashboard Feed. |

Exports in this pillar: `run`, `durable`, `bail`, `feed`.

## Works inside helpers automatically

Because `run`, `feed`, `durable`, and `bail` read the active async context, you
can call them inside plain TypeScript helper functions without passing a
context object:

```ts
import { feed, run } from "@foundry.sh/marbles";

export async function currentCommit(): Promise<string> {
  const result = await run.exec(["git", "rev-parse", "HEAD"]);
  const sha = result.stdout.trim();
  feed.log("Resolved commit", sha);
  return sha;
}
```

Any step that calls `currentCommit()` automatically gives it that step's
working directory (or worktree), sandbox, output stream, and cancellation
signal.

## Safe defaults outside a run

In observers or plain scripts where no run is active (`run.active === false`):

- Metadata getters (`run.id`, `run.path`, `run.signal`, `run.cwd`,
  `run.workspace`, `run.worktree`) return `null`, so patterns like
  `fetch(url, { signal: run.signal })` work everywhere.
- `run.sessions` returns an empty collection and `run.stats` returns zeroed
  counters.
- `run.get()` and `run.list()` still query run history, and `run.invoke()` /
  `run.enqueue()` start runs on the active host.
- `feed.log(...)` falls back cleanly to host logging.
- Run-only operations (`run.exec`, `run.ask.*`, `feed.milestone`,
  `feed.result`, `feed.artifact`) throw a clear error if called outside a run.

Explore each piece:
- [Run controls](/marbles/core/runtime/execution)
- [Approvals & questions](/marbles/core/runtime/approvals)
- [Durable & bail](/marbles/core/runtime/durability)
- [Feed](/marbles/core/runtime/feed)
