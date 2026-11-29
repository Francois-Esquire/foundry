# Modules architecture

`@foundry/modules` owns Module-domain values and host contracts. It depends on
`@foundry/artifacts` for versioned files. Its Template role composes workspaces from a
structural `ModuleBase` it defines itself. Its platform role owns runtime
orchestration. It keeps Module records through `Modules` over a `ModuleStore`,
with an in-memory and a SQLite store; database connections, migrations and sandbox
backends remain outside the package.

Start with the [glossary](GLOSSARY.md) for exact terms and the [README](README.md) for
consumer use.

## Model

```text
Module ──backed by──> Module Artifact
  │                       │
  │                       │ owns frozen, SemVer-tagged Content = a version
  │                       v
  └──── Installation selects one by contentId
          │
          │ realized at one generation
          v
        runtime identity (host-bound)
  │                                               │
  │ Installation owns Grants                      │ connects
  v                                               v
Capability authority <────admitted by──── Module Gateway ────> Provider
```

Module and Artifact identity stay separate even though the registry enforces a one-to-one
relationship. A Module can exist before its first version. A version is not stored: it
is a frozen, SemVer-tagged Content, resolved and re-validated by `createModuleVersions`
each time it is needed. Its Manifest is the Content's own `source/foundry.module.json`,
unless the registry retains one for a Content that cannot supply it.

An Installation selects one Content and keeps whether the user enabled it, one
runtime status with its holder, lease, and runtime instance, a start-attempt counter,
generation, and nullable container ID. Linking a container checks the generation
without changing it. A runtime identity copies the selected Content and generation when
the host starts a Program. The Gateway refuses it after either changes.

## Ownership

```text
@foundry/artifacts ───> @foundry/modules <── consumers
                              │
                   contracts implemented by
                              v
              host adapters (store, transport, providers)
```

### `@foundry/modules`

The package owns:

- Module, version, Installation, Manifest, and Grant values;
- version resolution from pinned Content, including retained-manifest precedence;
- domain validation and activation preflight;
- `Modules`, which holds every rule of the Module records, and the
  `ModuleStore` seam it commits through, with in-memory and SQLite stores and the
  SQLite table definitions;
- Module Package encoding, validation, and import;
- Gateway protocol, sessions, admission, provider contracts, and client generation;
- Module workspace composition from a `ModuleBase` and composer-owned workspace
  upgrades;
- Artifact-backed project creation, source capture, admission and fenced saves,
  fenced build publication, build workspace audit, source proposal validation,
  Installation management, and declared View discovery;
- Grant approval, revocation, and carry-over across Version changes;
- container acquisition and spec refresh through injected Sandbox contracts;
- Program supervision, runtime readiness, retryable cleanup, recovery, and on-demand
  activation ordering (select, preflight, start, stop);
- Node filesystem behavior that needs no host: digest-named and selected program
  checkouts and Installation files; and
- the store conformance suite and boundary tests.

The package publishes explicit canonical subpaths with no wildcard exports: `.` is the
100% Web-standard domain root (`src/index.ts`), `./store`, `./store/memory`,
`./store/sqlite`, `./store/tables`, `./testing/store`, and `./node` follow ADR-0001, and
`./gateway`, `./platform`, `./sdk`, and `./template` expose the package roles.
Only `node/` may import `node:fs/promises`, `node:path`, `node:crypto`, and
`node:events`. SDK source is internal; Template composition injects its emitted form
into generated workspaces as local `@foundry/module-sdk`. `scripts/emit-sdk.ts` compiles
that source with `typescript` for the `emit-sdk` script and is never imported by a
runtime module.

Repo-wide boundary tests in root `tests/` enforce package tiers, export layout, Web-standard portability, Drizzle/libSQL isolation, and `@foundry/modules`'s type-only `@foundry/sandbox` seam in `platform/`.

### `@foundry/artifacts`

Artifacts owns Artifact and Content identity, Trees, blobs, freezing, tags, selection,
and file persistence contracts. Modules interprets eligible frozen Content as a version
and creates no version entity of its own.

### Template role

A `ModuleBase` is the application a workspace starts from: an `id`, a `name`, a file
tree, and optional agent `instructions`. The Template role clones the base into
`packages/app`, adds the fixed workspace structure and SDK pack, records provenance,
and repairs composer-owned files in recognized older workspaces. Which bases a host
offers, and how it describes them, is outside this package.

### Registry and stores

`Modules` holds every rule of the Module records: Module and Artifact
identity, retained-manifest ownership, Installation creation, generations,
transitions, Grant sets, and Module retirement. Each command is one read-modify-write
ending in one `commit`, inside the store's `transaction` when the store has one, so
two registries over one database never interleave. A `ModuleStore` keeps Modules,
retained manifests and Installations with their Grants, applies one write
atomically, and enforces nothing. `MemoryModuleStore` is the default;
`SqliteModuleStore` keeps the same records in the host's SQLite database, in the
tables from `store/tables`, partitioned by an opaque `scope`. `describeModuleStore`
from `testing/store` holds every store to the same behavior, and the registry's rules
run over each store in the package tests.

### Host

The host owns development integration, isolated compilation, backend and registry
setup, the database snapshot driver, transports, providers, approval workflows, URLs,
and UI. It also owns how many Installations a Module has and how they are named,
what a Program is allocated, the settings policy it starts under, the unit of work
each lifecycle step runs in, save attribution and its ordering, and where agents
run and how their proposals reach a user. It delegates source validation and persistence to Modules, and adds
workspace upgrades, activation workflows, and URL projections on top of the shared
management operations.

`createModulePlatform` composes the package's management, Gateway, dispatcher, runtime,
supervisor, and recovery from injected infrastructure. The platform role imports
Sandbox container types only, type-only and from the root `@foundry/sandbox`
entry; it neither constructs a backend nor installs one.
The host retains ownership of the shared container registry's lifetime.

`ModuleCheckouts` and `ModuleInstallationFiles` live in the portable platform role.
Node adapters implement disk permissions, immutable checkout publication, quotas,
legacy migration, and database backup. `createNodeModulePlatform` in the Node role supplies
those implementations from explicit roots and an injected snapshot driver.
Source capture uses Core filesystem types; `node/source` supplies disk reads.

## Roles

| Role     | Main responsibility                                                                                                   |
| -------- | --------------------------------------------------------------------------------------------------------------------- |
| Root     | Domain, registry, preflight, packages, project/source management, Installations, and declared Views                   |
| Storage  | Keep Module records in memory or SQLite behind one atomic `commit`                                                    |
| Gateway  | Frame sessions, publish catalogs, admit runtime calls, dispatch providers, and normalize failures                     |
| Platform | Compose injected infrastructure, acquire containers, serialize lifecycles, confirm cleanup, and recover installations |
| Node     | Fill digest-named read-only program checkouts; own Installation files, legacy move, and backup                        |
| Template | Compose a Module workspace from a `ModuleBase`, or upgrade one, without owning the base                               |
| Testing  | Verify a store's behavior against the `ModuleStore` contract                                                          |

Boundary tests hold production imports to the allowlist and prohibit retired runtime
vocabulary.

## Build flow

```text
source: pinned active Content's source/
  │ bun.lock must already be captured
  v
disposable build container (no mounts, removed afterwards)
  │ install, generate, typecheck, build
  │ reject source mutation, credentials, symlinks, or undeclared output
  v
ready Artifact Content
  │ refuse if the active Content changed; replace Tree; freeze with SemVer tag
  v
version (the frozen Content itself)
```

The compilation pipeline remains with the host, separate from Module management. The
Modules package validates the Manifest, fences publication on the source the build read
(`projects.publish`), and constructs the version. Nothing is registered: the
landed Content embeds its Manifest source.

The shared development container installs dependencies outside the observed Artifact
directory. Capture applies workspace ignore rules and excludes dependencies, credentials,
generated outputs, and databases. Saving compares the original Content ID and timestamp;
new files and `bun.lock` become Artifact source. Builds require that saved lockfile.
Editing and building use saved Artifact source exclusively.
Workspace upgrades never replace an authored application
with a new base because of the base recorded in its provenance.

### Activation on demand

```text
ensureInstallation(host-chosen id)
  │ selected Content differs?
  v
installations.selectVersion
  │ selected checkout: stage + swap outputs
  │   access.carryOver: revoke Grants whose request changed
  │   supervisor.selectVersion (generation + 1)
  │ record failed -> previous checkout restored; dropped Grants stay dropped
  v
installations.start
  │ reload Grants at the selected generation
  │ preflight (host settings policy) -> ModuleActivationRefusedError
  v
supervisor.start at that generation ... installations.stop at the current one
```

A host that keeps Programs off between uses calls `recovery.recover()` without a launch
at boot: it settles what dead hosts left and starts nothing.

## Runtime files

```text
<checkoutsRoot>/<contentDigest>/   read-only  -> /foundry/program  (cwd)
<checkoutPath(moduleId)>/          read-only  -> /foundry/program  (selected checkout)
<filesRoot>/<installationId>/      read-write -> /foundry/files
```

A selected checkout is staged beside its path, swapped in by rename before the
selection is recorded, and put back if the record fails; `ensure` re-projects it when
it no longer matches the selection. A digest-named checkout is filled beside its final
name from byte-verified blobs and published by one rename; an existing one is re-verified, and a damaged one is moved aside rather than
rewritten under a live mount. Installation files are created `0700`. A legacy live
directory moves in entry by entry before any Program opens it; an occupied destination
stops the move and both copies stay. Programs receive `FOUNDRY_FILES_PATH`, plus
`FOUNDRY_MODULE_DATA_PATH` for versions built before it.

A version change backs the database up with every writer stopped, through a
host-supplied driver that reads the WAL. A failed start closes the VM, then restores the
backup and leaves the Installation `failed`; the backup stays for the retry. A
successful start discards it before publishing `active`. An empty-baseline marker
restores the absence of a prior database. Cleanup failure blocks restoration and
another start until writers are confirmed stopped. Files other than the database
are not rolled back.

## Installation lifecycle

An Installation keeps two separate facts. `enabled` is the user's decision about whether
it should run. `status` is what its runtime is doing. Only a user start, a user stop, and
creation write `enabled`. Hosts, shutdown, crashes, and recovery never do.

| Status     | Meaning                                                         | `enabled` | Holder and lease | Runtime instance |
| ---------- | --------------------------------------------------------------- | --------- | ---------------- | ---------------- |
| `idle`     | Nothing runs and no host owns it                                | either    | none             | none             |
| `starting` | The holder is bringing a Program up                             | true      | set              | none             |
| `active`   | The holder runs the Program and holds its Gateway session       | true      | set              | set              |
| `detached` | A retained Program runs with no host attached                   | true      | none             | set              |
| `stopping` | The holder is tearing a Program, or what a dead host left, down | either    | set              | while known      |
| `failed`   | The automatic start budget is spent; nothing runs               | true      | none             | none             |

What the stored record asks for next:

- `idle` and enabled: any host may start it.
- `idle` and not enabled: nothing.
- `starting`, `active`, or `stopping` with a live holder: the holder continues.
- `starting`, `active`, or `stopping` with a dead holder: any host takes it over as
  `stopping`, tears down what is left, and settles it.
- `detached`: a host attaches it, or stops it when the user stops it.
- `failed`: nothing until a user starts it or selects a version.

### Transitions

`Modules` holds the matrix. Each command checks the status it moves from and writes
the ownership fields the target status requires. A command from any other status
fails with `ModuleStoreConflictError`, like a stale generation.

```text
command          from                              to                    generation  by
create           -                                 idle, not enabled     0           user
start (user)     idle, failed                      starting, enabled     + 1         user
start (auto)     idle and enabled                  starting              + 1         host
settle active    starting (holder)                 active                same        holder
detach           active (holder)                   detached              same        holder
attach           detached; active (dead holder)    active (claimant)     same        host
stop (user)      idle, failed                      idle, not enabled     + 1         user
stop (user)      starting, active, detached        stopping, not enabled + 1         user
stop (user)      stopping                          not enabled           + 1         user
release          starting, active, detached        stopping              + 1         host
fail             starting, active (holder)         stopping, attempt + 1 + 1         holder
take over        starting (dead holder)            stopping, attempt + 1 + 1         host
take over        active, stopping (dead holder)    stopping              + 1         host
settle stopped   stopping (holder)                 idle or failed        same        holder
renew lease      starting, active, stopping        same, new lease       same        holder
select version   idle, failed                      idle, attempts 0      + 1         user
delete           idle, failed                      -                     -           user
```

`settle stopped` ends in `failed` when the Installation is enabled and its start
attempts have reached `MAX_START_ATTEMPTS`, and in `idle` otherwise, so a teardown
finished by another host after a crash ends exactly where the original holder would
have ended it. Start attempts count failed starts, failed Programs, and starts a dead
host interrupted. A user start and a version selection reset them. A successful start
does not, so a Program that keeps failing right after it starts still exhausts its
budget. A release, shutdown, or user stop never spends an attempt.

A user stop pre-empts a live holder. The new generation fences that holder: its next
renewal or settlement conflicts, and it closes only its own connection. A user stop of
an Installation that is already `stopping` changes only `enabled` and the generation,
so a settlement computed before it conflicts; the holder re-reads its own row and
settles it at the new generation.

The registry uses optimistic concurrency. Every command presents `expectedGeneration`.
Commands made by a holder also present its holder, and a take-over or attach presents
the holder and lease expiry it observed, so a renewal that lands first wins.

### Ownership

Every owned status carries a holder. The ownership policy decides the holder and how
to tell that another holder is dead:

- `single-host` writes a random holder for each supervisor. Any other holder was
  written by an earlier boot, so it is dead.
- `lease` writes a named holder with an expiry that it renews. An expired lease is dead.
- `process` writes the encoded process identity. A process that is gone is dead; an
  unknown one is alive.
- `custom` writes a named holder and asks the host whether another holder is dead.

`createModulePlatform` resolves the policy once and gives the supervisor and recovery
the same holder.

### Endings

- Every teardown keeps its local record until the settlement commits. If the store
  refuses the settlement, the row stays `stopping` under this holder, starts report
  `cleanup-pending`, and the next stop, release, or shutdown settles it.
- Shutdown and `release` move each local Program to `stopping` and settle it once
  teardown ends. `enabled` is unchanged, so another host starts it again. A pending
  teardown keeps the row `stopping` under this holder, and a later take-over finishes it.
- A failed start, an abandoned start, and an unexpected session close are failures:
  the row moves to `stopping` with one more attempt, then settles `idle` (retried by
  recovery) or `failed` (budget spent).
- Detach writes `detached` before it closes the session and detaches the handle, so a
  crash after the write leaves a retained Program that a later attach can claim.
- Attach claims the row as `active` before it opens the Program socket, so a losing
  replica never connects. If connecting fails, a detachable handle is detached and the
  row returns to `detached`; so does a failure before any handle exists, since the
  retained Program was never touched. A handle that cannot detach is stopped and the row is
  released, then settles `idle`.
- A host that finds another holder on the row closes only its own connection and
  writes nothing. It does the same when the store still cannot record its claim after
  three attempts.

### Recovery

`recovery.recover({ launch })` takes over every owned row whose holder is dead and
settles it, then starts each enabled `idle` row. It never asks the policy about a row
this process runs, but does ask about a row that only carries this host's holder: a
`lease` replica that restarts under the same name takes its old rows back once their
leases expire. Without `launch`, it only settles dead
holders; a host that keeps Programs off between uses calls it that way at boot. It
leaves `detached` rows for an attach. A launch that cannot be resolved spends one
attempt through `failStart`.

### Stored records from the earlier model

`module_installations` gained `enabled`, and status `disabled` became `idle`. The
package ships no migration; a host that persisted rows under the earlier model maps
them before this version reads them:

| Earlier row                        | Now                                              |
| ---------------------------------- | ------------------------------------------------ |
| `disabled`                         | `idle`, not enabled                              |
| `starting` with no holder          | `idle`, enabled                                  |
| `starting` with a holder           | `starting`, enabled                              |
| `stopping`                         | `stopping`, not enabled                          |
| `active`, `detached`, or `failed`  | unchanged, enabled                               |

`Modules` parses every record it reads, so an unmapped row makes that read throw,
including `listInstallations` and recovery's scan.

The platform supervisor serializes each Installation's commands, including version
selection and deletion, on one queue. The composed Module system confirms retained
native resources are stopped before file migration, backup, or restoration.

## Runtime admission

```text
Program invoke frame
  │
  +-- stale Runtime or stopped Installation ──> stale-runtime
  +-- undeclared alias ────────────────────────> unknown-alias
  +-- missing provider ───────────────────────> unknown-capability
  +-- wrong mode ─────────────────────────────> invalid-frame
  +-- invalid input ───────────────────────────> invalid-input
  +-- denied constraints or missing Grant ────> unauthorized
  v
provider effect under host-bound Principal and AbortSignal
  │
  +-- unary output validation ────────────────> result or invalid-output
  +-- stream event validation ────────────────> next frames, then complete
  +-- cancel, disconnect, dispatcher revoke ─> abort provider work
```

Runtime admission reads Installation and Grant state together through
`loadGatewayContext`. It resolves the alias against the Manifest selections bound when
the session connected, then the provider, schema, and constraints, before invoking the
provider. Programs cannot supply their Principal or
upgrade a development session into runtime mode.

Gateway sessions reject duplicate request IDs, bound concurrent work, close after their
lifetime request ceiling, and use heartbeats to detect dead transports. Errors cross the
protocol as public failure codes; provider details remain host-side.

The package does not persist Invocation evidence. Any durable audit record belongs to a
separate owner until the public store contract and current implementation say otherwise.
The runtime dispatcher's optional `observe` hook (`observeInvocation` on
`createModulePlatform`) reports each admitted invocation's start and outcome, fail-soft,
so that owner can record it.

## Module Package flow

Encoding verifies Module, Artifact, Content, Manifest, Tree, blob, and digest agreement,
then emits canonical `foundry.module/3` JSON within fixed size limits. Import validates
the entire envelope before its first mutation, including that an embedded
`source/foundry.module.json` agrees with the envelope Manifest.
Export refuses retained legacy disagreements rather than creating an unimportable
package; it never rewrites frozen source or changes approved capabilities.

On import:

1. Create the Module Artifact and first frozen Content when absent.
2. Reuse existing frozen Content with the same tag when present.
3. Otherwise add a new frozen Content version to the existing Module Artifact.
4. Register the Module. When the tree embeds no Manifest source, retain the envelope
   Manifest for the landed Content.

The target may mint a different Content ID. Tag, Tree digest, Manifest, Artifact
identity, and Module identity carry the version's meaning across stores. The previous
`foundry.module/1` package envelope is rejected.

## Changing the package

1. Update the term in [GLOSSARY.md](GLOSSARY.md) if identity or meaning changes.
2. Change a rule in `Modules`, never in a store; change the `ModuleStore` seam
   before its stores.
3. Update `describeModuleStore` for behavior every store must share, and the registry
   rules in `src/test/helpers/describe-modules.ts` for every rule.
4. Change Gateway types before host implementations and the generated client when
   protocol behavior moves.
5. Regenerate SDK output with `bun run --cwd=packages/modules emit-sdk` only when its
   authored source changes, then keep the parity tests green. The script writes raw
   output and formats it with Biome.
6. Check host consumers at the seam affected: build, supervisor, provider,
   transport, and management.

Do not collapse Module ID into Artifact ID, treat a capability request as a Grant, or
import concrete host or sandbox adapters into the package.

## Proof

Package tests in `src/test/` exercise the domain, Manifest, registry, stores, preflight, package
transport, Gateway, generated clients, Template composition, and boundary rules. One
generated-workspace integration test runs separately through `test:integration`.
The store suite and the registry rules run over the memory store and over SQLite on
`:memory:` and on a file.

Injected-container tests cover spec refresh, selection fences, failed linking and
retryable cleanup, mount validation, and startup failure. Project tests cover
concurrent creation/saving, frozen-source revision, pinned Views, paginated deletion,
and portable/Node source capture. The composed Node system test exercises Gateway
readiness and supervision over a fake backend without shutting down unrelated VMs.

Access, activation, selected-checkout, publication, build-audit, and proposal tests run
headless over in-memory Artifacts and Store with a VM-less supervisor: stale
generations and sources, changed constraints, revocation, failed records with
checkout rollback, tag conflicts, and refused proposals.

These tests do not establish host integration, production provider effects, or
live sandbox and transport reliability.
