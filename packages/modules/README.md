# `@foundry/modules`

`@foundry/modules` defines the Artifact-backed Module domain and the contracts used to
package, install, and connect Module programs to host capabilities. The package includes
the registry of Module records over an in-memory or SQLite store, project management,
source capture, container orchestration, and Program supervision. Hosts pass configured
Artifacts, registry, container registry, transport, and capability providers. Compilation and agent
execution are separate.

- [Glossary](GLOSSARY.md) defines Module language and its boundaries.
- [Architecture](ARCHITECTURE.md) explains the model, ownership, flows, and safe change.

## Resolve a version

A Module has stable identity separate from its backing Artifact. A version is a frozen,
SemVer-tagged Content of that Artifact; nothing else persists it.

```ts
import type { ArtifactSubstrate, ContentId } from "@foundry/artifacts";
import {
  createModuleVersions,
  type ModuleId,
  type Modules,
} from "@foundry/modules";

export async function loadVersion(
  artifacts: ArtifactSubstrate,
  store: Modules,
  moduleId: ModuleId,
  contentId: ContentId,
) {
  const versions = createModuleVersions({ artifacts, store });
  return versions.get({ moduleId, contentId });
}
```

`get` returns `null` when the Module or Content does not exist and throws
`ModuleManifestValidationError` for mutable Content, missing or invalid SemVer tags,
Content of another Artifact, a missing or invalid Manifest, Manifest paths absent from
the Content Tree, and runnable `outputs/` entries that are not files or directories.
`list` returns the valid versions in Content id order.

The Manifest comes from `source/foundry.module.json` inside the Content. A Content that
cannot supply it keeps a retained manifest in the registry: an output-only import, or a
legacy version whose stored manifest differs from its embedded source. A retained
manifest outranks the embedded one, and frozen bytes are never rewritten.
`pruneRetainedManifests` drops only rows the Content reproduces.

Two Manifest formats parse: `foundry.module/1` keeps its original fields and semantics,
and the strict `foundry.module-manifest/1` adds `resources` (minimum `memoryBytes`,
`cpus`, and a `storageBytes` hard limit no current runtime enforces), a `network`
destination request (granting nothing), `persistence.files` (`none` or `installation`,
which `data` requires), `settings` requests/defaults by dot-notation key, and `editors`
naming existing Views. Neither format takes a `$schema` member. Any other format is
refused with a message naming both. `parseModuleManifest` is authoritative; the committed
`schema/foundry.module.schema.json` (`bun run emit-manifest-schema`) is editor assistance
for `foundry.module.json` only. Embedded and retained Manifests agree when their canonical
parsed values do.

`resolveModuleSettings` (`settings.ts`) combines host defaults and ceilings, the Manifest's
requests and defaults, and user values into effective settings; an unmet minimum is a
problem, never a smaller allocation. Network, broader Artifact access and host operations
are Grants, never settings.

## Work with installations

An Installation selects one version by `contentId`. The registry refuses a version whose
Artifact is not its Module's, and, given `artifactOfContent` (see [Storage](#storage)),
one whose Content does not exist or belongs to another Artifact. It starts `idle`, not
enabled, with generation `0`. `enabled` records whether the user wants it to run;
`status` records what its runtime is doing. Starts, stops, take-overs, and version
selection increment the generation; settlement, attach, and lease renewal keep it.
Every change to an existing Installation presents the generation it observed, so stale
callers receive `ModuleStoreConflictError` instead of overwriting newer state. A
command from a status the lifecycle does not allow fails the same way; see the
transition table in [Architecture](ARCHITECTURE.md#installation-lifecycle).

`containerId` starts `null` and identifies the installation's registry container.
`setInstallationContainerId` checks the generation without incrementing it.

Failed starts, failed Programs, and starts a dead host interrupted increment
`startAttempts`. A user start or a version change resets the counter. Once it reaches
`MAX_START_ATTEMPTS`, the next teardown of an enabled Installation settles `failed`, and
only a user start or a version selection moves it again.

Capability requests in a Manifest are not authority. `preflightModuleActivation`
reports runtime and resource requirements the host cannot meet and requested
capabilities it does not provide or whose constraints its provider denies; a required
one blocks the start, an optional one does not. A required, available capability
without a matching Grant also blocks (`ungranted-capability`). It separately returns
capabilities that still need Grants, matched by the digest each provider resolves from
the raw requested constraints, the same digest invocation admission compares. The
registry keeps the exact approved Grant set for each Installation.

`@foundry/modules` lists what a version asks for and matches Grants:
`moduleAccessRequests` (each capability request with its availability and
provider-resolved digest, plus the strict Manifest's network request), `isGranted`,
and `carriedGrants` (Grants whose capability, version and digest survive a version
change). A network Grant is `NETWORK_GRANT` (`network`, version 1) with the digest
of the normalized destinations. `approvedNetworkDestinations` returns those
destinations only when the Installation holds a matching Grant. The container
runtime then starts the Program with that sandbox allowlist; otherwise network
stays disabled.

`createModuleAccess` from `@foundry/modules` changes Grants. `approve` takes
an existing Installation and refuses a capability its Version does not request, one
the host cannot provide, or an Installation whose generation or selected Content
moved since the caller read it. `revoke` refuses a Grant that is not held and, once
the revoke commits, cancels its active Invocations through the injected
`invocations.revoke`. A running Program's network destinations are its sandbox
allowlist, read when it starts, so revoking a network Grant takes effect for them
only once the Program restarts. `carryOver` keeps the Grants a new Version's requests still
match and revokes the rest. How approval is asked for, and which Installation a host
creates for it, stay with the host; `ensureInstallation` creates a
host-named Installation (for example one per Module) when it is absent.

## Import entry points

The package publishes explicit canonical subpaths with no wildcards. The `.` root and
`./store/memory` are 100% Web-standard (zero `node:*` imports or unguarded runtime globals):

| Entry point                       | Use                                                                                                                                                                   |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@foundry/modules`                | Core `Modules` domain, Manifest and its JSON Schema, settings, Grant matching and access, versions, errors, schemas, preflight, packages, projects, build audit, proposals, management, and portable source capture |
| `@foundry/modules/store`          | `ModuleStore` port interface and query/write contracts                                                                                                                |
| `@foundry/modules/store/memory`   | Default Web-standard `MemoryModuleStore` adapter                                                                                                                      |
| `@foundry/modules/store/sqlite`   | `SqliteModuleStore` adapter over Drizzle/libSQL                                                                                                                       |
| `@foundry/modules/store/tables`   | Drizzle schema table definitions for host migrations                                                                                                                  |
| `@foundry/modules/gateway`        | Host Gateway, protocol types, capability catalog, runtime dispatcher, and generated Program client                                                                    |
| `@foundry/modules/platform`       | `createModulePlatform`, container acquisition, Program supervision, cleanup, recovery, on-demand activation, and portable filesystem contracts                        |
| `@foundry/modules/node`           | `createNodeModulePlatform`, disk source capture, digest-named and selected checkouts, Installation files and backup, and recovery observation                         |
| `@foundry/modules/sdk`            | Emitted `@foundry/module-sdk` pack builder                                                                                                                            |
| `@foundry/modules/template`       | Compose a Module workspace from a `ModuleBase` and upgrade composed workspaces                                                                                        |
| `@foundry/modules/testing`        | Test helpers, including the shared `ModuleStore` conformance suite to run against a store                                                                             |

The package has no sandbox backend or network provider; the host supplies the runtime
and provider implementations. See [Storage](#storage) for where Module records live.

## Storage

`Modules` from `@foundry/modules` holds every rule of the Module
records: one Module per Artifact and one Artifact per Module, retained manifests owned
by the Module that retained them, unique Installation ids, an Installation selecting a
version of a registered Module, the generation compare-and-set, status and start-budget
transitions, one Grant per capability, and the refusal to delete a Module an
Installation still selects. Each command reads the fields it takes from its input once,
by name, wherever they live (an own property or a getter on a prototype, so a class
instance is honoured), copies them before its first await, and then runs one
read-modify-write ending in one `commit` to its `ModuleStore`, inside the store's
`transaction` when it has one. A retained manifest must be plain JSON data, copied in
one pass that reads each of its properties once. Lists come
back in id order (UTF-16 code units), paged by id; the registry reads every matching
record and sorts it, which suits a local library.

`new Modules({ store, artifactOfContent })`: `artifactOfContent(contentId)`
answers which Artifact a Content belongs to, or `null` when there is none, as
`async (id) => (await artifacts.getContent(id))?.artifactId ?? null` does. With it, an
Installation can be created at, or moved to, only a version whose Content exists and
belongs to the version's Artifact. Without it, the registry checks only that the
version's Module is registered on the version's Artifact: a made-up Content id on that
Artifact is accepted, and that the Content exists is the caller's to have checked
(`createModuleVersions` resolves every version it returns so). A host that has its
Artifacts at hand passes it.

`registry.durability` is its store's (`"commit"` unless the store says otherwise). A
store's `durability` says when a commit that resolved is there for good: `"commit"` at
once, `"host"` only once a transaction the store does not own commits. A transaction's
view is `"host"`, and so is the registry a transaction hands its work, and a
`SqliteModuleStore` over a Drizzle transaction the host began (which refuses
`durability: "commit"`). `createModuleAccess` refuses a `"host"` registry, because it
cancels Invocations once a revoke commits and a rollback could then restore the Grant.

`ModuleStore` from `@foundry/modules/store` is the seam: reads plus one atomic
`commit(write)` and an optional `transaction(work)`. It enforces nothing. A write puts
and deletes Modules, retained manifests (`StoredManifest`) and Installations with their
whole Grant set (`StoredInstallation`), deletes before puts; the record schemas are in
`@foundry/modules`. A store takes a write by reading each property the write
names once, by name, when `commit` is called, captures each record field by field into
plain objects, and copies the capture; both stores share that capture
(`store/captured`). It refuses, with a `TypeError` naming the property and before
anything is written, a list that is not an array, a delete key that is not text, a
record that is not plain data (made by `{}` or `Object.create(null)`, every own
property enumerable), a field of the wrong type, and a manifest that is not plain JSON
data. A manifest is copied in the same pass that checks it, reading each
property once, so a getter is called once and the store keeps what it returned. A
commit lands whole or not at all: the memory store applies each write to a copy of its
tables and swaps the copy in only once the whole write applied. Reads return
detached copies, list in the order records were first put (a record put again keeps its
place), filter by exact values and page by an opaque cursor. A position is never handed
out twice in a scope, so a cursor stays valid however many records are deleted around
it. `MemoryModuleStore` from `@foundry/modules/store/memory` is the default:

```ts
import { Modules } from "@foundry/modules";
import { SqliteModuleStore } from "@foundry/modules/store/sqlite";

const modules = new Modules({
  store: new SqliteModuleStore({
    database, // a drizzle-orm/libsql database, or a transaction on one
    scope: workspaceId,
    // Optional: runs in the commit's transaction, after the store's statements.
    onCommit: async (transaction, write) => {
      await transaction.insert(changes).values({ write });
    },
  }),
});
```

`@foundry/modules/store/tables` exports the Drizzle tables for the host's migrations:
`modules`, `module_manifests`, `module_installations` and `module_positions`. Each of the
first three holds its record field for field, plus `scope` (an opaque partition key,
first in every key and index) and `position` (put order). `module_positions` holds one
counter per scope, the position the scope's next new row of any table takes; it only
grows, across connections and reopening. A scope that has rows but no counter row yet
(rows written before there was one) starts past its highest position on its first
commit that puts or deletes anything, a delete-only commit included. Timestamps
(`createdAt`, `updatedAt`, `leaseExpiresAt`) are integer epoch milliseconds
(`number`). The package ships no migrations.

Each `commit` is one database transaction, and a throwing `onCommit` rolls it back.
`onCommit` receives the store's own copy of the write, taken when `commit` was called:
every record put, whole, and every key deleted. It cannot see which put filed a new
record and which replaced one, what a replaced or deleted record held (the store has
already written when the hook runs), or which registry command made the write: a write
carries no event.

A store offers `transaction(work)`, and both stores here do: the registry then runs each
command, and each read of several store reads, as `work(view)`, and the store lets no
other write land in between, from any registry over it. A throw from `work` leaves
nothing it committed through `view`. `registry.transaction(work)` hands `work` a
registry bound to one such transaction, so several commands land together or not at
all, and `effects`: `effects.afterCommit(effect)` runs `effect` once the transaction has
committed, never if it rolls back, and every effect runs though one throws (the call then
rejects with that error, or an aggregate of them). Transactions do not nest:
`transaction` on the registry `work` was handed rejects at once with a
`ReentrantCallError`. Over a store without `transaction`, `work` runs alone among the
registry's commands, each command lands as it commits and stays if `work` throws, and so
its effects run either way. On SQLite the transaction begins `BEGIN IMMEDIATE` (Drizzle's libSQL driver begins
every transaction so), so it holds the write lock from its first statement and a write
from another connection waits for that connection's busy timeout or fails with
`SQLITE_BUSY`; it never lands in between.

Each store and each registry takes one call at a time, so a call to it from inside its
own transaction's `work` (or from `onCommit`) could only wait for itself. It is refused
at once with a `ReentrantCallError` from `@foundry/lib/turns` that says to use the view,
the registry passed to `work`, or the transaction passed to `onCommit`. A caller that is
merely concurrent still waits its turn. The two are told apart by asynchronous context
(`AsyncLocalStorage`), which detects re-entry by ancestry, not wait cycles: a
transaction that awaits a continuation registered outside it, which then calls the
outer store, still deadlocks, as do two stores each taken inside the other's work.

Host requirement: the store's queue covers only its own instance. Within one process,
the host must serialize writes per database file across every client and store on it.
A second libSQL client in the same process does not wait usefully: libSQL waits out its
busy timeout synchronously, holding up the thread the first client needs to commit, so
it blocks for the whole timeout and then fails with `SQLITE_BUSY`. Do not open the same
file with a second SQLite library in the process either. Connection settings such as
WAL and the busy timeout are the host's.

A defect of `@libsql/client` 0.18.0, which the store cannot work around: a client whose
`BEGIN` fails with `SQLITE_BUSY` keeps the failed statement open, and its next
transaction fails at `COMMIT` with "SQL statements in progress". In rollback-journal
mode the file can stay blocked even for a fresh client. The store cannot reset a client
it was handed, so a host should use WAL mode and replace its client after a
`SQLITE_BUSY`.

A storage limit of the SQLite store, not a rule of the package: SQLite does not give
back every value as it was bound. So `commit` refuses, before writing anything and
through a transaction's view as well, a write that puts any of these, with a
`RangeError` naming the field (such as `putInstallations[0].installation.containerId`):

- U+0000 or text that is not well-formed UTF-16 in a plain text column (an id, a
  Content or Artifact id, a container id, a status). libSQL cuts text at a NUL, and a
  lone surrogate is bound changed. A read, filter or delete by such a key finds
  nothing, and the constructor refuses such a `scope`. Manifests and Grants are JSON,
  which escapes both, so they keep them.
- NaN, an infinity, `-0`, a non-number, or a number beyond `Number.MAX_SAFE_INTEGER` in an integer
  column (`createdAt`, `updatedAt`, `leaseExpiresAt`, `generation`, `startAttempts`).
- In a JSON value (a manifest, a Grant): NaN, an infinity or `-0`, `undefined` as a
  property or array item, a hole, anything but a plain object or array (a `Date`, a
  `Map`), or a value that contains itself.

Best-effort reentrancy detection uses `@foundry/lib/async-scope` (backed by
`AsyncLocalStorage` on Node/Bun, and a no-op fallback in Web-standard runtimes).

## Compose a Module platform

`createModulePlatform` from `@foundry/modules/platform` composes management,
Gateway, invocation dispatch, container acquisition, supervision, and recovery. Its
`ModuleCheckouts` and `ModuleInstallationFiles` contracts require no Node imports.
`createNodeModulePlatform` from `@foundry/modules/node` supplies disk
implementations from explicit roots:

```ts
import { createNodeModulePlatform } from "@foundry/modules/node";

const platform = createNodeModulePlatform({
  artifacts,
  store,
  containers,
  transport,
  providers,
  checkoutsRoot,
  files: { root: filesRoot, snapshotDatabase },
});
```

Options contain the existing `artifacts`, `store`, `containers`,
`transport`, and `providers`; `checkoutsRoot` and
`files: { root, snapshotDatabase }` configure the Node adapters. The optional
`observeInvocation` is told of each Gateway invocation of an admitted runtime (fail-soft),
for a host's audit record. Neither composition
creates storage engines or installs a sandbox backend. Construction starts no
Program. Each `platform.programs.start` carries a `launch`: whether the Program's
private files persist (`files`) and the CPU and memory it starts with (`resources`).
The host resolves both from the Manifest and its settings. The host runs recovery
explicitly and releases Programs before shutting down its shared container registry.

`platform.modules` creates projects from supplied source, imports packages, manages
installations, and resolves declared Views as identity, path, and title. The host
supplies URLs and presentation. `platform.programs` controls Program lifetimes;
`selectVersion` requires a stopped Installation. `platform.gateway` admits connections
and `platform.invocations` handles capability dispatch and revocation. Persist Grant
changes before invoking revocation; `createModuleAccess` does both in that order.
User approval remains a host workflow.

A host that starts Programs on demand composes `createModuleInstallations` from
`@foundry/modules/platform` over the same supervisor, store, providers
and dispatcher. `selectVersion` carries Grants over before the supervisor records
the selection, inside a selected checkout's swap when the host keeps one per Module;
`start` preflights against the Grants left after selection and the host's settings
policy, throws `ModuleActivationRefusedError` with the blocking facts, and starts at
the selected generation; `stop` is the user's stop at the current generation. Each is a
separate call, so the host can run selection as its own unit of work. At boot such a
host calls `recovery.recover()` without a launch: it settles what dead hosts left and
starts nothing. A host that keeps Programs running passes a launch, and recovery also
starts every enabled `idle` Installation.
`createModuleSelectedCheckouts` from `@foundry/modules/node`
keeps one checkout per Module at a host-chosen path and implements both
`ModuleCheckouts` and the swap.

`createModuleProjects` accepts Artifacts and a registry directly when only authoring
is needed.

The Artifacts and the registry cannot share a transaction, so every operation that
writes both (project create, package import, Module delete) runs inside one registry
`transaction`, which holds its checks and both writes: nothing can claim its Module id
or its Artifact, or create an Installation, in between. Inside it the Artifact commits
first and the registry commits with the transaction, so the registry never names an
Artifact or a Content that does not exist, and repeating the same call after a failure
at any step completes it. A registry over a SQLite store therefore holds its write lock
while the Artifact step runs.

That order needs the Artifact step to commit when it returns, so each of these
operations must own its Artifact commit. Called inside a caller's Artifact transaction
(which `Artifacts.transaction` would join, committing the Artifact only with the
caller's), it is refused before anything is written, Installations included, with a
`ModuleCrossStoreError`. The manager offers no way to ask whether a transaction is open,
so the operation asks by effect: it runs an empty Artifact transaction whose
`afterCommit` marks that it ran, which happens before the call returns only for a
transaction of its own. Against a store that writes on every commit (the JSON store),
that probe costs one more write.

- Project create: if a Module with the id is registered, it is returned as idempotent
  once its Artifact is found and is not archived; a registration naming a missing or an
  archived Artifact is refused, not repaired (unarchive the Artifact or delete the
  Module). Otherwise the Artifact is created (committed), then registered. If the
  Artifact write fails, nothing is written. If anything fails after it, the create
  reconciles: it reads the Module again, and a registration naming the new Artifact
  means the create succeeded (only its acknowledgment was lost). Only when that read
  shows positively that no registration names the new Artifact is the Artifact archived
  (best effort) and the error raised; if the read fails too, nothing is archived and the
  original error stands. Two concurrent creates of one id: the second waits for the
  first and returns it as idempotent.
- Package import: before anything lands, inside the landing's own Artifact transaction,
  ownership is checked both ways: the Module id is free or already on this Artifact, and
  the Artifact is unowned or already this Module's. A refusal rolls that transaction
  back, so a refused import leaves the Artifact exactly as it was. Then the Content
  lands, then the Module is registered (and its manifest retained). Landing is
  idempotent, so a retry after either commit fails completes the import.
- Module delete: the Installations are deleted, then, in the registry transaction, the
  Module must still be registered with no Installation, the Artifact is archived, and the
  Module is retired. An archived Artifact still exists, so whichever commit fails the
  registry names nothing missing; a retry archives again (a no-op: an archived Artifact
  keeps its `archivedAt`) and then retires the Module.

A registry a host implements itself over its Artifact store can offer
`transaction` as one Artifact transaction that its commands join, so the whole
operation commits as one there. (Works uses `SqliteModuleStore` in its SQLite
database alongside `@foundry/authorization`, migrating legacy artifact-metadata
records on startup.)

`captureModuleWorkspaceSource(filesystem, root)` from `@foundry/modules` uses
its `ModuleSourceFileSystem` interface. `@foundry/modules/node` exposes the disk
operation as `captureModuleWorkspaceSource(root)`. Capture excludes generated files, credentials,
and databases while retaining `bun.lock` and the authored SDK. Saves use a
`ModuleSourceBinding` containing Artifact ID, Content ID, and `updatedAt`. Saving frozen
source creates editable Content and removes stale outputs without rewriting the
released Content. Reads refuse corrupt blobs, unsupported entries, and invalid UTF-8.
Editor saves accept incomplete Manifest edits; creation and version resolution
validate the Manifest. `admitModuleSource` and `MODULE_SOURCE_LIMITS` from
`@foundry/modules` bound any source a host admits by file count, path length,
file length and total bytes.

`projects.publish` freezes a build's source and outputs as a tagged Version in one
write, fenced on the binding the build read: it refuses a moved binding or a used
tag with `ModuleStoreConflictError`, outputs outside `packages/*/dist/`, Manifests
selecting a capability the given catalog lacks, and requirements no host can meet.
`metadata` lands in the same write, so a host can attribute the Version.
`auditModuleBuildWorkspace` from `@foundry/modules` checks a finished build
workspace before its outputs are read: saved files unchanged, everything else
derived. `moduleSourceChanges` and `validateModuleSourceProposal` from `@foundry/modules` diff proposed source against its snapshot
and validate a proposal like saved source; the owner of that source decides
whether to apply it. Workspace upgrades remain explicit through
`upgradeModuleWorkspaceSource` in `@foundry/modules/template`.

## Compose a Module workspace

`composeModuleTemplate` in `@foundry/modules/template` builds a Module
workspace from a `ModuleBase`: an `id`, a `name`, a file tree, and optional agent
`instructions`. The base becomes `packages/app`; the composer adds the server,
database, SDK, and workspace files and records the base digest and SDK version in
`.foundry/provenance.json`. Composed and upgraded Module workspaces pin
`typescript` `7.1.0-beta` for `tsc --noEmit` typechecking, format with Prettier,
and lint with `oxlint` (`1.94.0`) via root `.oxlintrc.json` (preserving the
previous ESLint and `typescript-eslint` recommended syntax ruleset without a
TypeScript 6 parser dependency); upgrades remove unmodified legacy composer
`eslint.config.js` files and ESLint root devDependencies while preserving
authored linter configurations. When upgrading a workspace from before generation
14, migrate authored `eslint.config.*` files at the root or inside packages to a
`.oxlintrc.json` in the same directory first. Unused ESLint configs carried by
bases composed with Oxlint do not block subsequent upgrades. Added workspace
packages must also migrate their ESLint scripts.
The upgrade identifies remaining configurations or scripts and stops with an
error to avoid dropping rules or leaving commands that cannot run.
`moduleTemplateBaseIssue` applies the same rule
up front: the base needs a valid `package.json` with a non-empty `scripts.build`,
no `workspaces`, and no files under composer-owned paths. Choosing which bases
to offer is the caller's concern.

## Package and move a Module

`encodeModulePackage` writes canonical `foundry.module/3` JSON containing one Module,
its Artifact identity, frozen Content Tree and blobs, SemVer tag, Manifest, and integrity
digests. `importModulePackage` validates the complete envelope before writing. A package
whose tree embeds `source/foundry.module.json` must agree with its envelope Manifest or
the import is refused; a package with no embedded source has its envelope Manifest
retained in the registry.

Export refuses a retained legacy Manifest that disagrees with embedded source.
That version remains runnable with its approved capabilities, but cannot be moved
in this package format without resolving the disagreement.

Import creates the Module Artifact when absent, reuses an identical tagged Content
version, or explicitly revises frozen Content and freezes the successor. Ready Content
keeps its identity on replacement. Ownership is checked before anything lands, and
the Artifact commits before the registry (see "Compose a Module system" for the order
and its recovery), so a registration that fails after the Content landed leaves the
Content, and a retry registers it.

## Gateway boundary

The runtime Gateway admits an invocation only when the host-bound runtime identity still
matches the Installation's selected Content and generation, the Installation is starting or
active, the Manifest declares the alias, a provider matches its capability and mode,
input validation passes, and the resolved constraints digest matches a stored Grant.
The provider runs only after those checks.

Cancellation and disconnect abort active provider work. The host persists Grant
revocation before calling the runtime dispatcher's `revoke` operation, which aborts
matching work. Gateway failures use bounded public codes and do not expose provider
errors. Development sessions exchange capability catalogs but cannot invoke runtime
providers.

## Development

A host creates Module source directly in its Artifact. A development container
installs dependencies and captures authored files plus `bun.lock` back into Content.
Saves compare the Content ID and `updatedAt` captured when the workspace opened. Builds
consume that saved Content and refuse concurrent source changes. Editing and
building use saved Artifact source exclusively.

A host composes the Module system with its own registry, container registry, filesystem
adapters, transport, and providers. Workspace upgrades, compilation, activation
approvals, and URL projections stay in the host. The Module system can install an
imported version without a compiler, development workspace, or agent runtime.

Run checks from the repository root:

```bash
bun run --cwd=packages/modules test
bun run --cwd=packages/modules typecheck
bun run --cwd=packages/modules build
./node_modules/.bin/biome check packages/modules
```

`test` runs the unit project. The generated-workspace integration test installs,
builds, and serves a composed workspace with real processes; run it on purpose with
`FOUNDRY_RUN_GENERATED_MODULE_WORKSPACE=1 bun run --cwd=packages/modules test:integration`.

`bun run --cwd=packages/modules emit-sdk` rewrites checked-in generated SDK output in
`src/sdk/emitted.generated.ts` and `src/sdk/generator-entrypoint.generated.ts`.
Run it only when the authored SDK source or generator changes. Tests verify emitted
parity, store conformance, registry rules over every store, package integrity, Gateway admission, and the package
import boundary.

### Lifecycle policy boundary

`programs` is the low-level host lifecycle: raw `start` accepts a host-resolved
launch and enforces generation, runtime identity and cleanup, not host approval
or settings policy. `programs.activate` validates through
`platform/activation.validateModuleActivation` in the same Installation turn
before starting. `createModuleInstallations` is a convenience adapter to those
commands, with no queue of its own. Its selection supplies typed Access and
checkout services; the supervisor acquires the Installation turn before the
checkout turn, including when raw starts compete with selection.

Recovery retains the low-level automatic-start path and its attempt budget.
Its host `launch(installation)` resolver must validate policy before returning;
it can use `validateModuleActivation` for the same Grant, persistence and resource
checks as explicit activation. The library cannot choose a host's settings or
providers. Works is the only shipped host in this tree. It persists Module
registrations, retained manifests, and installations in its SQLite database
through `SqliteModuleStore` alongside `@foundry/authorization` grants and
restrictions, and uses validated activation when a View opens.

Access runs each revoke and carry-over in a registry transaction of its own and
registers each cancellation with `effects.afterCommit`, so Invocations are cancelled
only once the revoke has committed, never for a revoke that rolls back, and every
dropped Grant's are cancelled though one cancellation throws. It refuses a `"host"`
registry at construction, the registry a transaction hands its work included.
