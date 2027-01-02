# Events

Use `subscribe` for a view that is open now. Use `observe` for work that should retry. Both receive the same committed fact through the same delivery engine. Retention and retries belong to individual deliveries.

## Observe a domain

```ts
import { observe, subscribe } from "@foundry/events"
import { Tasks } from "@foundry/tasks"

const tasks = new Tasks()
const off = subscribe(tasks, ({ data }) => {
  console.log("Refresh", data.tasks.map(task => task.id))
})
const review = await observe(tasks, async ({ data, id, signal }) => {
  await enqueueReview(data.tasks, { key: id, signal })
}, { name: "review", tags: ["review"], retries: 2 })

await tasks.create({ title: "Check the release", tags: ["review"] })
```

The default store is in memory. Call `off()` when the view closes. Call `await review.close()` at shutdown. This detaches the handler and keeps its registration and pending deliveries in the store. To retire it permanently, call `await review.remove()` while attached. A closed handle cannot remove a later attachment.

Tasks, Artifacts, Sessions, Sandbox, Workspaces, Queue and Scheduling expose their committed changes through supported stores. Type filters narrow the callback argument. The Tasks `tags` filter selects tasks that **gained** any requested tag, including initial tags. A subsequent edit that keeps a tag does not trigger it again. Native queue and schedule streams and the artifact invalidation callback retain their own contracts.

## Emit a custom fact

```ts
import { Events } from "@foundry/events"

const { emit, observe, subscribe } = new Events<{
  "sync.started": undefined
  "sync.finished": { count: number }
}>()

const off = subscribe(({ type }) => console.log(type))
const totals = await observe(
  ({ data }) => updateTotals(data.count),
  { name: "totals", types: ["sync.finished"] },
)
await emit("sync.started")
await emit("sync.finished", { count: 42 })
```

The methods also work as `subscribe(events, handler)` and `await observe(events, handler, options)`. The event map is optional. Omitted data arrives as `undefined`. Explicit JSON `null` stays `null`. Pass a plain JSON value when the handler needs extra information. Prefer IDs, revisions and small changes. The default `maxBytes` is 1 MiB per serialized input fact including its identity, type and time. Invalid or oversized inputs reject before the write. The caller and each handler own separate copies.

An event carries `id`, `scope`, `timestamp`, `type` and `data`. Managed handlers also receive an abort signal. A custom fact belongs to its own source even if its type happens to match a domain change. `emit` resolves once the write is accepted and scheduled. It does not wait for handlers. An external operation and a subsequent `emit` can fail independently.

## Persist deliveries

```ts
import { Events, observe } from "@foundry/events"
import { SqliteEventStore } from "@foundry/events/store/sqlite"
import { Tasks } from "@foundry/tasks"
import { SqliteTaskStore } from "@foundry/tasks/store/sqlite"

const scope = "workspace-1"
const store = new SqliteEventStore({ database, scope })
const events = new Events({ store })
const tasks = new Tasks({
  store: new SqliteTaskStore({ database, scope, events }),
})
const review = await observe(tasks, enqueueReview, {
  name: "review", tags: ["review"],
})
```

The host opens a Drizzle SQLite database with transaction and batch support. Include `eventTables` from `@foundry/events/store/tables` alongside the domain tables in the host's migrations. The six tables keep their historical `marbles_` names. Importing the package never opens a database or installs a schema.

Pass the same database object and scope to both stores. The `events` option joins recording to the domain write. Use it in **every writer**, including processes without handlers. A rollback discards both the delivery and any scheduled local callbacks. A SQLite store without the binding supports local subscriptions alone. A custom domain store must expose the commit capability to participate.

Awaiting the first observation acquires ownership and starts delivery. A writer alone starts no worker. Use one active consumer per scope and a stable name per source. Attach the same name on restart to resume pending work. Use a separate scope for a host that reconciles a complete catalog. Last close drains within the shutdown grace period and releases ownership. Inspect `await store.status()` and `await store.listObservers()` without starting delivery.

- A subscriber sees future local commits through its binding. It gets no replay, lease or retry. Failures are reported through `onError`, which defaults to the console.
- An observer defaults to one concurrent call, a five-minute timeout and one retry. Backoff starts at one second and caps at five minutes. Later events can overtake retries. Honor the abort signal and key external side effects by event ID. A timeout cannot undo an external write.
- Pending deliveries survive SQLite restart. A takeover reports abandoned running attempts as failures. The lease fences late results. Failures have bounded retention. Events provides neither an audit history nor an exactly-once guarantee.

Store adapters implement `EventStore` from `@foundry/events/store`. The scope belongs to the instance. Typed writes go through `commit`. The optional `stage` capability participates in a producer transaction. Hosts that own the full observer catalog use `@foundry/events/host`. The portable entry point has no SQLite or Node dependency.
