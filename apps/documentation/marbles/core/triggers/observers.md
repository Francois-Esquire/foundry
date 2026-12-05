---
title: Observers
description: Use Marbles observers to respond to committed workspace events, including changes to tasks, runs, workflows, agents, artifacts, and sandboxes.
---

`observe(source, handler, options?)` subscribes to committed events emitted by a
Marbles domain in the workspace. It is the reactive glue that powers the
[outer loop](/marbles/get-started/outer-loop) and cross-run coordination.

## Observable sources

Pass any of the seven observable exports directly to `observe(...)`:

| Source | Event types |
| --- | --- |
| `tasks` | `tasks.changed` (holding each task `before`/`after` and added/removed dependency edges) |
| `run` / `workflow` | `run.queued`, `run.started`, `run.suspended`, `run.resumed`, `run.completed`, `run.failed`, `run.cancelled`, `run.updated` |
| `agent` | `session.created`, `session.updated`, `session.messages.appended` |
| `artifact` | `artifact.created`, `artifact.written`, `artifact.shared`, `artifact.unshared`, and other artifact mutations |
| `sandbox` | `sandbox.created`, `sandbox.started`, `sandbox.stopped`, `sandbox.failed`, `sandbox.destroyed` |
| `workspace` | `workspace.created`, `workspace.updated`, `workspace.entries.changed`, `workspace.removed` |

Every `MarblesEvent` has one uniform shape: `{ id, type, timestamp, scope, data }`,
where `scope` is the workspace ID where the event happened and `event.data`
holds the domain payload without repeating `id`, `at`, or `type` (such as
`event.data.runId` on a run event). When delivered to a handler, the event also
carries `event.signal` (`AbortSignal`), which aborts if the call times out or
the host shuts down, and `event.propagate()`, which forwards the event one
enclosing workspace out. Fetch full records by ID when needed.

## Declare and export an observer

Always export observers (`export const ...`) so Marbles registers them:

```ts
import { feed, observe, run } from "@foundry.sh/marbles";

export const auditFailures = observe(
  run,
  async (event) => {
    const failed = await run.get(event.data.runId);
    feed.log.error(`${failed?.name} failed: ${failed?.error}`);
  },
  {
    name: "audit-failures",
    types: ["run.failed"],
    timeout: 5_000,
    retries: 1,
    concurrency: 1,
  }
);
```

- **`name`**: taken from `options.name`, else the export identifier, else the
  handler function name. Observers are persisted; editing a handler keeps its
  identity, while renaming or adding a new observer only receives events
  recorded after it was added.
- **`types`**: optional array narrowing which event types invoke the handler.
- **`timeout`**: optional per-invocation timeout in milliseconds (defaults to 5
  minutes; aborts `event.signal`).
- **`retries`**: retry count on throw or timeout (integer >= 0, default `1`).
- **`concurrency`**: max concurrent calls per observer (integer >= 1, default `1`).

## Delivery guarantees

- **Transactional and disposable.** Each event with at least one matching
  persisted observer produces one JSON delivery record committed in the same
  transaction as the domain write. Once every receiver accepts and every
  observer succeeds, the record is deleted immediately.
- **No re-running finished work.** Each attempt is recorded before calling the
  handler and its outcome after. If the process dies or a retiring generation
  hands off delivery (`grace: 0`) mid-call, `event.signal` aborts and that
  attempt counts as used rather than re-running silently.
- **Bounded retries, non-blocking.** A handler that throws or times out steps
  aside until its retry (exponential backoff from 1 second up to 5 minutes) so
  it never blocks later events, retrying up to `options.retries` times.
  Permanently failed delivery records remain visible for seven days before
  periodic cleanup deletes them.
- **Independent and concurrent.** Each observer runs over its own async
  generator up to `options.concurrency`. One slow, failing, or timed-out
  observer never delays another.
- **One host at a time.** During hot reloads or engine generation handoffs, the
  retiring generation releases the delivery claim immediately and the next
  generation takes over pending delivery records.
- **Nested propagation.** Calling `await event.propagate()` adds the nearest
  enclosing registered workspace (by real path) as a receiver on the same
  delivery record, taking effect when called. Every matching observer of that
  source in the receiving workspace gets the event with the originating
  `event.scope`. It travels further only if an observer there calls
  `event.propagate()` again, stops if that workspace has no observer of the
  source, and is a no-op at the outermost workspace or on duplicate/retry calls.
  If the receiving workspace is not running, the receiver stays on the record
  until its next start or is dropped after seven days.

## Lightweight by default, durable when needed

Observer handlers run **outside any run** (`run.active === false`,
`run.id === null`) so fast reactions stay cheap. Keep handlers quick and hand
long or multi-step work off using one of three patterns:

1. **Keyed enqueue (recommended for long work):**

   ```ts
   import { observe, run, tasks } from "@foundry.sh/marbles";
   import { review } from "./review";

   export const dispatch = observe(tasks, async () => {
     const ready = await tasks.ready({ tags: { all: ["review"] } });
     for (const task of ready.items) {
       await run.enqueue(
         review,
         { task: task.id },
         { key: `review:${task.id}` }
       );
       await tasks.start(task.id, { expectedRevision: task.revision });
     }
   });
   ```

   If a handler enqueues and then throws before returning, a retry sees the
   same event again. Passing `{ key }` ensures the retry gets the existing run
   back instead of starting a duplicate. You can also enqueue by name without
   importing the workflow via
   `workflow.enqueue("review", { task: task.id }, { key: ... })`.

2. **Durable block inside the handler:** wrap a repeatable JSON call in
   [`durable(...)`](/marbles/core/runtime/durability) so a retried delivery
   reuses the retained result.
3. **Direct inline invoke:** call `await run.invoke(stepOrWorkflow, input)`
   when you explicitly want to start and await a run from the observer.

## Inspect observers

- `marbles list` prints every registered observer (`name ← source [types]`).
- `marbles runs` shows runs started or enqueued by your observers.

Next: [Runtime](/marbles/core/runtime).
