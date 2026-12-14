---
title: Workflows
description: Structure durable Marbles work with step and workflow, wire typed step trees, and choose between locking, invoking, and keyed enqueuing.
sidebar:
  label: Overview
---

A `step` owns one piece of work. A `workflow` gives a tree of steps a name,
launch input, and an optional shared execution environment. Parents receive
their children's results as typed input, so children run first.

Exports in this pillar: `step`, `workflow`.

## How steps and workflows fit together

- **[Steps](/marbles/core/workflows/steps).** Declare typed work with `.do()`
  or one-command `.exec()`, retries, and timeouts.
- **[Composition](/marbles/core/workflows/composition).** Wire steps into
  series or parallel trees, nest workflows, configure shared run environments,
  and read `workflow.results`, `workflow.sessions`, and `workflow.stats`.

## Choose what belongs in a step

Make an operation a child step when its result, failure, or progress should be
visible on its own. Keep ordinary calculations inside a step body. Make a group
of steps a `workflow` when you want to launch it directly and also lock it
inside larger trees.

There are no race, branch, or loop combinators. Compose declarative pipelines
with `.parallel(...)` and `.next(...)`, run inline durable bodies with
`.do(async (results, input) => ...)` (or `workflow().do(async (input) => ...)`),
or construct dynamic trees in ordinary TypeScript inside
`workflow().build((input) => ...)`, keeping commands, file access, and agent
turns inside step or `.do(...)` bodies.

## Run, enqueue, or lock

The same definition can be composed into a tree, executed inline, or queued as
an independent run:

| Form | Separate run? | Waits? | Use it for |
| --- | --- | --- | --- |
| Lock as a child: `review()` | No, a node in this run | The parent waits | Work whose result the parent needs, visible in the run tree. |
| `await run.invoke(review, input?)` or `await review.run(input?)` | No, runs inside the caller | Yes | Inline helper calls inside a step or observer. |
| `await run.enqueue(review, input?, { key? })` or `await review.enqueue(input?, { key? })` | Yes, a top-level run | No | Handing off work from an observer or a step. |
| `await workflow.enqueue("review", input?, { key? })` / `await step.enqueue(...)` | Yes, a top-level run | No | Handing off work by name without importing the definition. |

Nest a workflow when the parent needs its result and cancellation should stay
coupled. Enqueue a workflow when the work should outlive the code that started
it, such as an approval flow that waits for hours.

`enqueue(...)` admits a run on the engine and resolves with `{ id, result }`
before the run finishes. Keep `id` to inspect it later with `run.get(id)`, or
await `result` for its output. An unawaited `result` never raises an unhandled
rejection. Input that fails the schema rejects `enqueue` before the run is
queued.

## Enqueue once per key

Pass `{ key }` to start at most one run per definition name and key:

```ts
import { run } from "@foundry.sh/marbles";

const { id } = await run.enqueue(
  build,
  { task: task.id },
  { key: `build:${task.id}` }
);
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
workspace catalog. `run.enqueue`, `def.enqueue`, `step.enqueue`,
`workflow.enqueue`, and `marbles trigger <name> --async --key <key>` share the
same key space.

## Enqueue by name

`step.enqueue(name, input?, options?)`, `workflow.enqueue(name, input?, options?)`,
and `run.enqueue(name, input?, options?)` look up a registered definition by
name when called, so one module can trigger another without importing it.

Save the build as `.foundry/marbles/package-build.ts`:

<include>/_shared/marbles/core/workflows/package-build.ts</include>

and the release, which never imports it, as `.foundry/marbles/release.ts`:

<include>/_shared/marbles/core/workflows/release.ts</include>

Run `marbles trigger release --input '{"ref":"main"}'`. The release resolves
`main` to a commit, enqueues `package-build` keyed by that commit, and awaits
its result. Releasing the same commit again reuses the build.

- **One key space.** By-name enqueues, definition `.enqueue()`, and CLI
  `--async --key` share one key per definition name.
- **Kind checking.** `workflow.enqueue("package-build")` refuses if
  `package-build` is a step and points to `step.enqueue`, while
  `run.enqueue("package-build")` accepts either kind.
- **Typing.** By-name input is checked by the target's schema at launch. Pass a
  type argument for the output, such as
  `step.enqueue<{ ok: boolean }>("package-build")`.

## Enqueue from a step

Inside a step body, enqueueing records the run in the step's replay ledger. A
replayed body (after `run.ask` or a pause) receives the same run back for the
same definition at that call position. The ledger covers replay, not a retried
attempt. Pass a `{ key }` when a step with `retry` must enqueue only once.

Awaiting a separately enqueued run holds the caller's pool slot. Use
`run.invoke(...)` for inline work, or route the enqueued definition to a
different pool in [Configuration](/marbles/core/configuration#concurrency-pools).
