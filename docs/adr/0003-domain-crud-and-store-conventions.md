---
status: accepted
date: 2026-11-28
---

# Domain CRUD, Store Contracts, Errors, Timestamps, and Concurrency

Foundry's domain packages (`packages/*`) grew independently across Promise/class APIs and Effect services, leading to drift in lookup names (`get`, `load*`, `find*By*`), missing-entity returns (`null`, `undefined`, `boolean`, throwing), patch/deletion semantics, timestamp types (`Date`, epoch `number`, ISO strings), optimistic concurrency (`revision`, `generation`, `updatedAt`, canonical JSON), and error hierarchies. This ADR establishes one enforceable baseline for domain packages and store ports while explicitly recording legitimate domain-specific exemptions.

## 1. Standard Read Triad (`get` / `list` / `find`)

Every domain **module** and store port separates single-entity lookup, deterministic enumeration, and search into three distinct verbs:

1. **`get(idOrSelector)` → `Promise<T | null>`**:
   - Single-entity lookup by primary ID **or** a unique selector object (for example, `get(id)`, `get({ path })`, `get({ sourceId })`, or `getContent({ artifactId, tag })`).
   - Returns `null` when the target does not exist (never `undefined` on Promise-based APIs).
   - Eliminates `load*` and scattered `find*By*` single-item lookup drift.
2. **`list(query?)` → `Promise<Page<T, Cursor>>` (or `readonly T[]` where explicitly unpaginated)**:
   - Deterministic multi-entity enumeration ("get many"), supporting structured filters, bulk lookup via `ids?: readonly Id[]`, and `@foundry/core/pagination` (`PageInput` / `Page`).
3. **`find(query)` → `Promise<FindPage<T, Cursor>>` (or `Promise<readonly SearchHit<T>[]>`):**
   - Reserved exclusively for **searchable, indexed, or semantic queries** (full-text search, trigram, embedding/vector, or hybrid search) using `@foundry/core/search` (`FindQuery`, `SearchHit<T>`, `FindPage<T, Cursor>`).
   - Never overloaded for unique secondary-key lookups (use `get(selector)` instead).
   - Store ports expose optional `find?` capability hooks so `Memory*Store`, `Sqlite*Store` (FTS5/index), and future vector/embedding backends plug in cleanly without forcing every store adapter to implement search.

## 2. Standard Write and Delete Semantics

1. **`create(input)` → `Promise<T>`**:
   - Accepts a single input object (never splitting parent or relation fields into a separate second `options` argument) and returns the created entity.
2. **`update(id, patch)` (and optional batch overload `update(entries[])`) → `Promise<T>`**:
   - Returns the updated entity.
   - Always throws a standardized `not_found` error when the target does not exist (never silently returns `null`).
3. **`delete(id)` → `Promise<void>`**:
   - Uses `delete` as the standard verb (subject to the documented domain exemptions in Section 5).
   - Returns `Promise<void>` (never `boolean` or the deleted record).
   - Always throws a standardized `not_found` error when the target does not exist.
4. **Clearing nullable fields and metadata (`@foundry/lib/patch`)**:
   - `undefined` or an omitted key **preserves** the existing value.
   - `null` **clears** nullable scalar fields (`applyNullablePatch`) and **deletes** top-level metadata keys (`mergeMetadata` with `{ k: null }`).
   - Using `null` rather than `undefined` for deletion ensures patch semantics survive JSON, CLI, MCP, and IPC wire serialization without loss. `mergeMetadata` rejects own `"__proto__"` keys, accessors (`get`/`set`), non-plain objects, cycles, and non-JSON values.

## 3. Standard Store Port Baseline

Every stateful domain store port under `./store` adheres to four rules:

1. **Single atomic `commit(write)`**:
   - All mutations pass through declarative write batches (`put*s`, `delete*s`, `events`, optimistic concurrency preconditions).
   - Store ports never declare per-entity `create*`, `update*`, or `delete*` methods.
2. **Targeted required reads (`get*` / `list*`)**:
   - Store ports expose targeted single-entity (`get*`) and collection (`list*`) reads.
   - Store ports never require a full-table `snapshot()` dump.
3. **Optional capability hooks**:
   - Stores may optionally implement `*Page?`, `count*?`, `find?`, `transaction?<T>(work: (view: Store) => Promise<T>)`, and `readonly durability?: "commit" | "host"`.
4. **Transactional outbox events**:
   - Persisted domain events travel inside `commit({ events })` so state mutations and outbox rows commit atomically.

## 4. Standardized Errors, Timestamps, and Optimistic Concurrency

### Errors (`@foundry/core/errors`, `@foundry/lib/errors`)
- All Promise-based domain errors extend `DomainError<Code>` from `@foundry/core/errors`, carrying a typed `snake_case` `.code`, optional `.details`, standard `cause`, and `toJSON()`.
- Standard error codes shared across domains are `STANDARD_ERROR_CODES = ["not_found", "conflict", "revision_conflict", "validation", "invalid_state"]`. Domains may extend this union with domain-specific `snake_case` codes (for example `"denied"`, `"pending"`, `"provider_failed"`).
- Domains use `defineDomainErrors` from `@foundry/lib/errors` or subclass `DomainError` directly so callers can handle errors via both `instanceof` and `switch (err.code)` (plus `isDomainError` / `hasErrorCode`).
- **Effect-native domains** (`@foundry/queue`, `@foundry/scheduling`) use Effect `Data.TaggedError` for typed failure channels (`_tag` discrimination in `Effect.catchTag`), mapping conceptually to the same standard categories (`*NotFoundError`, `*ConflictError`, `Stale*RevisionError`, `Invalid*Error`, `StoreError`).

### Timestamps (`@foundry/lib/time`)
- Persisted domain timestamps and injectable clocks standardize on **epoch milliseconds (`Timestamp = number`, `Clock = () => number`, `systemClock`)**.
- Conversions and validation use `@foundry/lib/time` (`isTimestamp`, `assertTimestamp`, `toTimestamp`, `toIsoString`, `toDate`).
- SQLite tables store timestamps in plain `integer` columns (epoch milliseconds) rather than ISO text strings or Drizzle `Date` wrappers.

### Optimistic Concurrency (`@foundry/lib/revision`)
- Concurrency control standardizes on **integer `revision: number`** (`Revision`, `INITIAL_REVISION = 1`, `nextRevision`) and **`expectedRevision?: number`** preconditions (`assertExpectedRevision`, `checkExpectedRevisions`), eliminating timestamp-based CAS and monotonic-clock hacks.
- Store writes accept revision preconditions (keyed map `Readonly<Record<Id, Revision | null>>` or entry list `readonly ExpectedRevisionEntry<Id>[]`) where `null` asserts non-existence and an integer asserts an exact match.

## 5. Domain Exemptions and Special Traits

The baseline optimizes for consistency, not forced uniformity where a domain has genuinely distinct semantics:

| Package | Documented Domain Traits and Exemptions |
| --- | --- |
| **`@foundry/authorization`** | Collective domain verbs (`request`, `grant`, `approve`, `deny`, `authorize`, `revoke`, `restrict`, `liftRestriction`) reflect authority lifecycle semantics rather than generic CRUD. `revoke` returns the revoked `readonly GrantId[]` (throwing `not_found` for a missing direct grant ID) and `liftRestriction` is idempotent. Live event notifications propagate via `@foundry/core/storage` `CommitEffects` / `Authorization.within(...)` rather than an outbox table in `commit`. |
| **`@foundry/workspaces`** | Live-handle lifecycle (`open`, `load`, `close`, `closeAll`, `refresh`, `save`, `createFile`) manages mounted filesystem/git handles alongside catalog CRUD (`get(selector)` returning `WorkspaceRegistration \| null` without opening, `list`, `delete`). File saves use source-level `expectedDigest` rather than record `revision`. |
| **`@foundry/sandbox`** | Live container lifecycle (`start`, `open`, `pause`, `resume`, `restart`, `stop`, `recover`, `sweep`, `shutdown`) sits alongside `get(id)` (`ContainerRow \| null`), `list(query?)`, and `delete(id)` (`Promise<void>`, throwing `not_found`). `ContainerStore` also exposes `identity()` for durable host-scoped container ownership. |
| **`@foundry/artifacts`** | Content-addressed multi-version entity: `create`, `get`, `list`, `delete` (artifacts) sit alongside versioned content operations (`getContent`, `listContents`, `write`, `revise`, `freeze`, `tag`, `select`, `fork`, `deleteContent`, `sweep`) and `revision`/`expectedRevision` CAS on `Content`. |
| **`@foundry/modules`** | Multi-entity module/installation/manifest registry (`getModule`, `getRetainedManifest`, `getGatewayContext`, `ModuleVersions.get`, `deleteModule` throwing `ModuleNotFoundError`). `Installation.generation` is a domain-specific 0-based runtime activation counter (bumped only on activation/version transitions, not container linking or status settlement) that also fences installation transitions via `expectedGeneration`. |
| **`@foundry/agents`** | Append-only session transcript lifecycle: `Sessions` exposes `createSession`, `getSession`, `updateSession`, `getMessage`, `listMessages`, `listMessagesPage`, `activeMessages`, `appendMessage`, `appendMessageIf`, `updateMessage`, and `summarize`, archiving sessions via status rather than exposing `delete`. |
| **`@foundry/scheduling`** | Effect-native service (`Context.Tag`, `Effect.Effect`, `Data.TaggedError`) with a Promise facade in `./client`. Uses `register` (upsert) and `unregister` (delete, failing with `ScheduleNotFoundError`), whole-body canonical JSON CAS (`expectedSchedules`, `expectedCursors`) for schedule/cursor transitions, and `T \| undefined` for missing reads (`get`, `cursor`, `latestOccurrence`, store `get*`) in line with Effect idioms (no `null` ambiguity inside Effect channels). |
| **`@foundry/queue`** | Effect-native service (`Context.Tag`, `Effect.Effect`, `Data.TaggedError`) with a Promise facade in `./client`. Uses `submit` (idempotent enqueue), `deleteJob` (deleting a settled job; fails with `JobNotFoundError` / `JobNotSettledError`), 0-based integer `revision` on `Run` and `Suspension`, and `T \| undefined` for missing reads (`getJob`, `getRun`, `getSuspension`). |
| **`@foundry/workflows`** | Execution DSL and runtime kernel with no store port (durability delegates to `@foundry/queue` checkpoints). Exempt from CRUD and store port rules; aligning its ISO-string telemetry/snapshot timestamps with epoch milliseconds is a separate follow-up. |
| **`@foundry/tasks`** | Materialized-path tree and dependency-graph domain with hierarchical `children`, `dependencies`, `ready`, and transactional `change` batches. **Untouched in the initial ADR-0003 rollout** due to parallel work on `refactor/tasks-update-api`; see the follow-up migration checklist below. |

### Follow-Up Migration Checklist for `@foundry/tasks`

Once `refactor/tasks-update-api` merges into `main`, bring `@foundry/tasks` onto ADR-0003 and `@foundry/lib` primitives:

1. **Single-argument `create(input)`**: Fold any 2nd `CreateOptions` argument (`parentId`, placement, etc.) into the single `CreateTaskInput` object.
2. **Standard `delete(id)`**: Replace `remove(id, token?): Promise<Task>` with `delete(id, options?): Promise<void>`, throwing `not_found` when missing (keeping tree/in-use guards).
3. **Standard Read Triad & Store Port**: Remove the required full-table `snapshot()` method from `TaskStore` in favor of targeted `get*` / `list*` / `children` / `dependenciesOf` reads (and optional `find?`), and export a `taskTables` array from `./store/tables`.
4. **Epoch Millisecond Timestamps (`@foundry/lib/time`)**: Migrate `Task.{createdAt, updatedAt, settledAt}`, `TaskEvent.at`, `TasksOptions.clock`, and SQLite `tasks` timestamp columns from ISO `text` strings to integer epoch milliseconds, removing the `#lastInstant` monotonic clock workaround.
5. **Integer Revisions (`@foundry/lib/revision`)**: Replace `expectedUpdatedAt` timestamp CAS with `Task.revision: number` (`INITIAL_REVISION`, `nextRevision`, `expectedRevision?: number`, `checkExpectedRevisions`).
6. **Metadata Patching (`@foundry/lib/patch`)**: Ensure `update` metadata patching uses `mergeMetadata` (`{ k: null }` deletes keys; `undefined` preserves).
7. **Unified Errors (`@foundry/core/errors`, `@foundry/lib/errors`)**: Rebase `TaskError` onto `DomainError<TaskErrorCode>` with typed subclasses (`TaskNotFoundError`, `TaskConflictError`, `TaskRevisionConflictError`, `TaskValidationError`, `TaskStateError`) and remove the `@foundry/tasks` exemption from `tests/domain-conventions.test.ts`.

## 6. Enforcement

Mechanical aspects of this ADR are enforced by the root `tests/` Vitest suite (`bun run test:boundaries`, part of `bun run validate`), alongside ADR-0001's checks:

- `tests/domain-conventions.test.ts` checks across `packages/*`:
  - Domain store ports (`./store`) use `commit(...)` for mutations and do not declare per-entity `create*`, `update*`, or `delete*` methods.
  - Domain store ports do not require a full-table `snapshot()` method (with a temporary documented exemption for `@foundry/tasks`).
  - Domain entry points and store ports do not expose `load*` or single-item `find*By*` lookup methods (enforcing the `get` / `list` / `find` Read Triad).
  - Domain error definitions use `DomainError` (`@foundry/core/errors` / `@foundry/lib/errors`) or Effect `Data.TaggedError`, with `snake_case` error codes (with a temporary documented exemption for `@foundry/tasks`).

## Considered Options

- **`Date` objects vs. epoch milliseconds (`number`)**: `Date` objects are mutable, lose type across JSON/IPC/SQLite boundaries, and fail plain-JSON checks; epoch milliseconds were already adopted by 5 of 9 domains and serialize identically across SQLite, JSON, browsers, and serverless runtimes.
- **`undefined` vs. `null` to delete metadata keys**: `undefined` cannot survive `JSON.stringify` over CLI/MCP/IPC/HTTP boundaries, silently turning key deletions into no-ops. Reserving `null` for clearing nullable fields and deleting top-level metadata keys makes patches wire-safe.
- **Forcing `T | null` onto Effect-native domains (`queue`, `scheduling`)**: Effect stores and services already use `T | undefined` consistently across `packages/queue`, `packages/scheduling`, `packages/workflows`, and `apps/marbles` and have no JSON-wire ambiguity inside `Effect.Effect` channels; documenting the Effect convention avoids gratuitous churn while keeping Promise-based domains 100% uniform on `T | null`.

## Consequences

- Callers across `apps/marbles`, `apps/works`, and future cloud/browser hosts rely on one predictable CRUD vocabulary, one `DomainError` shape (`instanceof` and `switch (err.code)`), one timestamp representation (`number` epoch ms), one concurrency model (`revision`), and one wire-safe patch convention (`null` clears/deletes).
- Search (`find`) is cleanly unencumbered for future SQLite FTS5, trigram, and vector/embedding indexes across every domain.
