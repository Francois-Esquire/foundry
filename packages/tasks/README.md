# @foundry/tasks

The backlog. A Task says what there is to do, `ready()` says what is next,
and a settled status says what is done. Execution lives in
[workflows](../workflows/README.md); a Job correlates to a task by id only.

Plain TypeScript, in memory by default, with a SQLite store for hosts that
keep their own database. Dependencies and a parent reference shape the graph,
each task carries a materialized 6-char base-36 tree `path` and 0-based `depth`,
availability is derived from the graph, and every mutation composes pure
granular domain transitions into one atomic store commit.

## Quick start

```ts
import { Tasks } from "@foundry/tasks";

const tasks = new Tasks(); // MemoryTaskStore unless a store is supplied

const design = await tasks.create({ title: "Design the API" });
const build = await tasks.create({
  dependsOn: [design.id],
  metadata: { size: "m" },
  title: "Build it",
});

await tasks.ready(); // → items: [design]; build waits on design
await tasks.start(design.id, { requireReady: true });
await tasks.complete(design.id);
await tasks.ready(); // → items: [build]
```

A runner loops over `ready()`, starts a task, hands the work to whatever
executes it, and completes or cancels the task when that finishes. The task
can change between the `ready()` read and the start; pass
`{ expectedRevision, requireReady: true }` to `start()` or `update()` so
blocked or stale work is refused atomically.

## The record

```ts
interface Task {
  id: TaskId; // globally unique across scopes ("tk-" + 8 hex chars unless the caller supplies one)
  scope: string; // owning scope (defaults to DEFAULT_TASK_SCOPE, "default")
  title: string;
  description: string | null;
  status: "open" | "active" | "completed" | "cancelled";
  parentId: TaskId | null; // hierarchy is a plain parent reference within the same scope
  path: string; // auto-assigned 6-char zero-padded base-36 segments per level ("000001", "000001000001", ...)
  depth: number; // 0-based tree depth derived from path (path.length / 6 - 1)
  metadata: JsonObject; // host-owned, JSON-safe
  tags: readonly string[]; // exact strings, each once, in the order first given
  revision: Revision; // starts at 1, increments on each domain mutation (optimistic token)
  createdAt: Timestamp; // epoch milliseconds
  updatedAt: Timestamp; // epoch milliseconds
  settledAt: Timestamp | null; // epoch milliseconds; set on complete/cancel, cleared on reopen
}
```

Task IDs are globally unique across all scopes sharing a backing store. Point reads (`get`, `children`, `availability`, `dependencies`, `getWithRelations`) and single-scope writes (`update`, `move`, `delete`, etc.) address tasks by global `id` regardless of which scope owns them, while `list()` and `ready()` stay filtered to the store's own scope. Each `create()` assigns the store's scope, parent/dependency links across scopes are refused, and a single write batch cannot touch tasks in multiple scopes.

A dependency is a separate directed edge: `{ taskId, dependsOnId }`. Self
links, duplicates, and cycles are refused at write time.

### Materialized `path` and computed `depth`

Every task has an auto-assigned `path` made of fixed-width 6-character zero-padded
lowercase base-36 segments (`"000001"`..`"zzzzzz"` per level, up to `2,176,782,335` siblings):

- Root tasks: `"000001"`, `"000002"`, `"000003"`, … (`depth: 0`)
- Children of `"000001"`: `"000001000001"`, `"000001000002"`, … (`depth: 1`)
- Grandchildren of `"000001000001"`: `"000001000001000001"`, … (`depth: 2`)

Sorting lexicographically by `path` yields natural tree pre-order, and prefix
matching (`candidate.path.startsWith(task.path)`) provides O(1)
ancestor/descendant checks and indexed subtree queries (`TaskStore.list({ pathPrefix })`).
Segment allocation computes `max(existing sibling segment) + 1` under the target
parent and fails with `TaskError("invalid_operation")` past `MAX_TASK_PATH_SEGMENT` (`"zzzzzz"`).

When a task moves from `oldPath` to a newly allocated `newPath` under its new
parent, all descendants are atomically re-pathed
(`newPath + descendant.path.slice(oldPath.length)`) with updated `depth`,
incremented `revision`, and the move's `updatedAt` timestamp in the same
`store.commit(write)`. Re-pathed descendants are included in `putTasks`,
`expectedRevisions`, and `TaskEvent.tasks` (so stores and observers stay
consistent), while `move()` / `update()` return only the caller's targeted
task(s).

`depth` is 0-based (`path.length / 6 - 1`), exposed as a plain serializable
property on `Task`, and validated against `path` by `taskSchema`. SQLite stores
only `path` (indexed on `(scope, path)`) and derives `depth` on hydration.

Tags are arbitrary exact strings: no reserved prefixes, no case folding, and
the empty string is a tag. `create` stores each once, in the order first
given, and none when `tags` is omitted; `update` replaces them all with the
array given, `[]` clears them, and omitting `tags` keeps them. A record
stored before tasks had tags reads as having none.

Metadata is JSON the host owns, stored as a copy. A `__proto__` key at any
depth, a getter, a cycle, or a value JSON cannot hold is refused with
`invalid_operation`; the exported input schemas refuse the same. `update` merges
top-level keys: each key in the patch is set over the stored metadata, a key
whose value is `null` is removed, and a key left out or set to `undefined` is
kept. A nested object replaces the stored value for its key whole, and
`metadata: {}` leaves the metadata as it is.

## Reads

| Call                      | Answers                                                           |
| ------------------------- | ----------------------------------------------------------------- |
| `get(id, { depth })`      | One task or `null`.                                               |
| `list(query)`             | Every task, oldest first; filter by `status`, `parentId`, `tags`. |
| `ready(query)`            | Open tasks nothing holds back, oldest first; filter by `tags`.    |
| `availability(id)`        | `ready`, `active`, `blocked { blockedBy, waitingOn }`, `settled`. |
| `children(id, { depth })` | Direct children, oldest first.                                    |
| `dependencies(id)`        | `{ dependsOn, dependents }`.                                      |
| `getWithRelations(id)`    | Task (with optional `depth` subtasks) plus `{ dependsOn, dependents }`. |

`list` returns `Page<TaskNode, number>` and `ready` returns `Page<Task, number>`,
both from `@foundry/core/pagination` with an offset cursor. `list({ parentId: null })` selects root tasks.

`tags: { all, any }` keeps tasks carrying every tag in `all` and at least one
in `any`; an omitted or empty list imposes nothing. It filters before paging:

```ts
await tasks.list({ tags: { all: ["review"], any: ["api", "urgent"] } });
await tasks.ready({ tags: { all: ["review"] } });
```

`DepthOptions.depth` is how many levels of subtasks to expand beneath each
returned task (distinct from a task's 0-based tree `task.depth`). It defaults
to `0` (plain record, no `subtasks`). Above `0`, each task carries `subtasks`
down to the requested expansion depth, and an empty `subtasks` means the task
has no children:

```ts
await tasks.get(epic.id, { depth: 2 }); // epic → stories → their subtasks
await tasks.list({ parentId: null, depth: 1 }); // every root with its children
```

Availability is pure and stored nowhere. A dependency stops blocking once its
target has settled either way, so cancelled work never strands its dependents.
With `parentGate: true` an open task also waits for every open ancestor, so a
parent has to be started before its children are offered. It is off by default.

## Writes

Every write composes pure granular domain transitions inside one serialized,
all-or-nothing transaction and emits at most one `tasks.changed` event.

### Create (single or atomic batch)

```ts
const [epic, design, build] = await tasks.create([
  { key: "epic", title: "Ship tasks" },
  { key: "design", title: "Design", parentId: "epic" },
  {
    key: "build",
    title: "Build",
    parentId: "epic",
    dependsOn: ["design"],
    metadata: { size: "m" },
  },
]);

const single = await tasks.create({
  title: "Write docs",
  parentId: epic.id,
  dependsOn: [design.id],
  tags: ["docs"],
});
```

In a batch `create([...])`, local `key` strings can be referenced in `parentId`
(for earlier items in the batch) and `dependsOn` (for any item in the batch).
Batch size is capped at `MAX_BATCH_SIZE` (`100`).

### Unified `update` (single or atomic batch)

```ts
const updated = await tasks.update(build.id, {
  expectedRevision: build.revision,
  title: "Build API",
  tags: ["core"],
  metadata: { size: "l", draft: null },
  parentId: epic.id,
  dependsOn: { add: [spec.id], remove: [oldDep.id] },
  status: "active",
  requireReady: true,
});

const [doneDesign, startedBuild] = await tasks.update([
  { id: design.id, status: "completed", expectedRevision: design.revision },
  { id: build.id, status: "active", requireReady: true },
]);
```

Each entry checks `expectedRevision` **once** before composing its
sub-operations in deterministic order: field patch → dependency removals →
dependency additions → move (and subtree re-path) → status transition (and
`requireReady`), bumping `revision` at most once per entry. Sequential entries
in a batch observe earlier entries in the same batch, and the return value
contains the updated task(s) in caller order.

No-op patches (where validated values match current state across all fields)
do not bump `revision` or `updatedAt`, do not write `putTasks`, and emit no
`tasks.changed` event, while still enforcing `expectedRevision` and
`requireReady`.

### Granular methods

All granular methods delegate to the exact same domain primitives:

| Call                                    | Does                                                      |
| --------------------------------------- | --------------------------------------------------------- |
| `start(id, { expectedRevision?, requireReady? })` | Moves status to `"active"` (optionally checking readiness). |
| `complete(id, token?)`                  | Moves status to `"completed"` and sets `settledAt`.       |
| `cancel(id, token?)`                    | Moves status to `"cancelled"` and sets `settledAt`.       |
| `reopen(id, token?)`                    | Moves status to `"open"` and clears `settledAt`.          |
| `move(id, parentId, token?)`            | Moves task (and re-paths subtree) under `parentId` or root (`null`). |
| `addDependency(id, dependsOnId)`        | Adds directed edge `id -> dependsOnId` with cycle check.  |
| `removeDependency(id, dependsOnId)`     | Removes directed edge `id -> dependsOnId`.                |
| `delete(id, token?)`                    | Guards with `inUse` and zero children, then deletes task and incident edges (`Promise<void>`). |

`delete(id, token)` refuses while children exist or while the host's `inUse(id)`
answers true, then drops dependency edges in both directions and resolves to
`void`. `inUse` is asked outside any store transaction, so it may use the
store; the task, its token, and its children are checked again when the removal
commits.

`createTaskInputSchema`, `createTasksInputSchema`, `taskUpdatePatchSchema`,
`taskUpdateEntrySchema`, and `taskUpdateBatchSchema` on `@foundry/tasks`
validate mutation inputs at host boundaries such as CLI and MCP tools.

## Errors

Every refusal is a `TaskError` (extending `DomainError<TaskErrorCode>` from
`@foundry/core/errors`) with a stable `code`: `not_found`, `conflict`,
`revision_conflict`, `cycle`, `invalid_status`, `not_ready`,
`invalid_placement`, `invalid_operation`, `task_in_use`. Typed subclasses
`TaskNotFoundError`, `TaskConflictError`, and `TaskRevisionConflictError` carry
structured `details`. A `depth` that is not a non-negative integer is a caller
bug, not a refusal, and throws a plain `RangeError`.

## Persistence

`TaskStore` on `@foundry/tasks/store` is the seam: `get(id)`, `list(query?)`,
`children(parentId)`, `dependenciesOf(ids)`, `listDependencies(scope?)`,
`commit(write)`, and optional `transaction(work)`. `list` supports `ids`,
`scope`, `parentId`, `status`, and `pathPrefix` (backed by `(scope, path)` in SQLite).
Stores that omit `transaction` are supported for single-writer use;
multi-writer isolation across separate `Tasks` instances requires a store with
`transaction` (both `MemoryTaskStore` and `SqliteTaskStore` implement it).

| Path                           | Holds                                                     |
| ------------------------------ | --------------------------------------------------------- |
| `@foundry/tasks/store`         | `TaskStore` and the write and snapshot types.             |
| `@foundry/tasks/store/memory`  | `MemoryTaskStore` (the default `Tasks` uses) and `scopedTaskStore(store, scope, options?)`. |
| `@foundry/tasks/store/sqlite`  | `SqliteTaskStore`, over a host's Drizzle database.        |
| `@foundry/tasks/store/tables`  | The Drizzle tables it uses: `tasks`, `taskDependencies`, `taskMetadata`, `taskTables`. |
| `@foundry/tasks/testing`       | Test helpers, including `describeTaskStore`, the suite every store passes. |

## Scripts

- `bun run test`, `test:watch`, `test:coverage`
- `bun run typecheck`, `build`, `clean`

## Change notifications

Use [Events](../events/README.md) to subscribe to a Tasks instance. Each
`tasks.changed` batch carries the changed IDs and dependency edges. The
`kind` on each task is `created`, `updated` or `deleted`. Creation includes
the initial status and revision. Updates list `changed` fields and the new
revision. The entered status and differences in tag membership appear only
when relevant. A deletion carries its ID. Load the current record by ID if
needed. A later edit may have changed it since the event occurred.
