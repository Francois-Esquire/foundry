---
title: Marbles SDK Reference
description: Run Marbles from a Node backend via @foundry.sh/marbles/sdk with one class, SQLite persistence, and host-driven execution.
sidebar:
  label: SDK
date: 2026-12-23
lastModified: 2027-01-02
---

`@foundry.sh/marbles/sdk` is the entry for a Node backend. Its `Marbles` class
wires the Node defaults the CLI uses (commands, git, worktrees, skills, the
built-in providers) and takes the three things a host decides: where state
lives, what can run, and who drives execution.

```ts
import { Marbles, sqliteStore } from "@foundry.sh/marbles/sdk";
import { release } from "./release";

const marbles = new Marbles({
  root: process.cwd(),
  store: sqliteStore("./state/marbles.db"),
  definitions: [release],
});

await marbles.start();
const { id, result } = await marbles.launch("release", { tag: "v1" });
console.log(await result);
console.log(await marbles.runs.get(id));
await marbles.dispose();
```

The portable `Engine` on [`@foundry.sh/marbles/lib`](/marbles/reference/embedding/engine)
stays the entry for hosts that are not Node, or that pass every store and
host adapter themselves.

## Options

| Option | Responsibility |
| --- | --- |
| `root` | The workspace directory commands and agents run in. Required. |
| `definitions` | The steps and workflows that can be launched by name. |
| `store` | Storage for domain records and event delivery. Defaults to memory. |
| `state` | Directory for local JSON files. Omit it to use the defaults below. |
| `execution` | `"own"` (default) or `"external"`; see [below](#execution). |
| `workspaceId` | Separates workspaces that share one store. Defaults to `"default"`. |
| `pools` | Pool limits, as on the engine. The default pool allows four runs at once. |
| `askable` | Set `true` when the host can present and answer questions. |
| `print` | Receives engine status and body log lines. |

## Store

`sqliteStore(target)` keeps package data including runs, sessions, tasks,
schedules, event deliveries and artifact records in SQLite.

- **A file path** opens that file, creating and migrating it when needed.
  `dispose()` closes it.
- **A Drizzle SQLite database** you opened yourself is migrated on `start()`
  and left open on `dispose()`.

Instances that share one store and one `workspaceId` share work: a key
launched in one returns the same run in the other. When a process dies, another
instance that has the definition runs its queued runs; an interrupted running
attempt resumes on a later attempt only if its workflow or launch configured a
`retry` policy (such as `{ retry: { maxAttempts: 3 } }`) with attempts
remaining, and otherwise settles as failed.

### Saving host state separately

With just `root`, each instance starts in memory. To retain provider
configuration, session identity keys, usage totals and monitor checkpoints
across restarts, give the SDK a directory.

```ts
import { Marbles } from "@foundry.sh/marbles/sdk";

const marbles = new Marbles({ root: process.cwd(), state: "./.marbles" });
```

This writes owner-only JSON files on demand. Runs, tasks, session transcripts,
schedule cursors and pending event deliveries still live in memory unless you
also pass `store`. The SDK uses the same files as the
[local host](/marbles/reference/operations/state#workspace-state-and-events).

With `sqliteStore("./state/marbles.db")`, host files live beside the database.
For other filenames the default directory is the file path followed by
`.state`. Pass `state` to select a different directory. Use a separate
directory for each independent host.

When you supply an open database, host state stays in memory unless you
supply a directory. This supports a database without a local filesystem.
An older database with saved host data needs a directory on first upgrade
so Marbles can export those records safely. Keep using that directory to
recover them on subsequent starts.

## Launch and read runs

- `launch(name, input, { key })` starts at most one run per name and key, the
  same rule as an authored `run.enqueue(target, input, { key })`.
- `launch(name, input, { retry })` sets
  [run retry](/marbles/concepts/durability#retry-a-whole-run) for that launch.
- `runs.get(id)` reads one run with its `status` and `output`, whichever
  instance launched it.
- `runs.list(query?)` lists every workflow and task run of this `workspaceId`
  in the store, oldest first, whichever instance launched it. `query` filters
  by `name` and `status`. Runs of other workspaces in the store are not listed.
- `engine` is the underlying [`Engine`](/marbles/reference/embedding/engine)
  for everything else, such as `answer`, `cancel` and `feed`.

## Authoring calls

From `start()` to `dispose()` an instance answers the authoring words for its
workspace: `run.get`, `run.enqueue` and `tasks` work in its steps and its
observers. Elsewhere in the process, such as in a route handler, they work
while one instance is running. With several, they throw
`AmbiguousWorkspaceError`; use the instance's own methods there. After the last
instance is disposed they throw.

## Execution

`execution: "external"` is for hosts where another system, such as a Temporal
worker, decides when work runs and when it is retried:

- **No limit on the default pool.** The outside system decides concurrency.
- **Run retry is off** unless a launch passes `retry`, so one system owns
  retries. A workflow's own `.config({ retry })` is ignored however the run
  starts: by `launch`, `engine.launch`, a schedule, a monitor, or
  `run.enqueue`. A step's own `retry` still applies.
- **Dead owners are checked every two seconds**, so a killed worker's queued
  runs are taken by an instance that has their definitions, without waiting for
  a new process to start. Its interrupted running attempts settle as failed, or
  resume on a retry if the launch passed a `retry` policy (such as
  `{ retry: { maxAttempts: 3 } }`) with attempts remaining.
- **A killed worker's leftovers are cleaned up first.** Its agents and commands
  are stopped and its sandboxes removed before its runs are retried. Marbles
  finds them through `$FOUNDRY_ROOT/processes` (`~/.foundry/processes` by
  default, overridable via `FOUNDRY_PROCESSES_DIR`), so workers that share a store on one machine need the same
  `FOUNDRY_ROOT` (or `FOUNDRY_PROCESSES_DIR`). Something a command started itself can outlive that command.

Return `launched.id` from the outside system's task when a workflow's results
may be large, and read the output later with `runs.get(id)`. A task's output
comes only from its launch result.
