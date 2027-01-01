# Marbles packaging

The build runs through `tsdown` (`tsdown.config.ts`), combining all public
entries and declarations within the default Node heap budget.

Marbles is published as a standalone package. Its build inlines the Foundry
workspace packages along with heavy/internal pure-JS runtime dependencies
(`effect`, `drizzle-orm`, `@modelcontextprotocol/sdk`, `@noble/hashes`,
`@ai-sdk/openai-compatible`, `croner`, `ignore`) into tree-shaken vendor chunks
(`dist/vendor.js` for portable deps, `dist/vendor-node.js` for Node-only deps).
Keep those bundled dependencies in `devDependencies` (never `dependencies`) and
maintain their full verbatim copyright notices and license texts in
`LICENSE.vendors`. Keep all remaining external runtime dependencies (native
bindings, React/OpenTUI, and public `.d.ts`/authoring contracts like `ai`,
`zod`, `@ai-sdk/mcp`, `@ai-sdk/provider`, `@types/node`) in
`dependencies`, even when Marbles source does not import them directly or a
build tree-shakes a path. Optional features may use an explicitly declared
optional peer dependency.

The root `packageExtensions` repairs OpenTUI's omitted optional DevTools
metadata and makes bun-ffi-structs' TypeScript peer optional. Keep these
repairs version-scoped. Bun applies them only at the installing project's
root; they do not propagate through the published Marbles manifest. The
package test covers a consumer with the repairs, including a working
dashboard without DevTools or TypeScript. Keep Tree-sitter available for
Markdown rendering and highlighting.

Textbook 0.2.0 still declares OpenTUI 0.5.x. The root override aligns only
Textbook's Core dependency with our OpenTUI 0.9.12 renderer so story renderables
share one native scene and one set of types. Keep the story rendering tests
passing when changing or removing this override.

Knip cannot trace those bundled imports back to this manifest. Keep its
`apps/marbles` dependency exceptions limited to this packaging case. Before
removing one, inspect the build and run
`bun run test:package` from this directory; the package test installs the
tarball in an isolated consumer and exercises the CLI.

The Claude Agent SDK (`@anthropic-ai/claude-agent-sdk` and `@anthropic-ai/sdk`),
the Cursor SDK (`@cursor/sdk`), and `microsandbox` are optional peer
dependencies, with development dependencies where needed for builds and tests.
Never put optional SDKs in `optionalDependencies`: package managers install
those by default. Users enabling Claude Code or Cursor install their respective
SDKs alongside Marbles, and users enabling Microsandbox sandboxes install
`microsandbox`; CLI-backed providers such as Codex, Pi, Antigravity, Hermes,
and OpenCode talk directly to their CLIs on `PATH` with no extra npm packages.
Discovery checks `@anthropic-ai/claude-agent-sdk` resolution and `claude` on
`PATH` before offering Claude Code, `@cursor/sdk` resolution for Cursor, and
checks CLI binaries directly for CLI-backed providers; execution loads optional
peer SDKs on demand.
`@modelcontextprotocol/sdk` is bundled into `dist/vendor-node.js` for
`marbles mcp` (STDIO MCP server) and declared in `devDependencies`; users
installing `@anthropic-ai/claude-agent-sdk` satisfy its MCP peer separately.
The `croner` exception covers the bundled scheduling package, which reads
calendar cadences with it.
The `@ai-sdk/mcp` exception covers the bundled agents MCP client, which
connects the MCP servers an agent's definition names; its version follows
`packages/agents`.
The bundled Usage package loads `@anthropic-ai/claude-agent-sdk` when reading
Claude login limits. Keep its version aligned across `@foundry/usage`,
`@foundry/models`, and `@foundry.sh/marbles` to avoid duplicate native binaries.
The `@ai-sdk/provider` exception covers model types referenced by the published
declarations; those generated imports are absent in a fresh checkout.
The `@foundry/core` development dependency supplies transitive pagination types
to the declaration bundler through the explicit mappings in `tsdown.config.ts`.

# Marbles source layout

Source responsibilities and dependency boundaries:

- `src/lib/` is the 100% runtime-agnostic (Web-standard) engine and imports
  nothing outside `src/lib/` (no `node:*`, no `bun:*`, no `@foundry/*/node`,
  no unguarded Node/Bun globals, no authoring words, no views, no CLI;
  enforced by `test/lib-boundary.test.ts` and `test/v8-isolate-smoke.test.ts`).
  It is organized into domain folders (`async-context/`, `automation/`,
  `commands/`, `definitions/`, `engine/`, `events/`, `executions/`, `feed/`,
  `managers/`, `providers/`, `recovery/`, `runs/`, `sandbox/`, `schedule/`,
  `shared/`, `usage/`), with each folder's primary module as `index.ts`.
  The `Engine` constructor (`lib/engine/index.ts`) takes the
  packages' own instances (models, session store, containers, artifact
  system, all required; a workspace system, which defaults to an empty
  `Workspaces` when omitted; and a store for each thing it keeps, each in
  memory without one: `RunStore`, `TriggerStore`,
  `AutomationStore` and `UsageStore`) and builds the managers and everything that
  connects them itself. It owns its run scopes and its trigger state; no
  module global holds either. The workspace's tasks reach it through
  `records` (`lib/events/records.ts`): the host hands in the database's
  (`database/tasks.ts`), and without one the `lib/` class keeps them in
  memory, whatever `dataDir` is. The internal Node engine wrapper is
  `entries/engine.ts`, a tier above `lib/`,
  `host/`, `storage/`, and `database/`: it wires Node defaults (filesystem
  workspaces, command runner, skills loader, `FileRunOutputSink`,
  `NODE_OWNER_LIVENESS`) and, given `dataDir`
  (`Engine.persistence`, the one rule for where any engine persists), keeps every store it is
  not handed in the database, over one handle
  (`withWorkspaceDatabase` in `database/managed.ts`). Public Node hosts consume
  it through `@foundry.sh/marbles/sdk` (`entries/sdk.ts`). Each manager has the plain operation as a
  method, usable on the engine directly, and `scoped(frame)` for the view a
  step body gets, which adds replay, cancellation, and cleanup on top; new
  manager behavior goes in the plain method. `lib/managers/runs.ts` is
  how a run is read (`RunView`: the stored Run first, then the execution
  record; a listing reads every Run in the workspace's run store on each
  call, whichever engine launched it, and never the `Executions` cache) and
  launched from a step body, each launch kept in the run's
  ledger by its place and definition, so a body that runs again gets the
  same run back. The engine owns its registry
  and is told what can run through `define`, `schedule`, `monitor`, and `task`. Every launch goes through
  `lib/runs/index.ts`, which submits it to the engine's one run queue at
  once, registers each host task as a queue handler, and pays each caller
  its run's result. Concurrency is the queue's: each Marbles pool is a
  `@foundry/queue` pool (`configurePool`, `pools`), so a queued run is queued
  in `@foundry/queue` from its launch. `lib/executions/index.ts` (`Executions`)
  projects the queue's Jobs and Runs into Execution Runs
  (`executionOf` in `lib/executions/record.ts`), kept current from the
  queue's events, holds a run's live progress in memory, and stores
  observations as `@foundry/queue` run entries.
  Agent-created triggers are
  kept in an `AutomationStore` (`lib/automation/store.ts`) and usage facts
  in a `UsageStore` (`lib/usage/store.ts`). Agent grants, restrictions, and
  pending approvals live in `@foundry/authorization` (`SqliteAuthorizationStore`
  in `database/stores.ts`), and harness activities stay in memory in
  `HarnessActivities` (`lib/sandbox/activities.ts`). Which engine delivers a
  workspace's events is an expiring lease on the delivery store (`claimLease`,
  `renewLease`, `releaseLease`, bridged through `records`' `DeliveryLease`
  seam); `lib/events/index.ts` (`Delivery`) runs each observer independently
  over an async generator backed by a `DeliveryStore` (`lib/events/store.ts`),
  renewing its lease on a heartbeat, recording attempts before calling
  handlers, retrying throws and timeouts (`event.signal`) up to `retries`
  (default 1) with step-aside and `concurrency` (default 1), supporting
  one-orbit-out `event.propagate()` via a host-supplied `parentScope` lookup
  over Web-standard path containment (`lib/events/paths.ts`, wired from
  `marbles_workspaces` by `database/workspaces.ts`), deleting successful event
  rows on acceptance, keeping permanently failed records for seven days, and
  dropping undelivered propagated receivers after seven days. Provider
  configuration, the machine's and each workspace's, and the identity key
  are kept in a `ProviderStore` (`lib/providers/store.ts`); the
  configuration reads it when the engine starts (`refresh`), not when it
  is built.
  `lib/runs/queue.ts` (`RunQueue`) is the engine's one `@foundry/queue`,
  with its pools and host task handlers; it runs workflow Runs through
  `@foundry/workflows/queue-handler`. It materializes a fresh workflow for
  every attempt, from the run's checkpoint and the resolutions of its
  suspensions, and holds it only while that attempt runs (`onStart` to
  `onFinish`); a run is followed to its end through `awaitJob` and
  `runResultOf`. Only the first attempt of a run this engine submits is
  built before the submit, so a launch whose input its schema refuses fails
  before any Run exists. A run scope is opened per attempt
  (`RunScopes.open`), from the scope of the attempt before it or, in a
  process that never ran the run, from what the run store recorded. A
  pause is a suspension named by how many of its step's pauses were
  answered before it; the prompt it is resumed with is that suspension's
  resolution, handed to the step's next session turn once (the count
  taken is kept in the run's ledger). `src/lib/runs/queued.ts` is an
  engine's workflow Runs while it runs: the queue, the Feed router, the
  followed runs and their listing, built once the engine's run store is
  open; `lib/engine/definitions.ts` is what the engine can run and how each
  is registered on that queue, and `lib/engine/setup.ts` builds the
  engine's stores, context, agents manager and bindings.
  `lib/runs/records.ts` projects the queue's Jobs and Runs into
  `RunRecord`s and its events into `RUNS` events.
  `lib/schedule/loop.ts` runs `@foundry/scheduling`'s scheduler over the
  trigger store's schedule store while a host runs (`run`), registering
  every declared and agent-created schedule (`registration` in
  `lib/schedule/index.ts`: an interval is a fixed delay after its run settles, a
  calendar slot a calendar cadence, each with overlap skip and misfire
  run-once) and removing what is no longer declared; `lib/schedule/dispatch.ts`
  is its `ScheduleDispatch`, which launches each occurrence through the
  engine under the occurrence's id as the queue's idempotency key, so a
  restarted dispatcher gets the same run back, reads its end from the
  Execution Run, records a launch the engine
  refuses as a failed occurrence, and holds a monitor's occurrence open
  until the launch its detector asked for is started. A roll
  (`rollSchedule`) launches and awaits a schedule's target directly and
  records no occurrence.
  `lib/runs/followed.ts` follows workflow runs to their end: it observes each
  attempt that runs here, and settles a run when its Job settles,
  whichever engine ran its last attempt. An engine whose queue starts a
  resumed run it does not follow follows it from then. `lib/runs/store.ts`
  is where their Runs are kept (`RunStore`, in memory by default); what a
  gone process left is the queue's to recover (`recover`): a run it left
  running is interrupted, one it left queued is adopted by an engine that has
  its definition and otherwise left unowned for one that does. A suspended run needs no owner: any engine may answer it, and its
  questions are open in the Feed from the engine that asked them, or from
  an askable engine that starts while the run is suspended. `lib/recovery/index.ts` is the one entry point that puts
  right what a crash left, run once per start before the host schedules
  anything (a later `recoverRuns` that finds a gone owner's running Run
  repeats only its orphaned children and container rows, through
  `clearLeftovers`, before the Runs); each part's rule is its own package's or module's, and it
  only orders the calls (orphaned children, container rows, Runs,
  harness activities, artifact files), and logs the resulting `RecoveryReport`
  through the engine's `print` channel rather than persisting it to a table.
  Every process owner Marbles records for a Run, an
  Execution Run, a container row, a lock or a background child is a
  `ProcessIdentity` (`@foundry/lib/process-identity`, pid and start time),
  judged gone only by `isGone`; workspace delivery ownership instead uses an
  expiring lease row in `marbles_delivery_leases` (`ownerId`, `leaseId`,
  `claimedAt`, `expiresAt`) that works across machines.
  Each engine has an execution context (`lib/engine/context.ts`, backed by
  `lib/async-context/`): its
  workspace id, where its work starts (`cwd`, the root by default) and the
  environment its commands inherit. Every place the engine calls code an
  author wrote runs it as that context (`withinContext`, which leaves a
  run scope inherited from another engine's run): a step's whole
  execution, schemas and body (`src/lib/runs/tree.ts`, `materialize`), its retry
  decision, a launch's input schema (`factoryFor`),
  a host task's body (`lib/runs/index.ts`), each observer (`Delivery`), every
  session the agents manager opens, whichever entry opens it
  (`openSession`: an agent's own function, and each turn's output
  schema, stop conditions and harness authority, approval and question
  callbacks), and a worktree callback outside a run
  (`lib/managers/workspaces.ts`); whatever that code starts inherits it. Nothing in `lib/` reads
  `process.cwd()` or `process.env` for it.
  `lib/managers/cli-harnesses.ts` describes each CLI harness once (ids in
  preference order, executor, sandbox artifact and environment). Provider
  plugins (the `ProviderPlugin` shape in `lib/providers/plugins.ts`) build instances
  from configuration (`lib/providers/index.ts`), and the sandbox
  reads their execution facets.
  Host seams in `lib/` include `lib/recovery/liveness.ts` (`OwnerLiveness`,
  `PORTABLE_OWNER_LIVENESS`), `lib/runs/output.ts` (`RunOutputSink`,
  `MemoryRunOutputSink`), injectable queue and scheduler client factories with
  `leaseTtlMs` and `claimTtlMs`, and injectable host adapters on `EngineOptions`.
- `src/host/` holds Node/OS runtime adapters that implement the host seams in
  `src/lib/`: `async-context.ts` (`installNodeContextRuntime`), `command.ts`,
  `cow-mounts.ts`, `environment.ts`, `feed-media.ts`, `liveness.ts`
  (`NODE_OWNER_LIVENESS`), `media.ts`, `mounts.ts`, `prompt-sources.ts`,
  `skills.ts`, `usage-access.ts`, `which.ts`, `workspaces.ts`,
  `local/{antigravity,cursor,cursor-worker,drivers,hermes,opencode}.ts`, and
  `sandbox/{antigravity,credentials,cursor,drivers,hermes,opencode,prepare}.ts`.
- `src/storage/` holds file-backed storage helpers: `json.ts`, `locks.ts`,
  `output.ts` (`FileRunOutputSink`), `settings.ts`, and `workspace.ts`.
- `src/providers/` holds the built-in provider plugins (`antigravity.ts`,
  `claude-code.ts`, `codex.ts`, `cursor.ts`, `gateway.ts`, `hermes.ts`,
  `opencode.ts`, `pi.ts`, `vercel.ts`, none importing another), shared CLI and
  credential helpers (`cli.ts`, `credential.ts`, `installed.ts`), and the
  default plugin list (`defaults.ts`, exporting `DEFAULT_PROVIDERS`:
  `claudeCode`, `codex`, `pi`, `antigravity`, `hermes`, `cursor`, `opencode`).
  A workspace's plugins are the defaults and what its source passes to
  `defineProvider`, collected in its catalog; `createEngine` merges them.
- `src/database/` is the Marbles database: one SQLite file in the Marbles
  directory, `<marblesDir>/marbles.db`, that every process on the machine opens at
  once. `open.ts` has one way in per role: `initializeDatabase`, serialized
  across processes under `locks/db-init` through `openHostDatabase` and
  `writeAsHost` in `open.ts` (while non-daemon callers refuse to migrate when
  another live Marbles process holds `locks/process`, falling back to
  `openDatabase` instead), creates it (WAL, busy timeout, foreign keys) and
  migrates it; `openDatabase` (a handle kept open, as a host keeps one) and
  `writeDatabase` (one piece of work) write only to a file that is there
  and current; `readDatabase` reads through a read-only connection and never
  creates the database file, migrates it, or changes its content. It
  makes no side file either, but for one narrow race, described on
  `readDatabase`, that can leave an empty WAL file and its shared-memory
  file, which hold nothing and which readers and writers pass over. A
  reader opens the shared-memory file read-write: SQLite maps it once per
  process, so a read-only mapping would refuse this process's writers. `client.ts` makes everything this
  process does on the file take turns, keyed by the file's device and
  inode (a link or another spelling of its name shares the queue), since
  the native driver blocks the thread while it waits for a lock. Nothing
  may open and close the database file or its side files outside SQLite:
  closing any descriptor to it drops this process's locks on it;
  `types.ts` defines `StoreDatabase`; `busy.ts` defines `DatabaseBusyError`
  and `busyError` without `node:fs`. `migrate-core.ts` applies the generated
  static migrations in `migrations/bundled.ts`, and `migrate.ts` also loads
  custom migration folders from disk. Released migrations under
  `src/database/migrations/` (`.sql` files, `meta/_journal.json`, and
  `meta/*_snapshot.json`) are checked into source and generated automatically
  on release PRs by `tooling/release` (`WorkspacePlugin` via
  `drizzle.generate.ts --release <version>`), while `migrations/bundled.ts` is
  gitignored and regenerated by `bun run db:generate` (`drizzle.generate.ts`)
  by staging the committed migrations plus any unreleased schema delta so dev
  PRs stay free of generated SQL churn. Because `publish.yml` runs
  `test:package` on a fresh, unbuilt checkout without
  `src/database/migrations/bundled.ts`, `test/setup.global.ts` must never
  statically import `./helpers/suite-run`, `~/database/open`, or any other
  module that transitively loads `migrations/bundled.ts` — keep
  `./helpers/suite-run` dynamically imported after `generateMigrations()`.
  `migrate-core.ts` refuses an applied history that is not an exact prefix of
  the shipped one. `marbles_resource_changes`
  tracks one latest-change marker per `(kind, id)` with a monotonic SQLite
  sequence and deletion tombstone, enforcing global per-kind ID uniqueness
  across workspaces atomically inside each writer's transaction. `schema.ts` composes every table,
  Marbles' own (`tables.ts`) and each domain package's
  `@foundry/<pkg>/store/tables`, one `export *` line per package. Marbles' own
  stores sit beside the tables. `stores.ts` provides portable
  `assembleSqliteWorkspaceStores`; artifact blob paths come from
  `artifactBlobsPath` in `src/paths.ts`. `WorkspaceRegistry` in `workspaces.ts` accepts an optional
  `acceptWorkspace` predicate; local hosts pass `isInsideDir` to exclude linked
  workspace directories (and operational callers such as `status` and
  `resolveWorkspaceTarget` apply `isInsideDir` directly).
  Other stores include `changes.ts`, a workspace's normalized delivery store
  (`DatabaseDeliveryStore`): persisted observers (`marbles_observers`), synced
  scopes (`marbles_observer_scopes`), expiring scope delivery leases
  (`marbles_delivery_leases`), and normalized event delivery rows
  (`marbles_events` with explicit monotonic `sequence` ordering,
  `marbles_event_receivers`, and `marbles_event_deliveries`). Every delivery
  store operation runs as a single conditional statement or an atomic
  `db.batch([...])` without interactive transactions, `json_each`, or `rowid`.
  Every store below records its events there through one `ChangeRecorder` per
  workspace, called by the store's `onCommit` hook on the transaction it is
  handed, so a change and its event rows commit together and wake delivery in
  this process. `tasks.ts` is a workspace's tasks: the package's
  `SqliteTaskStore` scoped by the workspace id, and the records
  (`DatabaseWorkspaceRecords`) that pair it with `ChangeRecorder` and
  `DatabaseDeliveryStore`.
  `sessions.ts` is a workspace's agent sessions the same
  way: the package's `SqliteSessionStore` scoped by the workspace id, which
  raises `agent_sessions.revision` on session and message writes and records
  its events through `onCommit`. `stamps()` reads `agent_sessions.revision`
  for usage recovery, `marbles sessions` and `status`. Session reads go through
  `DatabaseSessionStore` (cross-scope attribution and counts live in
  `resource-records.ts`). `stores.ts` is a workspace's artifacts,
  sandbox containers and workspace catalogue: each package's SQLite store
  scoped by the workspace id, handed over as the package makes it, with
  the recorder's hook alone; each
  container row names its holder itself, which Marbles makes its process
  identity (`lib/sandbox/holders.ts`), so a start takes back the rows a
  gone process left. Artifact blob files stay on disk, under
  `<artifacts>/<scope>/blobs`. `runs.ts` is a workspace's run queue: `@foundry/queue`'s
  `SqliteQueueStore` scoped by the workspace id, attaching what the run's
  scope recorded (ledger, literals, and session id) under the `marbles` key
  of each run's `checkpoint`, so a later
  attempt in another process opens its scope from it. Each run's output stays
  a log file on disk, `<marblesDir>/output/<run>.jsonl`. `triggers.ts`
  is a workspace's trigger state: each monitor's state by the trigger's
  key (`marbles_monitor_states`), and `@foundry/scheduling`'s
  `SqliteScheduleStore` scoped by the workspace id, whose occurrence
  claims keep two schedulers from dispatching one due time twice; its
  readers (`storedSchedules`) derive each schedule's last outcome and
  running owner from its latest occurrence and that run's Execution Run.
  `executions.ts` projects a run from the queue's tables (`readExecution`),
  reading its observations from `@foundry/queue`'s `queue_run_entries`. A
  run's progress is held in memory by the engine running it, and deleting a
  job deletes its runs' entries.
  The run store's `onCommit` hook deletes a removed job's rows in the
  commit that records `job.removed`. `automations.ts` stores the triggers agents
  created as ordinary rows of `@foundry/scheduling`'s `scheduling_schedules`
  with `links` carrying the owning agent, session, and run, an edit a
  transaction that reads first; `usage.ts` is each agent turn's usage fact, a row of
  `marbles_usage_facts` by turn. Workspace authorization state (grants,
  restrictions, pending approvals, and invocation claims) lives in
  `@foundry/authorization`'s `SqliteAuthorizationStore` (`stores.ts` /
  `managed.ts`). Harness activities stay in memory only, and startup crash
  recovery logs its report through the engine's `print` channel rather than a
  table. `DatabaseDeliveryStore` (`changes.ts`) tracks which engine delivers a
  workspace's changes in `marbles_delivery_leases` as an expiring lease.
  `providers.ts` is the machine's provider configuration, a row
  per scope with a revision the configuration's watcher polls, and the
  identity key; `providerStoreAt` is the same for a
  process that keeps no handle open. Its settings may hold secrets: `initializeDatabase` keeps
  the database file and its side files mode 0600, and nothing the provider
  store throws quotes a setting.
  `resources.ts`
  (`ResourceView`) is what a workspace shows of the resources every
  package store keeps, its own or every
  workspace's, reading SQLite attribution directly via `resource-records.ts`
  (which reads package tables for cross-scope attribution, workspace discovery,
  and counts) and loading records through each owner's package store;
  operational callers such as `status` and `resolveWorkspaceTarget` apply
  `isInsideDir` to exclude linked workspace directories. `status`, the
  resource listings and the dashboard's Feed read through it, and the
  dashboard's lists of other workspaces' runs and triggers
  (`workspace/others.ts`, with `storedSchedules` in `triggers.ts`). Every writer handle goes through `guard.ts`, which
  refuses a transaction once another Marbles has migrated the file past
  this one. Tasks and durable resources (runs, sessions, artifacts, sandboxes)
  are served through the daemon's validated command interface
  (`process/contract.ts`, `process/routes/`); clients do not open SQLite
  directly for task or resource reads and writes.
  A store takes `{ database }` (`StoreDatabase`, the type a package store
  declares too), the database or one of its transactions; a package store
  also takes `scope`, which is the workspace id. Open one handle per process
  and pass it down. It imports `lib/`, `paths.ts`, and third-party packages;
  every tier above `lib/` may import it.
- `src/authoring/` owns definition instance methods and runtime routing as
  well as the module-authoring sugar; it collects into the `catalog` in
  `authoring/catalog.ts`, which is private to Marbles, and may import
  `lib/`, never the reverse. `authoring/runs.ts` is the read-only
  `runs` word, bound per load as `tasks` is; it never starts an engine to
  answer a read. `run.enqueue(definition, input?, { key }?)` launches a
  definition through the engine and resolves once it is queued, with its
  run's id and `result`. `run.enqueue(name)` looks the name up in the
  answering engine's registry (`Engine.definition`, which leaves out
  monitors) and launches that very definition the same way, so keys,
  replay and pool limits are shared; it refuses a load still running,
  and, in a script no workspace hosts, finds what the script declared in
  the catalog.
  `Engine.execute` runs direct definitions
  through the same orchestration as named launches; calls inside a step
  become dynamic children in that run. `createEngine` in `src/create.ts`
  is the one place the Marbles defaults are
  decided, and where it persists, following `Engine.persistence`; it
  builds the instances, constructs the engine, and copies the catalog in.
  Given the host's `database`, it keeps the tasks, sessions, workflow
  runs, trigger state, automations, usage, authorization
  state, provider configuration, artifacts,
  sandbox containers and workspace catalogue there;
  given only a `dataDir`, the engine opens one handle of its own for its
  tasks, sessions, runs, trigger state, automations,
  usage and authorization state
  (`openWorkspaceDatabase` in `database/managed.ts`), reads and writes its
  provider configuration per call (`providerStoreAt`),
  keeps its artifacts, containers and catalogue in memory, and closes the handle after
  everything else it holds, since its agents may write a session after its
  records close.
- `src/workspace/` hosts one workspace in the process it runs in: source
  discovery (`source.ts`), module
  loading and the engine builder (`open.ts`), the schedule loop
  (`loop.ts`, over `lib/schedule/loop.ts`), the dashboard snapshot (`snapshot.ts`) with its feed of
  every workspace (`feed.ts`) and its usage
  totals (`usage.ts`) and the host's own lines (`diagnostics.ts`), starter templates and creation, background agent
  dispatch, the task commands the CLI and MCP share (`tasks.ts`), and
  `hostWorkspace()` in `host.ts`, which ties them into the
  `WorkspaceConnection` every host is written against. A host opens one
  writer handle on the database (`openHostDatabase`) before it builds the
  engine, or is handed one, keeps it until the engine is disposed, and
  records the workspace's registration (root, source, where its work
  starts) through it once the engine has started. Nothing under `workspace/` reads `process.cwd()`: the CLI
  passes the directory it runs in (`directory`), and a workspace's
  registration says where its work starts (`cwd`). Each workspace loads
  into a `Catalog` of its own (`loadSource` in `workspace/open.ts`, through
  `openLoadSession` in `workspace/loader.ts` and `runLoadScope` in
  `authoring/runtime.ts`). Each load session resolves `@foundry.sh/marbles*`
  to the host's own modules, rejects CommonJS local workspace modules, tracks
  local dependencies for fingerprinting, and collects exported declarations
  into the workspace `Catalog` (`Catalog.collect` / `defineWorkspace`).
  Authoring words (`step`, `workflow`, `agent`, `artifact`, `sandbox`,
  `workspace`, `schedule`, `monitor`, `observe`, `defineProvider`,
  `defineConfig`) return pure, immutable values without ambient catalog
  mutation or runtime AST inspection; builders and instances capture their
  execution scope (`captureScope`: the load's workspace or the binding of
  the engine whose run made them, never that run). On Node.js,
  `module.registerHooks` propagates `?marbles-load=` across local imports and
  `AsyncLocalStorage` carries the active `LoadingRoute` across `import()`; on
  Bun, a minimal `Bun.plugin` maps `@foundry.sh/marbles*` and tracks local
  imports. Each engine bound to its workspace (`setHost`) is a binding, keyed
  by the execution context its runs and observers run in (`Engine.context`,
  `lib/runs/context.ts`); pending workspaces remain in `pendingHostings`
  between `runLoadScope` completion and `setHost` so early callbacks fail with
  `WorkspaceLoadingError` instead of falling back to script mode. Work answers
  to its own binding's engine and catalog until that engine is disposed,
  whatever engine is bound to the workspace after it, and is refused
  (`WorkspaceReleasedError`) once it is. A released binding keeps neither
  engine nor catalog; a host lets its engine go as soon as it disposed it
  (`releaseEngine`), and any other disposed engine is let go when the next
  engine is bound or load begins. Work without a binding reaches an engine only
  while one engine alone is alive for the workspace: a load whose workspace now
  has a live host, or work naming nothing in a process hosting one workspace;
  with two alive it is refused (`AmbiguousWorkspaceError`), as is a run of an
  engine no host here bound whose workspace another engine is bound to. Nothing
  reads the stack for it. `hosted.ts` (`HostedWorkspaces`) hosts several
  workspaces in one process over one database handle, refuses work that
  names no workspace, shares one registration of a workspace between
  callers, addresses what each declared by workspace id and local name
  (`run`, `roll`), and loads every registered (`hosted`) workspace again,
  reporting each that fails (`loadRegistered`; a registration whose source
  is gone fails; one made with no source path reads the default
  `.foundry/marbles` under its root when that is there, and is its root
  alone when it is not), and drops
  a registration (`unregister`). An engine generation of the
  Marbles process is one of these: it loads every registered workspace up
  to engines not yet started (`stageRegistered`) and starts them when it
  takes over. It imports `lib/`,
  `authoring/`, `database/`, `paths.ts` and `model/`; never `cli/` or
  `process/`.
- `src/process/` is the Marbles process: one stateless steward daemon per
  machine (`daemon.ts`) that claims `locks/process` in the Marbles directory, listens
  on the layout's Unix socket, and supervises one current engine subprocess at a
  time plus any retiring generations (`generation.ts`, which opens SQLite and
  loads workspace engines). The steward imports zero SQLite, Drizzle, domain
  contracts, fingerprint watchers, or `@foundry/*` domain packages (enforced by
  `test/process/steward-contract.test.ts`); it keeps generation state in memory,
  serves `steward.status`, and atomically mirrors live generations into
  `process.json` via `instance.ts` so `status.ts` works online or offline
  without a database generations table. Client requests other than `hello`,
  `steward.status`, `subscribe`, `unsubscribe`, `shutdown`, and `register` pass
  through opaquely to the `current` generation (retrying up to three times on
  wire error code `steward_retry_retiring`). The current generation owns
  workspace lifecycle (`workspaces.{attach,detach,reload}`), source/installation
  fingerprinting (`process/fingerprint.ts` + `generation/source-watcher.ts`,
  tracking outside-root reads and refused fingerprints in memory and calling
  `steward.reload`), and retiring-generation routing via `steward.peerCall` and
  steward-pushed `peers` notifications (`RUN_METHODS`, `HELD_METHODS`,
  `GATHERING_METHODS`, and `workspaces.detach`, with zero peer hops on the fast
  path when no retiring peers exist). A candidate loads every registered
  workspace up to engines not yet started, else the steward aborts it and keeps
  the previous generation current (the generation's `SourceWatcher` remembers
  the refused fingerprint locally); on promotion the current one retires (`Engine.retire`: no occurrence
  or delivery starts there again, its queued runs are handed to the candidate,
  and its run queue retires, so it starts nothing but the children of its
  running runs) and finishes its running runs untouched before it exits, and the
  candidate starts, adopting the queued work. A suspended run is nobody's to
  hand over: any generation answers it, the resolved run is unowned in the
  queue, and the live generation that is not retiring starts it (handed-over
  queued runs are picked up directly through `@foundry/queue`'s store watcher).
  A retiring generation does not wait for its suspended runs, clears all
  watcher/poll timers immediately, and rejects normal client commands with
  `steward_retry_retiring` while still serving targeted `peerRequest` calls from
  the current generation. A current generation that dies unexpectedly is
  replaced after a bounded backoff; every signal to a generation first proves
  its pid and start. The rest is the pure wire protocol (`protocol.ts`,
  `channel.ts`); the validated command contract (`contract.ts`,
  `contract-schemas.ts`) and route handlers (`routes/host.ts`,
  `routes/resources.ts`, `routes/workspaces.ts`, dispatched in
  `generation/command-router.ts`); workspace resolution
  (`resolve.ts`) and portable client-side scope resolution (`scope.ts`); the
  client (`client.ts`), which joins the running daemon or starts one; and the
  claim (`instance.ts`).
- `src/process/access.ts` is how CLI commands attach a workspace or reach the
  hosted process. `src/process/scope.ts` is the portable client-side workspace
  scope resolver shared by CLI and MCP. `src/process/status.ts` builds
  the status report. These replace the former `src/access/` and
  `src/status/` one-file folders.
- The app sits on top and may import anything: `src/cli.ts` (the thin entry
  that checks `envFilesLoaded()` and calls `runCli`, imported by `bin/marbles`
  too), `src/cli/` (zero-dependency CLI framework and command modules, free of
  top-level React/OpenTUI imports: `index.ts`, the static command registry,
  argument scanner, auto-generated `--help`, global `--source`/`--json`/`--help`
  flags, and uniform middleware; `command.ts`, the typed `defineCommand()`
  contract; `context.ts`, the shared `CliContext` with `output()` for text vs.
  JSON rendering; `errors.ts`, `UsageError` and actionable error classification;
  `commands/*.ts`, one self-contained module per command — `dashboard` (also
  the default when invoked with no command) opens the Control Room TUI, `setup`
  runs interactive setup, `list` lists workspace definitions and triggers,
  `providers` manages configured provider instances, `start` ensures the
  background daemon is running and hosts this workspace, `stop [--workspace]`
  stops the daemon or unhosts this workspace, `trigger <name>` runs one thing
  now and waits (or queues it with `--async` and `--key`), `watch <runId>`
  follows a run's output, `mcp` serves a global stdio MCP server across
  workspaces, `settings` reads/writes `settings.json` (including `theme`),
  `docs [topic]` prints the docs bundled with this version and
  `skill [show|path|install]` describes, locates or installs the bundled agent
  skill (`--local`, `--global`, `--target`), all offline, and the resource nouns
  (`workspaces`, `tasks`, `runs`, `sessions`, `artifacts`, `sandboxes`) provide
  uniform `list`/`get` with `--workspace <id|dir>` / `--all` scoping (plus
  `tasks create`/`update`); `src/cli/settings.ts` re-exports the settings
  persistence helpers from `src/storage/settings.ts`; `watch.ts`, `marbles watch`,
  which waits out a run still in its queue before it follows the run's output;
  `format/{status,tasks,resources}.ts` for formatting; and `resource-runner.ts`,
  the workspace-scoped resource listing and get helpers), `src/tui/` (the OpenTUI dashboard and
  interactive status UI, lazy-imported by `src/cli/` only on a TTY:
  `interactive.ts` and `app.tsx`, the dashboard and its renderer; `views/`,
  the screens; `state/`, their models, reducers and hooks; `hooks/`, the shared
  React hooks; `theme.ts`, theme-to-palette resolution; `wizard-host.ts`, the
  Wizard's effects over the current workspace connection; `setup-host.ts`,
  the setup hub, first-run handoff and the Wizard's setup access; and
  `views/status.ts`), `src/components/`, `src/mcp/`. The dashboard is a
  client of the process.
  `src/wizard/` is the Marbles Wizard: `context.ts` (`WizardContext`, what it
  is asked about), `diagnose.ts` (a pure `WizardReport` of observed facts,
  inferences and proposals, with no `node:*` imports, enforced by
  `test/wizard-governance.test.ts`), `proposals.ts` (`WizardEffects` and the
  approval each changing proposal needs before it runs), `onboarding.ts`,
  `runs.ts`, `errors.ts`, `redact.ts`, `assistant.ts` (a read-only agent
  asked through the connection's dispatch) and `bundled-knowledge.ts`.
  `src/knowledge/` reads the `llms.txt`, skill and references the build
  bundles into the package (`resolvePackageRoot`, `getBundledVersion`,
  `resolveBundledSkillDir`, `llmsPath`, `skillPath`, `readLlmsIndex`,
  `readSkill`, `listDocs`, `readDoc`); `marbles docs`, `marbles skill`, the
  skill installer in `src/setup/skills.ts` and the Wizard read through it.
  During `build`, `scripts/prepare-distribution.ts` copies the hand-curated
  `skills/marbles/` (`SKILL.md`, `references/api.md`, `references/patterns.md`)
  into the package, stamps the package version into `SKILL.md`, and writes
  `llms.txt`.
  `src/mcp/stdio.ts` is the `marbles mcp` server, which `cli.ts` loads
  only when that command runs. `src/mcp/relay.ts` runs it in a child
  process whose stdout is the relay's stderr. Protocol frames go out on
  descriptor 3, which the relay copies to its own stdout, so nothing
  printed to stdout reaches the protocol. The relay copies its stdin to
  the server's. Descriptor 4 is a pipe the relay holds; it ends when the
  relay exits, and the server shuts down. The server exits when its
  shutdown deadline passes. The relay kills a server that outlives a later
  one, counted from a signal it passes on or the end of stdin. `src/mcp/stdio.ts`
  connects to the daemon with `start: false` via `process/client.ts` (never
  starts the daemon, never attaches workspaces, and never opens SQLite
  directly), while `src/mcp/server.ts`, `src/mcp/resources.ts`, and
  `src/mcp/resource-specs.ts` remain browser-portable with zero `node:*`
  imports.

`src/paths.ts` is the single centralized, configurable paths module
(`PathOverrides`, `LayoutOptions`, `layout()`, `databasePath`, `settingsPath`,
`artifactBlobsPath`, `defaultWorkspacesDir`, `resolveMarblesDir`, etc.) that
decides where things live under the base directory (`$FOUNDRY_ROOT`, else
`~/.foundry`): the Marbles directory (`marblesDir`, overridable via
`MARBLES_DIR`) holding `marbles.db`, `marbles.sock`, `process.json`,
`daemon.log`, `settings.json`, `locks/`, `output/<runId>.jsonl`, and
`accounts/`; the workspaces directory (`workspacesDir`, overridable via
`FOUNDRY_WORKSPACES_DIR`) holding per-workspace `worktrees/` and `cow-mounts/`;
the top-level artifact store (`artifacts`, overridable via
`FOUNDRY_ARTIFACTS_DIR`) with `<scope>/blobs/`; and crash-recovery spawn records
(`spawned`, overridable via `FOUNDRY_PROCESSES_DIR`). Nothing moves on its own;
the daemon hands its generations the base directory in `FOUNDRY_ROOT`. The
README lists the final layout on disk. `src/model/` holds the plain data
types the tiers share (snapshots, the `WorkspaceConnection`, run status,
task commands). `model/errors.ts` defines `RunNotFoundError` (former
`NotHostedError`, `NotReadyError`, and `RecordsHeldError` were replaced by
typed `DaemonCommandError` codes in `process/contract.ts`).

The `@foundry.sh/marbles` surface is what authoring modules depend on; new
portable engine API goes on `@foundry.sh/marbles/lib`, not there, and new
Node-facing API goes on `@foundry.sh/marbles/sdk`. Those entries export
`Engine`, `Marbles`, types, a few constants, and the package classes the
constructor's instances are built from; do not add loose functions to them.
Public entries (matching `package.json` `exports`):

- `@foundry.sh/marbles` (`src/authoring/index.ts`, portable)
- `@foundry.sh/marbles/lib` (`src/entries/lib.ts`, portable `platform: "neutral"`
  entry re-exporting `src/lib/index.ts` — portable `Engine`, `Memory*` stores,
  `MemoryRunOutputSink`, `PORTABLE_OWNER_LIVENESS` — alongside `Catalog`,
  `collectCatalog`, `defineWorkspace`, and `moduleSource`)
- `@foundry.sh/marbles/sdk` (`src/entries/sdk.ts`, the Node entry for backends:
  the `Marbles` class in `src/sdk/marbles.ts`, built over `createEngine`, whose
  external mode sets the engine's `ignoreWorkflowRetry`, and `sqliteStore` in
  `src/sdk/store.ts`; new Node-facing API goes here)
- `@foundry.sh/marbles/providers` (`src/authoring/providers.ts`:
  `defineProvider` and the provider types, portable)
- `@foundry.sh/marbles/providers/<id>` (`src/providers/<id>.ts`, one provider
  value each for `antigravity`, `claude-code`, `codex`, `cursor`, `gateway`,
  `hermes`, `opencode`, `pi`, and `vercel`; `DEFAULT_PROVIDERS` in
  `src/providers/defaults.ts` includes `claude-code`, `codex`, `pi`,
  `antigravity`, `hermes`, `cursor`, and `opencode`)

Internal build entries (`dist/cli.js`, `dist/daemon.js`, `dist/generation.js`,
and `dist/workers/cursor.js`) and `src/entries/engine.ts` are never public
imports.

The default authoring folder is `.foundry/marbles`; leading-underscore files
and directories are excluded from discovery but can be imported, and the
source watcher digests them too. The workspace root stays above `.foundry`.

Control Room is the sole dashboard shell (`tui/views/dashboard.tsx`,
`tui/views/control-room.tsx`, `tui/views/workflow.tsx`), with five
destinations: Dashboard, Runs, Library, Usage and Diagnostics.
`tui/views/guided-dashboard.tsx` lays the Wizard overlay over it and holds
the dashboard's keys while the overlay is open. Keys, footer hints,
and keyboard help come from modular command tables in `tui/state/commands/`
(`drawer.ts`, `feed.ts`, `navigation.ts`, `room.ts`, `run.ts`, `types.ts`)
composed by `tui/state/dashboard-commands.ts`, and state changes in a pure
reducer (`tui/state/dashboard-state.ts`, delegating Control Room events to
`tui/state/control-room/reducer.ts`). `src/components/` is presentational:
props and callbacks in, rendering out. It imports React, `@opentui/*`, other
components, and types from `model/` (from `lib/` only where `model/` has none),
and nothing from `cli/` or `tui/`; `test/components-imports.test.ts` holds it
there. Lookups, filtering, selection, statistics, eligibility, inventory
loading, and usage formatting live in `tui/` (`tui/client-inventory.ts`,
`tui/state/control-room/{attention,pages,model,reducer,rows,search,summary,inventory,navigation,workflow,use-activity}.ts`,
`tui/state/wizard.ts` (what opens the Wizard, resolved to a `WizardContext`),
`tui/state/dashboard-rows.ts`, `tui/state/dashboard-metrics.ts`,
`tui/state/dashboard-views.ts`, `tui/state/feed-model.ts`,
`tui/state/feed-answer.ts`, `tui/state/inspector.ts`,
`tui/hooks/use-run-stream.ts`, and `tui/theme.ts`), handing components ready
models and building only what is mounted. `src/components/ui/` holds primitives;
`src/components/blocks/` holds domain components, including `control-room/`
(`activity.tsx`, `list.tsx`, `ribbon.tsx`, `section.tsx`, `shell.tsx`,
`summary.tsx`) and `workflow/` (`message.tsx`, `run-map.tsx`, `step.tsx`);
`src/components/layouts/` holds chrome (`dashboard.tsx`, `control-room.tsx`,
`catalog.tsx`, `feed.tsx`, `setup-flow.tsx`, `splash.tsx`): each layout
arranges `ReactNode` regions and owns its breakpoints, and views call the pure
layout helpers beside them (`dashboardMain` in `layouts/dashboard.tsx` and
`roomLayout` in `layouts/control-room.tsx`). `ui/` imports neither blocks nor
layouts, and blocks import no layouts; the import test holds that too. Views in
`tui/views/` place the models `tui/state/` builds into those regions.

Source files configure pools with `export default defineConfig({ pools: { review: 2 }, pool: "review" })`.
Pool limits are positive integers or `Infinity`. Hosted and script engines use
limit 4 in `default`; raw engines use 1. Awaiting a launched run holds the
caller's place; use `run.invoke(...)` inline or separate pools.

The Drizzle stores in `src/database/` are import-portable over `StoreDatabase`.
They and their transitive imports use no Node built-ins or `@libsql/client`.
Local disk reads, database opening, and host locks live in `database/open.ts`.
Local callers supply workspace acceptance, Node owner liveness, and the run
cause resolver. `DatabaseDeliveryStore` runs only single conditional statements
and atomic `db.batch([...])` batches with no interactive transactions; other
database stores in `src/database/` still use asynchronous interactive
transactions where required by their package stores.

# Prompts

- `@foundry.sh/marbles` (`src/authoring/index.ts`) exports only `prompt`,
  `PromptError`, and `type Prompt` from `@foundry/prompts` (`PromptError` is
  also re-exported from `@foundry.sh/marbles/lib`). Do **not**
  re-export `ref`, `assemble`, `PromptSource`, `PromptNames`, `Dialect`, or
  other host/compiler primitives on the authoring surface—authors write bare
  ``prompt`...` `` templates (Foundry dialect, recognized inline by
  `@foundry/linting` and `tooling/vscode-extension`) and Marbles compiles them
  for whichever harness executes the turn.
- Workspace prompt scoping is strictly internal to Marbles (no consumer-facing
  scoping API). `host/prompt-sources.ts` (`workspacePromptSources`) discovers
  workspace/home skills, live file existence at the active session `cwd`
  (including worktrees and `{ cwd }` overrides; skipped for sandbox sessions),
  file-based agents (`.agents/agents`, `.claude/agents`), `.mcp.json`,
  `.claude/commands`, and `.codex/prompts` / `.pi/prompts`, and is injected
  into `EngineOptions.promptSources` so `src/lib/` stays Web-standard.
- `AgentsManager` (`lib/managers/agents.ts`) combines session-level sources
  with `promptSources`: explicit `agent({ skills })` overrides workspace skill
  discovery (including `skills.none()`), while `Catalog` agents and connected
  `mcp` clients union with workspace-discovered agents and `.mcp.json`.
