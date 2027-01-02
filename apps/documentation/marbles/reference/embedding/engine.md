---
title: Embedding the Marbles Engine
description: Embed Engine from @foundry.sh/marbles/lib in a Bun application with explicit stores, registered definitions, tasks, and lifecycle control.
sidebar:
  label: Embedding the engine
date: 2026-12-04
lastModified: 2027-01-02
---

Embed `Engine` from `@foundry.sh/marbles/lib` when a Bun application needs to
launch and inspect Marbles work. The host supplies configured package
instances, registers definitions, and owns startup and shutdown.

Marbles connects those instances to step contexts, the Feed, approvals,
and run execution. The [package map](/marbles/reference/embedding/libraries) explains
what each library provides.

## Create and run an engine

This example counts files with in-memory stores and no agent provider or
sandbox runtime:

```ts
import { step, workspace } from "@foundry.sh/marbles";
import {
  Artifacts,
  Engine,
  MemoryArtifactStore,
  MemorySessionStore,
  Models,
} from "@foundry.sh/marbles/lib";

const engine = new Engine({
  models: new Models(),
  sessions: new MemorySessionStore(),
  // Called at the first sandbox; `createContainers` over your runtime.
  containers: () => Promise.reject(new Error("no sandbox runtime here")),
  artifacts: new Artifacts({ store: new MemoryArtifactStore() }),
  root: process.cwd(),
  workspaceId: "my-app",
  // Add a `dataDir` to persist run records and tasks. Configure
  // persistent session and artifact stores separately; these two are in memory.
  askable: false, // true when something in this process can answer `ask`
});

engine.define(
  step("inventory").do(
    async () => (await workspace.files()).length
  )
);

try {
  await engine.start();
  const count = await engine.run<number>("inventory", {});
  console.log({ count });
} finally {
  await engine.stop();
  await engine.dispose();
}
```

`models`, `sessions`, `containers`, and `artifacts` are required. `workspaces`
is optional: without it the engine builds a workspace system over the local
filesystem, watched, whose `git()` layer runs git as the `git` option says. A
host that brings its own `Workspaces` builds its `git()` layer with the
same options it passes as `git`. The engine hands the instances back
(`engine.models`, `engine.sessions`, `engine.workspaces.system`,
`engine.sandboxes.containers()`) and closes them in `dispose()`.
`engine.triggers` is the store it keeps trigger state in,
`engine.executions` its Execution Runs (`subscribe` is async: its snapshot
is read from the store), and `engine.scopes` is a read-only view of the
runs in flight: each run's `RunScope` by run id.

## Launch without waiting

For background work in a long-lived host, `launch` returns the run ID and a
result promise after dispatch, rather than waiting for execution to finish:

```ts
const launched = await engine.launch<number>("inventory", {});
console.log({ runId: launched.id });
const count = await launched.result;
```

`run(name, input)` and `execute(definition, input)` wait for the result
instead. Register a definition with `define` to launch it by name.
`launch(name, input, { idempotencyKey })` (or `{ source }`) starts at most one run per key.
`launch(name, input, { retry })` sets [run retry](/marbles/concepts/durability#retry-a-whole-run)
for that launch and replaces the workflow's own setting; `{ retry: { maxAttempts: 1 } }`
turns it off. When another system owns retries, set `ignoreWorkflowRetry` in the
[host settings](#host-settings) to turn it off for every launch that does not pass `retry`.
An authored `run.enqueue(target, input, { key })`
and `marbles trigger <name> --async --key <k>` derive a shared `idempotencyKey` from the definition
name and key (without setting `source`). This entry's `LaunchOptions` is not
`@foundry.sh/marbles`' `EnqueueOptions`, which holds only `key`. The
[MCP tools](/marbles/reference/mcp#tools) use `launch` for workflows and one
registered agent-dispatch step, exposing the handle's `id` as `id` for both.

A workflow run's output is stored with the run. A host that passes results
through a system with a payload limit can return `launched.id` and read the
output later with `engine.readRun(id)`. A task's output comes only from its
launch result.

`engine.readRuns({ name?, status? })` lists the workspace's workflow and task
runs, oldest first. It reads the run store on each call, so it includes runs
launched by other engines that share the store and `workspaceId`. An authored
`run.list()` returns the same list.

The host must keep the engine alive while work executes, handle a rejected
result promise, and stop/dispose the engine on shutdown. A persisted engine
writes the [run output journal](/marbles/reference/operations/state#run-output) while
work runs; that output is separate from the run's recovery snapshot.

## Use resources directly

This function takes the `engine` above, with configured model and
container providers. The managers a step body gets as `agents`, `workspaces`, `sandboxes`, and
`artifacts` are on the engine too, with the same methods, and work without a
run and before `start()`:

```ts
import { agent, artifact } from "@foundry.sh/marbles";
import type { Engine } from "@foundry.sh/marbles/lib";

const reviewer = agent({ prompt: "Review the diff." });
const report = artifact({ name: "review", type: "text/markdown" });

export async function reviewRepository(engine: Engine, path: string) {
  const repo = await engine.workspaces.load({ path });
  const session = await engine.agents.session(reviewer, { cwd: repo.root });
  const reply = await session.generate("Review this.");
  const box = await engine.sandboxes.start({ image: "oven/bun:1-slim" });
  await engine.artifacts.write(report, {
    "report.md": reply.text,
  });
  return box;
}
```

Inside a step these calls are tied to the step: they replay to the same
session, sandbox, or write, stop when the step is cancelled, and close when
the run settles. On the engine there is no step, so each call is new, a
sandbox is yours to close, and whatever is still open closes on `dispose()`.
`engine.sandboxes.containerOf(box)` returns the container behind a sandbox
the engine opened.

## Register work

The engine owns its registry:

- `engine.define(definition)` adds a named step or workflow. The authoring
  words return exactly that, so `engine.define(step("x").do(...))` works.
- `engine.schedule(record)` registers a schedule; it does not start a clock.
- `engine.monitor({ key, source, trigger, handler })` registers a monitor
  for a host to drive. `handler` is a function, or the step, workflow, or
  `target.with({ ...input })` to launch on each change.
- `engine.definition(name)` returns the named step or workflow the engine
  registered, or `undefined`. It leaves out monitors, whose handlers are
  registered as definitions too. `run.enqueue(name)` and
  `run.invoke(name)` look names up through it.
- `engine.definitions()` and `engine.monitors()` read it back;
  `await engine.schedules()` reads the schedules with the triggers agents
  created, read afresh, so one another process created or removed is in or
  out.

Importing a `.foundry/marbles/inspect.ts` does not fill an engine you built. The module's
own collection is private to the CLI, which copies it into the engine it
builds. A host that wants a module's definitions exports them from the module
and defines them.

## Host settings

| Option | Responsibility |
| --- | --- |
| `print` | Receives engine status and body log lines. |
| `home` | Selects the directory for shared skills. |
| `git` | Chooses the Git runner, such as one that echoes commands. |
| `worktrees` | Sets the default checkout directory, otherwise `Engine.worktreesFor(dataDir)`. |
| `dry` | Runs sandbox agent requests in the host process. |
| `pools` | Pool limits as `{ [DEFAULT_POOL]: 4, review: { limit: 2 } }`. `DEFAULT_POOL` is `"default"`. Limits are positive integers or `Infinity`. Raw engines default to limit 1; hosted engines default to 4. |
| `ignoreWorkflowRetry` | Set `true` to ignore the `retry` set on workflows, however a run is launched: by the host, a schedule, a monitor, or `run.enqueue`. A `retry` passed to `launch` still applies, and so does a step's own `retry`. Defaults to `false`. |
| `recoveryIntervalMs` | How often a started engine looks for runs whose owner is gone, in milliseconds. Unset, it looks only when it starts. Set it when several processes share one store. |
| `runs` | Keeps workflow Runs, their run log entries, and what each run's scope recorded. |
| `triggers` | Keeps each schedule's cursor and occurrences and each monitor's state. |
| `automationStore` | Keeps the triggers agents create. |
| `usageStore` | Keeps each agent turn's usage fact. |

Each store is in memory when it is omitted (`MemoryRunStore`,
`MemoryTriggerStore`, `MemoryAutomationStore`,
`MemoryUsageStore`, all exported). With `dataDir`, the Node host uses the
[package database](/marbles/reference/operations/state) for runs and schedules,
and local JSON files for monitor checkpoints and usage history. `records`, the
workspace's tasks, is described [below](#tasks).

## Persistence and durability

[Workflows](https://github.com/Francois-Esquire/foundry/blob/main/packages/workflows/README.md)
provides the orchestrator and step execution. Marbles adds run-owned
sessions, resources, and the saved ledger used when a suspended run replays.
The [durability contract](/marbles/concepts/durability) still applies when
you embed the engine; the library's broader recovery APIs do not change
Marbles' recovery rules.

The example above deliberately keeps everything in memory. Supplying
`dataDir` enables run persistence, the default persistent trigger store, and
[persistent tasks](#tasks);
provide a persistent session store and artifact store with durable bytes
separately. Persisting run records alone cannot retain agent transcripts
or report files. Set `askable: true` only when the host can present and
answer questions. Define the same named work before `start()` so suspended
runs can resume.

## Tasks

The engine's `taskStore` holds the workspace's tasks, which `observe`
handlers receive the changes of. With `dataDir` set and no `records`, the
`Engine` from `@foundry.sh/marbles/lib`
keeps them in a Marbles database, opened at the first task call and
closed by `dispose()`:

- When `dataDir` is the directory Marbles itself keeps the workspace at
  `root` in (`<workspacesDir>/<workspace id>`, the id Marbles derives from
  `root`, and `workspaceId` that id), it resolves to the sibling Marbles
  directory's database, `<marblesDir>/marbles.db`: the tasks the CLI and the MCP
  server see for that workspace.
- Otherwise it is a database of the engine's own, `<dataDir>/marbles.db`.

The database is made and migrated only by a process holding
`locks/process` beside it: the engine takes it for that moment alone, or
uses it when this process already holds it (a host that claimed its own
`dataDir` with `claimProcess`). When another process holds it, the engine
waits up to five seconds for the database to be current, and its first
task call fails otherwise. Without `dataDir` the
tasks are in memory. A `tasks.json` an earlier Marbles left in `dataDir` is
ignored.

To keep tasks in memory even when `dataDir` is set, pass
`records: new MemoryWorkspaceRecords({ scope })` (where `scope` is the nonempty
workspace ID).

Delivery to observers is leased through the delivery store (`records` bridges
`claimDelivery`, `renewDelivery`, and `releaseDelivery` to it). Database-backed
records hold an expiring lease on the workspace's row of
`marbles_delivery_leases`, renewed on a heartbeat while running so only one
engine delivers at a time; others wait and take over once the holder releases
or its lease expires. In-memory records enforce the same expiring lease rules
per scope.

`WorkspaceRecords` is the interface a host implements to keep tasks elsewhere:
`taskStore`, `deliveries` (including lease methods and `addReceiver` for
`event.propagate()`), `watch`, `close`, `claimDelivery`, optional
`renewDelivery`, and `releaseDelivery`. Pass `parentScope` on `EngineOptions`
to tell delivery how to resolve the nearest enclosing workspace ID for
`event.propagate()` (the Node host wires this from the workspace registry
automatically).

## Package instances

Marbles bundles its Foundry dependencies, so import their classes from
`@foundry.sh/marbles/lib` so instances match the engine's types:

| Instance | Exports | Underlying library |
| --- | --- | --- |
| `models` | `Models` | [Models](https://github.com/Francois-Esquire/foundry/blob/main/packages/models/README.md) |
| `sessions` | `MemorySessionStore` | [Agents](https://github.com/Francois-Esquire/foundry/blob/main/packages/agents/README.md) |
| `workspaces` | `Workspaces`, `directory`, `git`, `nodeObserver` | [Workspaces](https://github.com/Francois-Esquire/foundry/blob/main/packages/workspaces/README.md) |
| `containers` | `createContainers`, `MemoryContainerStore` | [Sandbox](https://github.com/Francois-Esquire/foundry/blob/main/packages/sandbox/README.md) |
| `artifacts` | `Artifacts`, `MemoryArtifactStore`, `JsonArtifactStore`, `blobFiles` | [Artifacts](https://github.com/Francois-Esquire/foundry/blob/main/packages/artifacts/README.md) |
| `runs`, `triggers`, `automationStore`, `usageStore` | `MemoryRunStore`, `MemoryTriggerStore`, `MemoryAutomationStore`, `MemoryUsageStore` | The Node host uses package records and JSON files when `dataDir` is set. |

Also exported from `@foundry.sh/marbles/lib`: `Catalog`, `collectCatalog`,
`defineWorkspace`, `moduleSource`, `Tasks`, `MemoryTaskStore`, `TaskError`,
`CommandError`, and `PromptError`.
