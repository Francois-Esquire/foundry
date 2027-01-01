---
title: Marbles Workflows
description: Structure durable Marbles work with step and workflow, chain typed steps, and choose between nesting, invoking, and keyed enqueuing.
sidebar:
  label: Overview
date: 2026-12-04
lastModified: 2027-01-01
---

A `step` owns one piece of work. A `workflow` gives a set of steps a name,
launch input, and an optional shared execution environment. Each stage
receives the results of the stages before it as typed input.

Exports in this pillar: `step`, `workflow`.

## How steps and workflows fit together

- **[Steps](/marbles/core/workflows/steps).** Declare typed work with
  `step("name", fn)`, `.do()`, or one-command `.exec()`, retries, and timeouts.
- **[Composition](/marbles/core/workflows/composition).** Wire steps in
  series or in parallel, nest workflows, configure shared run environments,
  and read `workflow.results`, `workflow.sessions`, and `workflow.stats`.

## Choose what belongs in a step

Make an operation a child step when its result, failure, or progress should be
visible on its own. Keep ordinary calculations inside a step body. Make a group
of steps a `workflow` when you want to launch it directly and also use it
inside larger workflows.

There are no race, branch, or loop combinators. Write a workflow as a chain of
`.next(...)` and `.parallel(...)` stages, or as one body with
`workflow("name").do(async (input) => ...)` that awaits steps in ordinary
TypeScript. A workflow with no input can use the short form
`workflow("name", async () => ...)`.

## Run, enqueue, or nest

The same definition can be composed into a workflow, executed inline, or queued
as an independent run:

| Form | Separate run? | Waits? | Use it for |
| --- | --- | --- | --- |
| Nest as a stage: `.next(review)` or `.parallel({ review, tests })` | No, a node in this run | The parent waits | Work whose result the parent needs, visible in the run tree. |
| `await run.invoke(review, input?)` | No, runs inside the caller | Yes | Inline helper calls inside a step or observer. |
| `await run.enqueue(review, input?, { key? })` | Yes, a top-level run | No | Handing off work from an observer or a step. |
| `await run.enqueue("review", input?, { key? })` | Yes, a top-level run | No | Handing off work by name without importing the definition. |

Nest a workflow when the parent needs its result and cancellation should stay
coupled. Enqueue a workflow when the work should outlive the code that started
it, such as an approval flow that waits for hours.

`run.enqueue(...)` admits a run on the engine and resolves with
`{ id, result }` before the run finishes. Keep `id` to inspect it later with `run.get(id)`, or
await `result` for its output. An unawaited `result` never raises an unhandled
rejection. Input that fails the schema rejects `enqueue` before the run is
queued.

## Enqueue once per key

Pass `{ key }` to start at most one run per definition name and key:

```ts
import { run, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const build = step("build")
  .input(z.object({ task: z.string() }))
  .exec("bun run build");

const task = "task-42";
const { id } = await run.enqueue(build, { task }, { key: `build:${task}` });
```

Marbles matches `(definitionName, key)` across every engine sharing the
workspace store. A second enqueue with the same name and key returns the first
run's `{ id, result }` regardless of its state (`queued`, `running`,
`suspended`, `complete`, `failed`, or `cancelled`). The second call's input is
ignored.

Choose the key from what should happen once:

- **Once per task.** `key: task.id`, or `` key: `build:${task.id}` `` when
  several definitions serve one task.
- **Once per attempt:** When a task can be retried after failure or revision,
  include a counter that advances each time:
  `` key: `build:${task.id}:attempt-${attempt}` ``. Reusing a key after a failed
  run returns that failure instead of starting a new run.

A blank key throws, and a key requires a named definition registered in the
workspace catalog. `run.enqueue` and
`marbles trigger <name> --async --key <key>` share the same key space.

## Enqueue by name

`run.enqueue(name, input?, options?)` looks up a registered step or workflow
by name when called, so one module can trigger another without importing it.

Save the build as `.foundry/marbles/package-build.ts`:

<include>/_shared/marbles/core/workflows/package-build.ts</include>

and the release, which never imports it, as `.foundry/marbles/release.ts`:

<include>/_shared/marbles/core/workflows/release.ts</include>

Run `marbles trigger release --input '{"ref":"main"}'`. The release resolves
`main` to a commit, enqueues `package-build` keyed by that commit, and awaits
its result. Releasing the same commit again reuses the build.

- **One key space.** By-name enqueues, enqueues by definition, and CLI
  `--async --key` share one key per definition name.
- **Typing.** By-name input is checked by the target's schema at launch. Pass a
  type argument for the output, such as
  `run.enqueue<{ ok: boolean }>("package-build")`.

## Enqueue from a step

Inside a step body, enqueueing records the run in the step's replay ledger. A
replayed body (after `run.ask` or a pause) receives the same run back for the
same definition at that call position. The ledger covers replay, not a retried
attempt. Pass a `{ key }` when a step with `retry` must enqueue only once.

Awaiting a separately enqueued run holds the caller's pool slot. Use
`run.invoke(...)` for inline work, or route the enqueued definition to a
different pool in [Configuration](/marbles/core/configuration#concurrency-pools).
