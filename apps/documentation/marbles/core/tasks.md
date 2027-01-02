---
title: Marbles Tasks
description: Keep a durable backlog in a Marbles workspace, track dependencies, handle concurrent edits, and dispatch work when a task becomes ready.
sidebar:
  label: Tasks
date: 2026-12-04
lastModified: 2027-01-02
---

`tasks` is the workspace's durable backlog, backed by
[Tasks](https://github.com/Francois-Esquire/foundry/blob/main/packages/tasks/README.md)
and stored in the Marbles database. Every process on the machine (steps,
observers, monitors, `marbles tasks`, and the MCP server) reads and writes the
same graph.

Exports in this pillar: `tasks`.

## Why tasks sit at the center of the outer loop

A single run ends; a **task** outlives its runs. A feature or incident might go
through triage, implementation, verification, human approval, and revision
across many separate runs. `tasks` models that durable unit of work, its
dependencies, and its tags, while [`observe(tasks, ...)`](/marbles/core/triggers/observers)
reacts whenever the graph changes and dispatches the next ready run.

## Creating and querying tasks

Every task has a `title`, optional `description`, `tags`, JSON `metadata` you
own, a `status` (`open`, `active`, `completed`, `cancelled`), and a `revision`
concurrency token:

```ts
import { tasks } from "@foundry.sh/marbles";

const epic = await tasks.create({
  title: "Ship v1",
  tags: ["release"],
  metadata: { target: "1.0.0" },
});

const verify = await tasks.create({
  title: "Run verification suite",
  parentId: epic.id,
  tags: ["checks"],
});

const publish = await tasks.create({
  title: "Publish package",
  parentId: epic.id,
  dependsOn: [verify.id],
  tags: ["release"],
});
```

| Method | Purpose |
| --- | --- |
| `tasks.create(input \| inputs)` | Create one task or an atomic batch (supports `parentId`, `dependsOn`, and local batch `key` references). |
| `tasks.get(id, opts?)` | Read one task (pass `{ depth }` to include nested subtasks). |
| `tasks.list(query?)` | List tasks filtered by `status`, `parentId`, or `tags: { all, any }`. |
| `tasks.ready(query?)` | Return `open` tasks with no unsettled dependencies, oldest first. |
| `tasks.update(id, patch)` / `tasks.update(entries)` | Atomically patch fields, tags, metadata (`null` deletes a key), status, `parentId`, or `dependsOn`. |
| `tasks.start`, `complete`, `cancel`, `reopen` | Lifecycle transitions over the same atomic store. |
| `tasks.move`, `addDependency`, `removeDependency`, `delete` | Graph and hierarchy mutations. |
| `tasks.availability`, `children`, `dependencies`, `getWithRelations` | Inspect readiness and graph edges. |

Call `tasks` inside steps, observers, monitors, or schedule callbacks. Marbles
refuses calls while a module is loading.

## Dependency graphs and optimistic concurrency

A dependency edge holds a task out of `tasks.ready(...)` until every dependency
has settled (`completed` or `cancelled`, so a cancelled dependency never
strands downstream work). Cycles and self-dependencies are rejected at write
time.

Because `tasks.ready(...)` is a read, another worker can claim the task or add
a dependency before your write lands. Claim work atomically with both
`expectedRevision` and `requireReady`:

```ts
import { step, tasks } from "@foundry.sh/marbles";

export const pickNext = step("pick-next").do(async () => {
  const { items } = await tasks.ready({
    limit: 1,
    tags: { all: ["triage"] },
  });
  const next = items[0];
  if (!next) return null;

  await tasks.start(next.id, {
    expectedRevision: next.revision,
    requireReady: true,
  });
  return next.id;
});
```

- A stale revision throws `TaskError` with code `revision_conflict`.
- A task that is no longer ready throws `TaskError` with code `not_ready`.

## Driving the outer loop with `observe(tasks, ...)`

Combine `tasks`, [`observe`](/marbles/core/triggers/observers), and keyed
[`run.enqueue`](/marbles/core/workflows#enqueue-once-per-key) to dispatch work
automatically. When a tag marks the stage a task is in, pass
`{ tags: ["review"] }` so the handler runs once for each task that gains the
tag; see
[React when a task gains a tag](/marbles/core/triggers/observers#react-when-a-task-gains-a-tag).

When dependencies gate the work, a task can become ready without its tags
changing. Observe every change and ask for what is ready:

```ts
import { observe, run, tasks } from "@foundry.sh/marbles";

export const dispatch = observe(tasks, async () => {
  const ready = await tasks.ready({ tags: { all: ["review"] } });
  for (const task of ready.items) {
    await run.enqueue(
      "review",
      { task: task.id },
      { key: `review:${task.id}` }
    );
    await tasks.start(task.id, {
      expectedRevision: task.revision,
      requireReady: true,
    });
  }
});
```

- Pass `task.id` in both the run input and the deduplication `key`. If a
  handler enqueues and then throws before returning, a retry sees the same
  `tasks.changed` event and gets the existing run back instead of launching a
  duplicate.
- Task IDs are globally unique across workspaces, and every task carries its
  owning workspace ID in `task.scope`.
- If a task can re-enter a stage (for example after review feedback), increment
  an attempt counter in `task.metadata` and include it in the key
  (`` `review:${task.id}:attempt-${attempt}` ``).
- When you don't want to import the workflow directly, enqueue by name with
  `run.enqueue("review", { task: task.id }, { key: ... })`.

Manage tasks from the shell with `marbles tasks`, or expose them to external
coding agents over the [MCP server](/marbles/reference/mcp). See
[The outer loop](/marbles/get-started/outer-loop) for a complete walkthrough.

Next: [Artifacts](/marbles/core/artifacts).

## Observing changes

A single `tasks.changed` event describes an atomic change. Each entry in
`event.data.tasks` has an `id` and a `kind`. Created tasks include their
revision, status and initial tags in `tagsAdded`. Updates identify the
revision and `changed` fields, with the entered status and gained or lost
tags when applicable. Deleted tasks carry only their ID and kind.
Dependency edges appear in `event.data.dependencies.added` and `.removed`.

Use the event to detect transitions. Use `await tasks.get(id)` to check
current eligibility. A later edit may have changed the tags or removed
the task by the time the observer runs. Existing handlers that read
`before` or `after` must switch to the compact facts.
