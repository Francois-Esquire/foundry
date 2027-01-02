# Extracting Events from Marbles

Design brief for `feat/events` · Based on `e51b1ff64`

See the [implemented API](../packages/events/README.md) and [Marbles upgrade notes](../apps/documentation/marbles/reference/operations/state.md#upgrading-task-observers). The examples below record the design targets. The implemented store binds one scope at construction, so `status()` and `listObservers()` need no arguments. The internal operations are shared with Marbles through the host entry point. No Node-specific entry point was necessary. The package defaults to 1 MiB per fact. The portable engine starts in memory. The CLI keeps its own state in JSON files and uses SQLite for package records.

## Decision

Build one event pipeline. A producer supplies a fact once. Events makes one delivery per matching registration. Each delivery has a lifetime. A live subscription expires with its listener. A managed observation keeps its work in the configured store until it settles.

A task change can refresh a view and enqueue a review. Both handlers receive the same event ID after the task transaction commits. A failed review can retry without refreshing the view again.

The producer knows what happened. The store knows whether the write committed. Events owns delivery. The host owns scope selection, authority, process lifetime and the work performed by handlers.

### Why this boundary

Wrapping a public method after it returns is easy to adopt, but a process can exit between the domain commit and recording the event. It can also miss writes through a different entry point. Putting the full delivery runtime in every domain would repeat retry, ownership and shutdown logic. Use the existing store commit boundary for atomic recording and keep the rest in Events. A host can still call `emit` for an external fact such as a completed Git operation with the weaker guarantee explicit.

Persisting every subscription would put temporary UI callbacks behind database writes and ownership leases. Dispatching observers from a second emitter would duplicate routing and make retries liable to notify live listeners again. One scheduler can take both kinds of work as long as it knows which deliveries must survive process exit.

## 1. Public interface

### Standalone domains

```ts
import { observe, subscribe } from "@foundry/events"
import { Tasks } from "@foundry/tasks"

const tasks = new Tasks()

const unsubscribe = subscribe(tasks, refreshList)
const review = await observe(tasks, requestReview, {
  name: "request-review",
  tags: ["review"],
  retries: 2,
})

await tasks.create({ title: "Review release", tags: ["review"] })
```

At shutdown, call `unsubscribe()` and `await review.close()`. To retire the registration permanently, use `await review.remove()` instead of closing it. Let the host decide when to stop accepting work and how much grace to allow.

### Events on its own

```ts
import { Events } from "@foundry/events"

const { emit, observe, subscribe } = new Events<{
  "sync.started": void
  "sync.finished": { count: number }
}>()

const off = subscribe(showProgress)
const stats = await observe(
  ({ data }) => updateTotals(data.count),
  { types: ["sync.finished"], name: "update-totals" },
)

await emit("sync.started")
await emit("sync.finished", { count: 42 })
```

The three functions are safe to destructure. Functional `subscribe(instance, listener, options?)` and `observe(instance, handler, options?)` bind to the same implementation as the instance methods. A typed event map is optional. A payload-free fact takes no data argument. Generic custom events may opt into JSON. Normal domain APIs remain the only way to produce trusted domain facts.

### SQLite

```ts
import { Events, observe, subscribe } from "@foundry/events"
import { SqliteEventStore } from "@foundry/events/store/sqlite"
import { Tasks } from "@foundry/tasks"
import { SqliteTaskStore } from "@foundry/tasks/store/sqlite"
import { Artifacts } from "@foundry/artifacts"
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite"

const events = new Events({
  store: new SqliteEventStore({ database, scope }),
})

const tasks = new Tasks({
  store: new SqliteTaskStore({ database, scope, events }),
})

const artifacts = new Artifacts({
  store: new SqliteArtifactStore({ database, scope, events }),
})

const off = subscribe(tasks, refreshList)
const review = await observe(tasks, requestReview, {
  name: "request-review",
  tags: ["review"],
})
const preview = await observe(
  artifacts,
  ({ data }) => generatePreview(data.contentId),
  { name: "generate-preview", types: ["artifact.written"] },
)
```

Here `database` is an open database whose host has installed both schemas. `scope` is the receiving namespace. Passing `events` to the domain store enables recording in the writer's transaction. The domain instance makes that binding available to the functional calls. Every writer whose changes should drive durable work uses the binding, including a writer in another process with no local handlers.

No per-domain companion export, global bus, store wrapper, separate delivery startup or import-time I/O. No dependency on a Marbles engine for any of these examples.

### Marbles

```ts
import { observe, tasks } from "@foundry.sh/marbles"

export const review = observe(tasks, requestReview, {
  tags: ["review"],
  retries: 2,
})
```

This declaration stays synchronous. Marbles loads definitions, infers the observer name from the export and attaches the catalog when the generation becomes active. It delegates delivery to the same Events instance that records that workspace's changes. Loading a definition has no delivery side effects.

### Contract

| Operation | Meaning |
| --- | --- |
| `emit(type, data?)` | Accept one fact. The promise resolves after commit and scheduling. It never waits for handlers to finish. Invalid data or recording failure rejects the write. |
| `subscribe(source, listener, options?)` | Register synchronously for future commits through this local binding. Return an idempotent unsubscribe function. No historical reads, leases, retries or persisted subscriber rows. |
| `await observe(source, handler, options?)` | Register managed work. Resolve when matching future commits are covered and the runtime is ready. Start delivery automatically. Memory lasts for the store's lifetime. SQLite survives restart. |
| `await observer.close()` | Stop this handler, drain within grace and release unused runtime resources. Retain its durable registration and queued work for a later attachment. |
| `await observer.remove()` | Stop future matching, retire outstanding work for this observer only, and retain terminal failure evidence for the normal retention period. A stale handle cannot remove its successor. |

Both registration styles support type narrowing and applicable domain filters. Only managed work has retry, timeout and concurrency settings. Require stable identity for durable observers. Standalone SQLite callers supply a name. Marbles continues to infer it from the exported declaration. Naming a subscriber never changes its lifetime.

**Proposed safety defaults.** Plain memory domains support both calls. A plain SQLite store without Events remains usable for CRUD and local subscriptions. Requesting managed delivery on a persistent store without atomic recording fails at registration with a useful error. An adapter with no commit observation capability reports that explicitly. No false durability promises. A local subscription sees commits through its binding only. Cross-process updates use managed delivery or the host's existing change feed.

## 2. One pipeline

```text
emit() or domain commit(write.events)
                  ↓
       normalize and validate
                  ↓
    match source, scope and type
                  ↓
   stage one delivery per recipient
                  ↓
      outer transaction commits
                  ↓
   take the next eligible delivery
                  ↓
   apply filter and invoke handler
                  ↓
        settle this attempt
```

The variable is how long a delivery must survive. Both registration styles use the same source binding, matching rules, event identity, dispatch code and error isolation. Storage is selective.

| Stage | Live registration | Managed registration |
| --- | --- | --- |
| Register | Local handle | Named registration in the chosen store |
| Stage | Hold a delivery reference until commit | Record the event once and the matching pending deliveries in the write transaction |
| Make eligible | Publish the staged reference on commit | Committed rows are eligible. A wake signal reduces latency |
| Take | Consume once while still attached | Atomically claim under the current lease where required |
| Invoke | Same dispatch function | Same dispatch function |
| Settle | Release the reference, report errors locally | Persist success, retry time or terminal failure |

A subscriber-only event needs no delivery rows. A writer with no local listeners still checks configured durable registrations. With no recipients there is no retained event. A wake signal carries no new fact. Polling after a missed wake and recovery after a process exit resume at **take**, bypassing emission and live listeners.

Never run a handler before the outer commit succeeds. A nested rollback discards its staged work. An outer rollback discards all child work. The listener set is captured when the fact is staged. A listener added later misses that fact. Unsubscribing suppresses calls that have not started. Handler writes enter a fresh commit after the writer's lock is released. One slow recipient cannot serialize the others.

### Trace one commit

A task gains `review`. A UI subscriber and two named observers match. SQLite stores one event, one receiver and two managed delivery rows. The subscriber adds no rows. All three calls share an event ID. One observer succeeds and one throws. Only the failed observer gets another attempt. If the writer exits immediately after commit, pending managed deliveries survive. The live refresh can be lost. Once all receivers accept and all observers succeed, the temporary records disappear.

## 3. Internal interface

Keep the following operations private to Events and its adapters. They describe behavioral contracts. Only the consumer calls in section 1, the store subpaths and the host integration surface need public exports.

```ts
type Registration = {
  selector: Selector
  handler: Handler
} & (
  | { kind: "live" }
  | { kind: "managed"; key: ObserverKey; policy: DeliveryPolicy }
)

type Attempt = {
  event: EventRecord
} & (
  | { registration: Extract<Registration, { kind: "live" }>; number: 1 }
  | { registration: Extract<Registration, { kind: "managed" }>; number: number; claim: Claim }
)

interface Pipeline {
  register(binding: Binding, registration: Registration): RegistrationHandle
  record(batch: EventBatch, commit: CommitContext): Promise<void>
  drain(scope: string): Promise<void>
  deliver(attempt: Attempt): Promise<Outcome>
}
```

- **Bind.** An instance supplies its source key, effective scope, typed fact contract and domain filter through a small symbol protocol. Reuse the precedent in [Core references](../packages/core/src/agents/reference.ts) and [Marbles sources](../apps/marbles/src/lib/events/source.ts). Two independent memory stores cannot receive each other's events. Two writers to the same SQLite database and scope can address the same durable registration. Never derive persistent keys from JavaScript object identity or class names.
- **Register.** Both public functions supply a registration and normalized selector. A live handle is ready immediately. The managed handle has a readiness promise that `observe` awaits. Persist only stable routing information. Closures, signals, credentials and execution context stay in their host. A direct registration updates one key. A separate host reconciliation operation owns a complete catalog only where explicitly authorized.
- **Record.** A batch contains source, resolved origin scope and owned facts. The commit context gives access to storage enlisted in the caller's transaction and its outermost after-commit effects. Standalone `emit` opens this context itself. Domain adapters supply their existing context. Preserve domain IDs and occurrence times. Validate and own plain JSON before yielding control. Match source and type using the same rule for both lifetimes. Only matched managed deliveries require persistence. Hold local delivery references until commit.
- **Drain.** A single scheduler per active binding and receiving scope asks for eligible attempts as capacity becomes available. Local committed references and persisted claims supply the same attempt shape. A claim carries the event, target, attempt number, registration and any ownership token. Never require a SQLite lease just to notify a local subscriber. Wake, timed retry and recovery all enter the same scheduler. A standby engine can still serve local subscribers.
- **Deliver.** Run the same filter, payload isolation, invocation and error handling once per attempt. Apply a Tasks tag filter using the event's compact facts. A filtered-out invocation completes successfully. Host context and routing are supplied by the host. A handler returns or throws. Events decides the outcome from policy. A live failure is reported and released. A managed outcome is committed under the claim. Failure to save an outcome retries settlement without invoking the handler again while ownership holds.

These are private operations on `Events`. There is no public `Pipeline` class to instantiate. Both registration functions normalize to the same selector and callable. The selector holds source, scope, type constraints and any domain filter. Only the serializable routing fields reach the store. A live attempt has number 1 and no claim. A managed attempt always carries a claim, including in memory.

The only call to a user handler lives in `deliver`. The scheduler reserves capacity, takes one eligible attempt, invokes `deliver` and settles its outcome before releasing that slot. It can run other ready attempts at the same time. A retry changes the eligibility time on the existing delivery. It never calls `record` again. Keep differences in retention, claim and settlement beside the store operations. There is no secondary emitter inside a store.

### Store contract

Follow [ADR-0003](adr/0003-domain-crud-and-store-conventions.md). Replace the application-specific delivery store surface behind a compatibility adapter. Keep one atomic write method and targeted reads.

```ts
interface EventStore {
  commit<W extends EventWrite>(write: W): Promise<CommitResult<W>>
  status(scope: string): Promise<ObserverStatus>
  listObservers(scope: string): Promise<readonly ObserverDeclaration[]>
}
```

Use typed writes with narrow results. Keep storage-specific capabilities inside adapters. Do not expose raw SQL, a transaction object or a persistence operation to handlers.

| Write intent | Atomic effect and result |
| --- | --- |
| Record | Match persisted declarations in the same transaction, insert the event once plus receiver and delivery rows, return scopes to wake |
| Register or retire | Change one observer identity, checking attachment ownership and preserving unrelated work |
| Reconcile | Replace the explicitly owned catalog, reconcile removed observers and recover abandoned attempts only on actual takeover |
| Claim, renew or release the lease | Return ownership with expiry or the current holder. Fence stale owners |
| Claim next or release unrun work | Return the oldest eligible attempt, the next retry time, or loss of ownership. Release only the matching unstarted claim |
| Settle or propagate | Check the attempt and lease, persist the outcome or add a receiver idempotently, and settle completed receivers |
| Prune | Remove expired failures and eligible abandoned receivers while preserving active work |

The store must choose and claim work atomically. A read followed by an unconditional update would let two engines run the same delivery. Keep SQL predicates and parameter batching in the SQLite adapter. Reuse the existing [batch-only delivery operations](../apps/marbles/src/database/changes.ts) where supported. Validate required capabilities up front. A batch-capable delivery database alone does not guarantee transactional participation in a separate producer's write.

### Binding and transactions

1. Accept an optional `events` capability on participating store options. The caller passes the Events instance. The domain store only needs the recording capability. Preserve existing `onCommit` callbacks and their rollback behavior. Carry the capability through transaction views. No call to public `emit` after a domain write.
2. In SQLite, enlist the event adapter in the **same physical transaction** as the domain write. A different database is an error. Record the resolved scope, including cross-workspace task edits. Only wake or schedule local work after the outer commit. Reuse [CommitEffects](../packages/core/src/storage.ts) and the nested transaction handling in [Lib](../packages/lib/src/sqlite.ts).
3. In memory, the first functional registration can lazily attach an Events instance to the domain store's commit hook. Reuse it for every registration on that store. The hook belongs to the store and the constructor belongs to the Events package, so a plain domain does not have to import the delivery engine. Stage event delivery alongside the domain draft. Adopt both on success and discard both on rollback. Preserve the behavior of [scoped task stores](../packages/tasks/src/store/memory.ts) and [memory records](../apps/marbles/src/lib/events/records.ts).
4. An observer sees data for its matched scope. Only the host may resolve a propagation destination. A receiver gets the original ID and origin scope. Forwarding is idempotent per receiver and never authorizes access to the origin's resources.
5. The established database key is `(origin scope, event ID)`. Give independently recorded projections distinct storage identities. Marbles' run projection reuses Queue IDs today. Keep that projection as the only recorded representation of those facts in a Marbles scope until simultaneous raw and projected capture has an explicit collision test and identity strategy.

### Runtime and ownership

- A writer-only process never starts a consumer or synchronizes an empty observer catalog. First managed registration activates consumption. Last close releases timers and leases after bounded drain. A subscriber alone requires neither.
- Use one active delivery owner per receiving scope for the first release. One host may register multiple observers incrementally. Reject a second standalone owner that cannot safely attach a distinct handler to the current owner. Marbles retains its existing standby and handover behavior. Independent applications that need separate ownership use separate receiving scopes.
- Standalone registration cannot reconcile an entire scope. Restarting a named observer resumes its pending work. Adding a second observer never clears or marks the first observer's running attempts abandoned. Marbles explicitly reconciles its owned catalog, including a deliberate empty catalog on reload. Scope ownership must exclude unrelated standalone registrations from that operation.
- Preserve current defaults unless changed deliberately. Per observer, concurrency is 1, timeout is 5 minutes and one retry is allowed. Backoff starts at 1 second and caps at 5 minutes. Eligible attempts are claimed by recording time and sequence. Later events can overtake retries. Completion order is unconstrained across concurrent calls.
- Preserve the 30-second lease with heartbeat, prompt handover, bounded shutdown and stale-owner fencing. A released unrun claim remains eligible. On takeover a previously running attempt with an unknown outcome becomes a visible failure. Pending work survives. External effects need idempotency keys or reconciliation. Never promise exactly-once effects.
- Successful events disappear after all receivers settle successfully. Failures remain inspectable for seven days. Preserve the current rules for never-synchronized, offline and currently active propagated receivers. No historical replay for new observers.

## 4. Facts and payloads

Use a stable ID, source key, origin scope, occurrence time, type and optional JSON data. Store one payload regardless of observer count. Keep delivery metadata such as attempt number, lease, abort signal and propagation function outside that payload. Use epoch milliseconds internally per [ADR-0003](adr/0003-domain-crud-and-store-conventions.md). Retain Marbles' public ISO timestamp and existing event envelope at its adapter.

Use existing plain JSON ownership and validation in [Lib](../packages/lib/src/plain-json.ts). Preserve the distinction between an omitted payload and explicit JSON null. Encode new payloads with an unambiguous storage version. Reject invalid or oversized new facts before commit. Never truncate or persist whole job inputs, transcripts, document bodies, binary content or arbitrary task metadata. Prefer revisions and content IDs. Reuse the existing [Workspaces byte-limit and chunking precedent](../packages/workspaces/src/catalog.ts) when a source supports chunking. Preserve the single task batch. Use a configurable byte ceiling and test it with existing valid batches before setting a shared default.

### Tasks

Keep the exported names `TaskDelta`, `TaskEvent`, `tasks.changed` and `event.data.tasks`. Change the delta contract intentionally. Compute the net effect at [buildCommitWrite](../packages/tasks/src/change.ts) while the original and final state are available. The externally visible event carries only compact facts.

```ts
type TaskDelta =
  | {
      kind: "created"
      id: TaskId
      revision: number
      status: TaskStatus
      tagsAdded?: readonly string[]
    }
  | {
      kind: "updated"
      id: TaskId
      revision: number
      changed: readonly TaskField[]
      status?: TaskStatus
      tagsAdded?: readonly string[]
      tagsRemoved?: readonly string[]
    }
  | {
      kind: "deleted"
      id: TaskId
    }
```

- Preserve at most one event per atomic batch. Derive changes from committed differences, including indirect parent and child membership changes, moves and dependency edges. Keep `data.dependencies.added` and `.removed` as edge identities. Include `children` and `dependencies` in the field vocabulary where applicable. Exclude bookkeeping fields such as revision and update time from `changed`.
- Created tasks count as gaining their initial tags. Updated tasks name only actual changes. Include the entered status when it changed. Include only gained or lost tags. An unchanged tag cannot retrigger a handler. An update that nets to no change emits nothing.
- The Tasks filter matches any requested gained tag, narrows `data.tasks` to the affected tasks and preserves the batch's other data. The same filter works for both registration styles. The Events implementation knows nothing about task tags.
- A lookup by ID returns the current task. A later edit cannot reconstruct the old transition. Use the event for transition facts, a fresh read for current eligibility and revision preconditions for conditional mutations. Deletions require no lookup.

### Compatibility work

1. Decode old queued `before` and `after` deltas into compact facts before filtering or invoking a handler. Use the same projection as new writes. Preserve IDs, order, attempts, retry deadlines, failure records and propagation state. Keep legacy decoding private. Do not synthesize unavailable facts from the latest database row.
2. Update [Foundry intake](../.foundry/marbles/intake.ts) to select gained stage tags, load the task, verify current stage, eligibility and attempt, and preserve keyed dispatch and the fast-run reconciliation check. Ignore deleted or superseded work. Guard subsequent writes against a concurrent revision change.
3. Update [observer authoring](../apps/marbles/src/authoring/observe.ts), [task documentation](../apps/documentation/marbles/core/tasks.md), [observer documentation](../apps/documentation/marbles/core/triggers/observers.md), the [knowledge example](../apps/documentation/marbles/use-cases/knowledge-maintenance.md) and the [website release example](../apps/website/src/components/release-run/review-notes.txt). In the latter two, completion is an event fact. Check current tag membership before dispatch and explain that a subsequent tag edit can change eligibility. Verify the [outer loop](../packages/assets/examples/marbles/outer-loop.ts) and [Software Factory](../packages/assets/examples/marbles/use-cases/software-factory/factory.ts) still use keyed work correctly.
4. Document the payload break for external authors. A legacy reader must never consume new-shaped work by accident. Use the existing host migration/version guard for incompatible readers, including generation handover. Test a pending old event across the upgrade before release. Never edit a shipped migration.

## 5. Package and host ownership

Classify `@foundry/events` alongside Queue and Scheduling. Follow [ADR-0001](adr/0001-package-architecture-and-runtime-boundaries.md) and the [context map](CONTEXT-MAP.md). Give the producer and consumer sides a small shared structural protocol where necessary. Keep the dependency graph acyclic. Events imports no producer domain, Marbles, Works or Queue runtime.

| Location | Responsibility |
| --- | --- |
| `@foundry/events` | Web-standard Events class, functional registrations, owned event values, matching and portable delivery logic. No import-time workers or Node dependencies |
| `@foundry/events/store` | EventStore, atomic writes and typed outcomes |
| `@foundry/events/store/memory` | MemoryEventStore, including independent scopes and deterministic ownership |
| `@foundry/events/store/sqlite` | SqliteEventStore, transactional capture, conditional claims and settlement, scoped SQL reads and batching |
| `@foundry/events/store/tables` | The six Drizzle definitions, exported for host schema composition |
| `@foundry/events/testing` | Store contract and reusable caller-level scenarios under `src/test/helpers` |
| `@foundry/events/node` | Only concrete Node-specific conveniences when required. Portable applications can use the engine without this import |
| `@foundry/events/binding` and `@foundry/events/binding/sqlite` | The shared source and recording protocol for producer packages. No scheduler, persistence or listener registry |

Mirror explicit exports in the file layout. Keep Drizzle optional and confined to the SQLite and tables entries. The host opens the database and installs migrations. A store accepts an opened database. Timers and leases start only as needed. Preserve the portable embedded Marbles entry point.

### Move out of Marbles

Extract the reusable portions of [delivery](../apps/marbles/src/lib/events/index.ts), [memory state](../apps/marbles/src/lib/events/store.ts), [database recording and delivery](../apps/marbles/src/database/changes.ts), and [source normalization](../apps/marbles/src/lib/events/source.ts). Split the historical [task and delivery coupling](../apps/marbles/src/lib/events/records.ts) behind compatibility adapters. Reuse the existing [delivery contract suite](../apps/marbles/test/helpers/delivery-store.ts).

Move ownership of `marbles_events`, `marbles_event_receivers`, `marbles_event_deliveries`, `marbles_observers`, `marbles_observer_scopes` and `marbles_delivery_leases` to the package. Keep the physical names and indexes initially. That leaves a historical prefix in new databases but avoids moving active delivery state merely to extract code. Re-export existing Marbles symbols where consumers rely on them. Import the package tables into the [composed schema](../apps/marbles/src/database/schema.ts). Compare generated DDL before and after extraction.

### Keep in Marbles

- Synchronous exported `observe(tasks, handler, options)`, authoring proxies, export-name inference, runtime catalog, generation start, retirement and shutdown. No consumer starts during definition loading.
- Run context isolation, durable callback identity, workspace authority, nearest enclosing workspace selection and the public `propagate()` convenience. The package owns receiver deduplication and settlement.
- [Queue-to-run projection](../apps/marbles/src/lib/runs/records.ts), including retry suppression, job selection and the `run` and `workflow` alias. Git worktree facts are recorded after external operations. Git and SQLite cannot share a transaction.
- CLI, MCP, dashboard, SDK and [embedded compatibility exports](../apps/marbles/src/lib/embedded.ts). Hosts continue to report delivery status and failures without activating consumption.
- Workspace hosting, monitor checkpoints, per-turn usage, provider configuration and identity keys use [local JSON files](../apps/documentation/marbles/reference/operations/state.md#workspace-state-and-events). Only packages define application tables. Resource views filter by the scope stored on package records. The [daemon refresh signal](../apps/marbles/src/database/resource-changes.ts) is transient.

### Producer coverage and Works

- Start with Tasks and Artifacts. Add the same optional binding to Sessions, Sandbox and Workspaces. Preserve source-specific facts. Verify equivalent memory and SQLite behavior for the participating sources. Cover the existing managed and injected configurations explicitly.
- Queue and Scheduling already have typed commit batches and live streams. Wire transactional capture from their commit hooks only. Preserve their native streams for existing consumers. The Marbles run projection remains host-owned. Scheduling is a standalone integration and does not create another Marbles authoring word.
- Keep authorization revocation, workflow progress channels, model streaming and execution evidence on their present contracts. Observe committed domain facts only. Do not replace authorization checks or duplicate telemetry. See [ADR-0002](adr/0002-unified-authorization-control-plane.md) and [ADR-0004](adr/0004-host-owned-telemetry-and-execution-evidence.md).
- Preserve the existing [Artifacts.observe](../packages/artifacts/src/artifacts.ts) invalidation callback and its ID-based contract. The Events binding uses the artifact commit batch. Recording a second time from the invalidation callback would duplicate work.
- Prove independence with the real [Works artifact store](../apps/works/src/main/artifacts/store.ts) on [its own database](../apps/works/src/main/works.ts). Bind the observer in the trusted host before it returns the confined artifact interface. Keep the recording capability private. Record an artifact change and recover a named observer after reopening without booting Marbles. Use a test handler, leaving product behavior unchanged. Works' [execution database](../apps/works/src/main/execution/store.ts) is separate. Its live Gateway watches, audit streams and authorization checks stay intact. No atomicity claim spans those databases, JSON files or external effects.

## 6. Build order and exit criteria

Work through each step on the feature branch. Keep existing behavior covered throughout. A step ends at evidence a caller can verify.

| Step | Deliverable | Exit criterion |
| --- | --- | --- |
| 1. Lock the contract | Standalone examples, typed fixtures, existing Marbles compatibility cases and a table of delivery outcomes | TypeScript accepts bound and functional calls, including destructuring and narrowing. Reject invalid payloads, unsupported options, and task filters on other domains |
| 2. Extract existing storage | Package manifest, tier entry, table definitions, memory and SQLite adapters, one shared conformance suite | Existing Marbles data opens intact. Both stores pass the same claim, retry, propagation, retention and fencing scenarios. Schema extraction alone has zero unintended DDL |
| 3. Unify dispatch | One registration implementation, one recording operation, one scheduler and one invocation function | A mixed live and managed scenario produces one ID, local delivery once, independent retries and no effects on rollback. No worker, lease or timer leaks after close |
| 4. Bind Tasks and Artifacts | Optional store binding, real nested transactions, compact task facts and compatibility decoding | Direct calls, batches, no-ops, parent moves, dependency-only changes, rollback and multiple writers behave identically through public interfaces. Test old pending data through a restart |
| 5. Prove the second host | Standalone consumer and Works artifact integration scenario | A new process recovers committed observer work. A local subscriber sees no replay. Neither needs a Marbles engine |
| 6. Migrate Marbles and other producers | Replace existing recorder and runtime internals. Keep authoring and embedded exports, update dependent automations and docs | All seven current Marbles sources, including run aliases and worktrees, are exercised. CLI and MCP writes, hot reload, standby takeover and propagation still work. No duplicate recording |
| 7. Close out | Remove superseded delivery implementations, preserve needed compatibility adapters, update the context map, package guide and release notes | Package, application, architecture, portability, documentation and repository gates pass. Report remaining compatibility constraints and any unavailable checks |

### Required failure cases

| Scenario | Expected outcome |
| --- | --- |
| Only subscribers, no observers | Matching local listeners run after commit. No persisted event, receiver, delivery or lease is required |
| No recipients, or late registration | No retained fact and no later replay |
| Recording fails or outer transaction rolls back | No state change, no subscriber callback and no delivery |
| A local listener throws, rejects, unsubscribes or writes again | The original commit stands. Other recipients continue. No recursive call under a write lock |
| A managed handler times out or throws | Only its delivery retries. Other eligible work proceeds. The timeout aborts its signal |
| A writer disappears after commit but before wake | Recovery finds durable pending work. Live subscribers receive no replay |
| A lease changes hands during an attempt | Unstarted work survives. Abandoned running work is reported. Late outcomes cannot overwrite the new owner's state |
| Another observer registers or closes while work runs | No unrelated catalog deletion, lost work, duplicate callback or abandoned-attempt marking |
| Parent is offline or has never registered | Preserve origin and one receiver per destination. Apply existing synchronization and expiry rules |
| A binding points to a different database, source or scope | Reject incompatible storage. Route a valid cross-workspace task edit to its resolved owner |
| Old task data, duplicate IDs, malformed JSON or excessive bytes | Decode compatible old facts, reject collisions and invalid new writes atomically. No partial event data |

### Verification

The preparation run on `e51b1ff64` passed 200 Marbles tests across the eleven files below and 70 repository architecture tests across seven files. These results describe the baseline only.

```sh
bun run --cwd apps/marbles test \
  test/events.test.ts test/observe-sources.test.ts test/observe-loaded.test.ts \
  test/event-propagate.test.ts test/delivery-store.test.ts test/records-store.test.ts \
  test/lib/delivery-retire.test.ts test/host-tasks.test.ts test/mcp-tasks-stdio.test.ts \
  test/tasks.test.ts test/resources.test.ts
bun run test:boundaries
```

During implementation run the Events contract with both stores, the affected producer suites, the Marbles suites above, the portable isolate smoke test, and the Works host scenario. Verify a packed Marbles consumer and an independent Events consumer. Check schema generation and the upgrade fixture. Run `bun run fix` scoped to changed code, `bun run validate`, relevant builds and tests, and `bun run docs:check`. Follow [CONTRIBUTING](../CONTRIBUTING.md) and [test discipline](../skills/test-discipline/SKILL.md). Keep credentialed integrations separate.

### First development checkpoint

Start with three consumers of one commit. Register a subscriber and two observers, fail one observer once, then repeat with rollback and process restart. Run it against memory and SQLite with the appropriate lifetime expectations. This is the smallest demonstration that a single delivery implementation can preserve both public contracts. Do it before migrating the wider Marbles host.
