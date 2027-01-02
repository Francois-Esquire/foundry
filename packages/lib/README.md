# @foundry/lib

Import shared helpers directly from their owning module:

- `@foundry/lib/abort`: `withAbort`, which settles a pending promise early when an `AbortSignal` aborts, with the signal reason or a supplied one.
- `@foundry/lib/async-scope`: conditional `AsyncScope<T>` primitive (`"node"` / `"bun"` → `AsyncLocalStorage`, `"default"` → pass-through) for best-effort diagnostics and guards.
- `@foundry/lib/digest`: SHA-256 hex digests of text or bytes and canonical JSON digests.
- `@foundry/lib/emitter`: portable Web-standard `TypedEmitter` with Node `EventEmitter` semantics (recursive `once` safety, receiver `this` binding, LIFO removal, unhandled `"error"` throw).
- `@foundry/lib/encoding`: Base64 conversion, strict UTF-8 decoding, and NUL-aware text detection.
- `@foundry/lib/errors`: `defineDomainErrors` factory for standard domain error subclasses (`BaseError`, `NotFoundError`, `ConflictError`, `RevisionConflictError`, `ValidationError`, `StateError`) over `@foundry/core/errors`.
- `@foundry/lib/exactly`: `Exactly<Output, T>` compile-time type equality helper.
- `@foundry/lib/file-classification`: filename classification, `FileClassification`, `FileKind`, `FILE_KINDS`, and `CLASSIFICATION_VERSION`.
- `@foundry/lib/glob`: POSIX glob matching with `*`, `**`, `?`, and brace alternatives.
- `@foundry/lib/id`: time-ordered hex identifier generator (`generateId` with optional prefix, clock, and random source).
- `@foundry/lib/instance-identity`: pure instance identity types and lifecycle helpers.
- `@foundry/lib/json`: the `JsonValue` type and canonical JSON serialization.
- `@foundry/lib/keyed-queue`: `KeyedQueue<Key>` for per-key async serialization with `AbortSignal` support and `idle()`.
- `@foundry/lib/mime`: shared MIME constants and text MIME detection.
- `@foundry/lib/network`: DNS hostname and port validation constants (`DNS_HOST_NAME_PATTERN`, `DNS_HOST_NAME_MAX_LENGTH`, `PORT_MIN`, `PORT_MAX`, `DESTINATION_PORTS_MAX`).
- `@foundry/lib/node/*`: Node/Bun-only filesystem, safe handle I/O, watching, locking, and process-tracking helpers (`atomic-file`, `file-lock`, `file-watch`, `orphans`, `process-identity`, `safe-fs`, `spawn-record`).
- `@foundry/lib/ordering`: locale-independent string-key comparators.
- `@foundry/lib/pagination`: page limits, page construction, and complete traversal through `collectPages`.
- `@foundry/lib/patch`: `mergeMetadata`, `cloneMetadataPatch`, and `applyNullablePatch` for plain-JSON metadata and nullable field patches.
- `@foundry/lib/paths`: storage spelling, filesystem paths, and resource URIs. Bind a URI scheme once with `resourcePaths(scheme)`.
- `@foundry/lib/plain-json`: `plainJson`, `isPlainObject`, `ownedEvents`, and `ownedWrite` for strict plain-JSON validation and detached write copies.
- `@foundry/lib/process-identity`: pure process identity types, parsers, comparators, `portableProcess`, and `neverGone`. OS/Node queries (`thisProcess`, `isGone`, `nodeStartedAt`, `processAlive`, `lookProcesses`, `groupMembers`) live under `@foundry/lib/node/process-identity`.
- `@foundry/lib/revision`: monotonic `Revision` numbers (`INITIAL_REVISION`, `isRevision`, `assertRevision`, `nextRevision`) and optimistic concurrency guards (`assertExpectedRevision`, `checkExpectedRevisions`).
- `@foundry/lib/sqlite`: shared Drizzle SQLite database/transaction types, value-storability guards, batching, upsert helpers, and record fault errors.
- `@foundry/lib/testing`: Vitest helpers from `src/test/helpers/`. `createTables` materializes Drizzle SQLite tables and `libsqlDatabases` opens, reopens, and cleans up libSQL test databases; `execInAnotherProcess` runs SQL against a database file from another process; `startScript` runs a child script and reads its output; `anotherStart`, `exitedPid`, `lockedBy`, `pidWritten`, `stopLeftover`, and `signalOwn` build process-identity and lock-file fixtures. Requires the `@libsql/client`, `drizzle-orm`, and `vitest` dev dependencies in the consuming package.
- `@foundry/lib/time`: epoch-millisecond `Timestamp` and `Clock` types (`systemClock`, `isTimestamp`, `assertTimestamp`, `toTimestamp`, `toIsoString`, `toDate`).
- `@foundry/lib/turns`: `Turns` single-lane async queue and `ReentrantCallError`, with best-effort reentrancy detection via `@foundry/lib/async-scope`.

The portable top-level modules have no third-party dependencies or filesystem I/O. `./sqlite` requires the optional `drizzle-orm` peer dependency, `./node/*` performs OS, filesystem, and process I/O, and `./testing` requires `@libsql/client`, `drizzle-orm`, and `vitest` in the consuming package. Storage contracts and structural validation live in `@foundry/core/storage`.

Tests live in `src/test/`, with reusable fixtures in `src/test/helpers/`.
Run `bun run --cwd packages/lib test`, `typecheck`, or `build` from the repo root.
Run lint and formatting checks through the root `lint` and `format` commands.
The build emits declarations; runtime exports resolve to TypeScript source.

## Entry points

Every public subpath is declared explicitly in `package.json` `exports` (no
`./*` wildcards). Pure Web-standard helpers live at top-level subpaths;
Node/Bun-only adapters live under `./node/*`; `@foundry/lib/async-scope` uses
conditional `"node"` / `"bun"` vs. `"default"` exports. Types resolve from
`dist/`, not `src/`. Rebuild this package before a consumer typechecks against
a changed public API.

## SQLite and libSQL store notes

All Foundry domain SQLite stores (`SqliteSessionStore`, `SqliteArtifactStore`,
`SqliteModuleStore`, `SqliteContainerStore`, `SqliteWorkspaceStore`, and the
rest) share these concurrency, driver, and storability contracts over
`@foundry/lib/sqlite` and `@foundry/lib/turns`:

- **Concurrency & `BEGIN IMMEDIATE`.** Each store serializes its own calls in
  process through `Turns` (`@foundry/lib/turns`), so calls made while a
  `transaction(work)` runs wait their turn. Across connections, Drizzle's
  libSQL driver begins every transaction with `BEGIN IMMEDIATE` (and offers no
  deferred read-only transaction through the database type the stores accept),
  taking SQLite's write lock at the first statement. Writes from another
  process wait out their busy timeout or fail with `SQLITE_BUSY` and never
  interleave between a transaction's reads and its commit.
- **Host serialization requirement.** A store's `Turns` queue covers only its
  own instance. Within one process, the host must serialize writes per database
  file across every client and store sharing it (including per-scope stores). A
  second libSQL client in the same process waits out its busy timeout
  synchronously, blocking the thread the first client needs to commit until it
  fails with `SQLITE_BUSY` (and on `:memory:` databases it opens a separate,
  empty database). Do not open the same file concurrently with a second SQLite
  library (`bun:sqlite` or `node:sqlite` beside libSQL), since SQLite's file
  locks are per-process and the two libraries do not see each other's locks.
  Connection settings such as WAL mode and busy timeout are owned by the host.
- **`@libsql/client` `0.18.0` `SQLITE_BUSY` defect.** When a client's `BEGIN`
  fails with `SQLITE_BUSY`, the failed statement remains open on that
  connection and subsequent transactions fail at `COMMIT` with `"SQL statements
  in progress"`. In rollback-journal mode the file can remain blocked even for
  a fresh client; in WAL mode only the failed client is affected and a fresh
  client works. Because a store cannot reset a client it was handed, hosts
  should enable WAL mode and replace a client after `SQLITE_BUSY`.
- **Value-storability limits.** Before executing any statement (directly or
  through a transaction view), SQLite stores reject values that SQLite/libSQL
  or JSON would not round-trip intact, throwing a `RangeError` naming the
  offending field:
  - *Plain-text columns*: `U+0000` (libSQL truncates at the first NUL) and
    ill-formed UTF-16 / lone surrogates (bound as `U+FFFD` on Node and dropped
    on Bun). Reads or deletes by such keys find nothing, and store constructors
    reject such `scope` values. JSON columns escape both, so strings inside
    JSON preserve them.
  - *Integer columns*: `NaN`, `±Infinity`, `-0`, non-numbers, or integers
    outside `±Number.MAX_SAFE_INTEGER`.
  - *JSON columns*: `NaN`, `±Infinity`, `-0`, `undefined`, array holes,
    `bigint`, functions, symbols, cycles, or non-plain objects (`Date`, `Map`,
    class instances).
- **Batching & `Turns` reentrancy.** Multi-row commits are batched under
  SQLite's bound-parameter limit (`SQLITE_MAX_PARAMETERS`, `32,766`) within one
  transaction. Calling an outer store from inside its own `transaction(work)` or
  `onCommit` hook rejects immediately with `ReentrantCallError`
  (`@foundry/lib/turns`), directing the caller to use the transaction view or
  hook `transaction` instead. Reentrancy detection uses
  `@foundry/lib/async-scope` (`AsyncLocalStorage` on Node/Bun; a no-op
  pass-through on Web-standard runtimes), which catches direct ancestry
  re-entry on Node/Bun but cannot detect wait cycles across two stores or
  continuations registered outside the transaction.
