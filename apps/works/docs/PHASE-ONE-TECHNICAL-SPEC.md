# Works phase-one technical specification

Status: reflects current `main` for all landed control-plane, authorization, live approvals, `DesktopBridge`, Artifacts / Editor binding, AI/Agents, ecosystem, daemon, execution, sandbox, authoring, and shell subsystems.

- Domain glossary: [CONTEXT.md](CONTEXT.md)
- Requirements & status matrix: [PHASE-ONE.md](PHASE-ONE.md)
- Architecture & domain standards: [ADR-0001](../../../docs/adr/0001-package-architecture-and-runtime-boundaries.md), [ADR-0002](../../../docs/adr/0002-unified-authorization-control-plane.md), [ADR-0003](../../../docs/adr/0003-domain-crud-and-store-conventions.md)

## 1. Architecture and control-plane ownership

Works separates its **headless control plane** from its **Electron desktop shell** so domain orchestration, authorization, execution, and persistence stay deep, locally testable, and independent of Electron APIs:

```text
Renderer (React + TanStack Query + oRPC over MessagePort)
   │
   ├── Preload (contextBridge window controls + MessagePort forwarding)
   │
   ▼
Electron Shell (apps/works/src/main/index.ts)  /  Headless Daemon (src/main/daemon.ts)
   │  window lifecycle, safeStorage vault, DesktopBridge (electron-bridge.ts), module-app: protocol
   │
   ▼  composeWorks(options)
Headless Control Plane (apps/works/src/main/works.ts)
   ├── @foundry/authorization   SqliteAuthorizationStore (Grants, Restrictions, Permits, Approvals)
   ├── @foundry/modules         SqliteModuleStore, Manifests, Gateway, Platform
   ├── @foundry/artifacts       JsonArtifactStore + file-backed blobs + WorksArtifacts / EditorBindings
   ├── @foundry/sandbox         Driver seam + Containers + Microsandbox provider
   ├── AI & Ecosystem           ModuleAi, ModuleAgents, ModuleMcpHub, WorksMcpServer, ModuleBus, SecretProxy
   └── @foundry.sh/marbles/lib  Required Engine (SQLite Queue, Sessions, ExecutionRuns)
```

| Subsystem | Owning module / seam | Responsibility |
| --- | --- | --- |
| Control plane & daemon | [`apps/works/src/main/works.ts`](../src/main/works.ts), [`daemon.ts`](../src/main/daemon.ts) | `composeWorks` wires all services, registers four-stage `TeardownStages` shutdown, and exposes `rpc`, `authorization`, `delegation`, `mcp`, `mcpServer`, `moduleBus`, and `close()`. `startWorksDaemon` hosts the same control plane headlessly. |
| Authorization & live approvals | [`apps/works/src/main/authorization.ts`](../src/main/authorization.ts), [`gateway/approvals.ts`](../src/main/gateway/approvals.ts) | Opens `authorization.sqlite` via `SqliteAuthorizationStore` (`@foundry/authorization/store/sqlite`), constructs the unified `Authorization` hub, and drives interactive pending-grant approval flows (`ModuleApprovals`). |
| Desktop bridge | [`apps/works/src/main/desktop/bridge.ts`](../src/main/desktop/bridge.ts), [`electron-bridge.ts`](../src/main/desktop/electron-bridge.ts) | Isolates desktop theme, notifications, native open/save dialogs, and clipboard behind `DesktopBridge`, with `createUnavailableDesktopBridge()` for headless/test runs. |
| File Artifacts & Editors | [`apps/works/src/main/artifacts/service.ts`](../src/main/artifacts/service.ts), [`bindings.ts`](../src/main/artifacts/bindings.ts), [`resolver.ts`](../src/main/artifacts/resolver.ts) | Manages user `File Artifact`s, discovers `editors[]` registrations, stores editor preferences, issues opaque runtime-scoped `EditorBindings`, and serves `works.editors.binding` and `works.artifacts.*`. |
| AI, Agents & Ecosystem | [`apps/works/src/main/ai/`](../src/main/ai/service.ts), [`ecosystem/`](../src/main/ecosystem/mcp-hub.ts), [`gateway/`](../src/main/gateway/ai.ts) | Provides host-side model generation/streaming (`ModuleAi`), bounded agent runs (`ModuleAgents`, `ModuleTokenBudget`), delegated grants, MCP hub/server, `ModuleBus`, and `SecretProxy`. |
| Execution engine | [`apps/works/src/main/execution/engine.ts`](../src/main/execution/engine.ts) | Starts the required Marbles `Engine`, configures named `Concurrency pool`s, adapts Works tasks (`WORKS_TASKS`), and owns clean engine disposal. |
| Engine persistence | [`apps/works/src/main/execution/store.ts`](../src/main/execution/store.ts) | Opens `engine.sqlite` combining `SqliteSessionStore` (`@foundry/agents`), `makeSqliteQueueStore` (`@foundry/queue`), and Works execution/observation/gap tables. |
| Module persistence | [`apps/works/src/main/modules/artifact-store.ts`](../src/main/modules/artifact-store.ts), [`local-library.ts`](../src/main/modules/local-library.ts) | Pairs `SqliteModuleStore` (sharing `authorization.sqlite`) with `JsonArtifactStore` + `blobFiles` and per-Module `{source,artifact,data}` directories. |
| Sandbox coordination | [`apps/works/src/main/modules/sandboxes/coordinator.ts`](../src/main/modules/sandboxes/coordinator.ts), [`capacity.ts`](../src/main/modules/sandboxes/capacity.ts) | Owns one authoring/build `Container` per Module over `@foundry/sandbox`, governed by `ModulePower` and shared `SandboxCapacity`. |
| Released runtime & proxy | [`apps/works/src/main/modules/runtime/runtime.ts`](../src/main/modules/runtime/runtime.ts), [`proxy.ts`](../src/main/modules/runtime/proxy.ts) | Runs released `Program`s via `@foundry/modules/platform`, enforces mount restrictions and HTTPS network allowlists, and proxies Views over `module-app:`. |
| Authoring & reconciliation | [`apps/works/src/main/modules/authoring/service.ts`](../src/main/modules/authoring/service.ts), [`apps/works/src/app/modules/proposal.ts`](../src/app/modules/proposal.ts) | Runs agent turns in the Module sandbox, persists proposals/transcripts, and performs pure synchronous 3-way `Draft` reconciliation in the renderer. |
| RPC & shell | [`apps/works/src/main/api/router/index.ts`](../src/main/api/router/index.ts), [`apps/works/src/app/layout/shell.tsx`](../src/app/layout/shell.tsx) | Typed oRPC router over `MessagePort` (`access`, `approvals`, `artifacts`, `audit`, `authoring`, `moduleSettings`, `modules`, `power`, `runtime`, `theme`, `vault`) and frameless React UI (`approvals/`, `artifacts/`, `pages/`). |

Startup failure at any stage unwinds already-opened resources through `shutdownInStages` and fails Works startup cleanly rather than falling back to an unmonitored mode.

## 2. Persistence and per-Module filesystem layout

Works splits durable state by ownership so product bytes, authority records, and execution evidence never collide:

### User-data databases and records (`<userData>`)

| Path | Adapter / format | Contents |
| --- | --- | --- |
| `authorization.sqlite` | `SqliteAuthorizationStore` + `SqliteModuleStore` (libSQL / Drizzle) | `authorization_grants`, `authorization_restrictions`, `authorization_claims`, plus `modules`, `module_manifests`, `module_installations`, `module_positions`. |
| `engine/engine.sqlite` | `SqliteSessionStore` + `makeSqliteQueueStore` + `SqliteExecutionStore` | `agent_sessions`, `agent_messages`, `queue_jobs`, `queue_runs`, `queue_suspensions`, `queue_pools`, `queue_watermarks`, `works_executions`, `works_execution_observations`, `works_execution_gaps`. |
| `engine/feed/` | Isolated `JsonArtifactStore` + `blobFiles` | Marbles engine feed records and blobs, strictly separate from product/Module Artifact storage. |
| `module-settings/<dir>.json` | Atomic JSON (`works.module-settings/1`) | Per-Module user overrides for dot-notation settings keys. |
| `module-power.json` | Atomic JSON (`works.module-power/1`) | Set of Modules explicitly turned off by the user. |
| `authoring/` | `AuthoringStore` | Captured turn snapshots, transcripts, and `Edit proposal`s (distinct from redacted audit observations). |
| `theme.json` | Atomic JSON | Host-owned `auto \| light \| dark` theme preference. |
| `vault.json`, `settings.json` | Electron `safeStorage` + plain JSON | Encrypted provider/integration secrets and non-secret configuration; secrets never leave main. |

On startup, `openLocalModulePersistence` copies any legacy `<userData>/modules/artifacts.json` (and legacy `modules.sqlite` when present) if the module root store does not exist, and `migrateLegacyModuleMetadata` imports any legacy artifact-metadata Module/Manifest/Installation records once into `SqliteModuleStore`.

### Per-Module folder layout (`~/.foundry/modules/<moduleId>/`)

```text
~/.foundry/modules/
├── .library/
│   ├── artifacts.json        # Artifact/Content descriptors, trees, digests, metadata
│   ├── blobs/                # File-backed immutable payload bytes (blobFiles)
│   ├── workspaces/           # Per-Module source sync markers
│   └── staging/              # Atomic materialization staging & disposable persistence
└── <moduleId>/               # Portable ID or truncated SHA-256 directory name
    ├── source/               # Editable buildable workspace including foundry.module.json
    ├── artifact/             # Checked-out selected Version outputs (mounted read-only)
    └── data/                 # Persistent Installation files: data.sqlite, -wal, -shm, .bak
```

- **Mount separation**: Authoring and build sandboxes receive only `source/` via `copyIn` (no host mounts). Released `Program` containers mount only `artifact/` read-only at `/foundry/program` and `data/` read-write at `/foundry/files` (or a disposable directory under `.library/` when `persistence.files` is `"none"`), guarded by `restrictProgramMounts`.
- **Disk synchronization**: `openLocalModuleLibrary` mirrors saved source to `source/`, detects external disk edits via per-Module markers, auto-saves non-conflicting disk changes through `SourceEvidence`, and preserves local files on two-way conflict.
- **Legacy `.data/` migration**: `admitModuleData` ([data-move.ts](../src/main/modules/runtime/data-move.ts)) verifies SQLite integrity and moves legacy `~/.foundry/modules/.data/<dir>` into `<moduleId>/data/` automatically when the target is absent or empty. If competing copies or a `.data-moving` staging directory exist, startup refuses without modifying files and directs the user through offline backup and recovery.

## 3. Execution engine, named pools, and auditing

The Marbles `Engine` is required and starts before Works accepts saves, settings changes, or launches (`WorksEngineStartError` aborts startup). Works wraps no separate run table: `engine.executions` (`ExecutionRuns`) is the single source of truth.

### Named concurrency pools and tasks

- **`system`** (`limit: Infinity`): unbounded admission for control-plane tasks (`WORKS_TASKS`: `works.module.{create,import,build,publish,select,access,settings,power,program}`, `works.source.{save,sync,recover}`). Per-Module `KeyedTurns` and store transactions preserve serialization where required without rejecting work for queue length.
- **`module/<moduleId>/authoring`**: per-Module authoring turns (`works.authoring.turn`), configured from `queues.authoring.concurrency` (default and host ceiling `1`, since turns share `/workspace` and one `Agent session`).
- **`module/<moduleId>/workflows`**: per-Module `Registered workflow` runs, configured from `queues.workflows.concurrency` (default `1`, host ceiling `4`).

Queued tasks hold in-memory body references (`#bodies`); if the process crashes before a queued Works task starts, recovery fails it explicitly as `AbandonedRequest` without side effects.

### Source save provenance and recovery

Source saves (`user`, `disk`) and release publishes (`build`) run through `SourceEvidence` ([source-evidence.ts](../src/main/execution/source-evidence.ts)):

1. Each save dispatches on `system`, stamps host-bound `SourceOrigin` (`actor`, `kind`, `runId`, optional `parentRunId`, `at`) into `Content` metadata inside the fenced Artifact write, and records a typed `save` observation on the engine run.
2. If the storage write commits but observation recording fails, `SourceEvidence` marks that Module blocked and refuses subsequent saves (`SourceEvidenceRequired`) until reconciliation succeeds.
3. On startup (`recoverAll()`) and before admission, Works reconciles the latest committed `SourceOrigin` via `works.source.recover`, preserving save history without double-counting recovery as a new save.

### Auditing projections and retention

`ExecutionAudit` projects the engine run store onto the five read-only tabs beside **Catalog** in [modules.tsx](../src/app/pages/modules.tsx):

| Tab | Source & invariants |
| --- | --- |
| **Dashboard** | Run and call counts scoped by Module and time window; unknown token/cost values remain explicitly unknown. |
| **Calls** | Model-turn, tool-call, and `ProgramCalls` Gateway observations (capped at 500 detailed observations per Program run, with overflow count). |
| **Workflow Runs** | Runs of `Registered workflow`s with status, progress, and output/error summary. |
| **Execution Runs** | All durable runs on `system` and per-Module pools, including failed attempts filtered separately from committed saves. |
| **Artifact Saves** | Committed `save` observations with actor, Artifact/Content/tag identity, and recovery attribution. |

`ExecutionRetention` compacts terminal runs according to per-Module `audit.retentionDays` and `audit.maxTerminalEntries` while preserving active runs, latest reconciled save checkpoints, and explicit `RetentionGap` records surfaced to the UI. Secrets, raw prompts, and file bodies are excluded from audit payloads.

## 4. Authoring side chat and 3-way proposal reconciliation

Authoring turns run through `ModuleAuthoring` ([service.ts](../src/main/modules/authoring/service.ts)) and `runAuthoringAgent` ([agent.ts](../src/main/modules/authoring/agent.ts)):

1. **Snapshot capture**: The renderer sends the current `Draft` files and `ModuleSourceRevision` binding; main validates source limits and persists the captured snapshot before side effects.
2. **Sandboxed execution**: Main borrows the Module's shared authoring/build `Container`, seeds `/workspace`, and wraps the container in `authoringGuest` ([guest.ts](../src/main/modules/authoring/guest.ts)) so agent tools run as the unprivileged `bun` user. Disallowed automation/delegation tools (`create_automation`, `delete_automation`, `list_automation_targets`, `list_automations`, `set_automation_enabled`, `delegate`) are blocked by profile; model API calls execute on the host using vault credentials resolved via `vaultAuthoringModels`.
3. **Proposal capture**: After the turn completes, main collects `/workspace` changes, validates paths, Manifest, and source limits (`validateModuleSourceProposal`), and persists an `Edit proposal` against the captured base.
4. **Acceptance & reconciliation**: On accept, main rechecks the current saved binding. If saved source moved (for example via disk sync), main refuses silent application and returns the proposal for explicit comparison. Otherwise, the renderer runs pure synchronous 3-way reconciliation (`reconcileProposal` in [proposal.ts](../src/app/modules/proposal.ts)) per path, treating absent files as `null`:
   - `draft === base` → apply proposal;
   - `proposal === base` or `draft === proposal` → keep draft;
   - otherwise → record a whole-file `ProposalConflict` preserving `base`, `draft`, and `proposal` for explicit resolution.
5. **Commit**: Accepted edits update the `Draft` atomically in `useModuleEditor`; only an explicit fenced save commits to `Artifact` storage and disk.

## 5. Portable sandbox coordination, Manifest, settings, and runtime

### Sandbox coordination and capacity

Both `ModuleSandboxes` (authoring/build) and `createModuleRuntime` (released `Program`s) program against `@foundry/sandbox`'s portable `Driver` and `Containers` seam (defaulting to `@foundry/sandbox/providers/microsandbox`), sharing one `SandboxCapacity` reservation pool:

- **Host ceilings**: 4 live sandboxes and 8 GiB total reserved memory (`SANDBOX_CEILINGS` in [capacity.ts](../src/main/modules/sandboxes/capacity.ts)). Capacity waits queue cleanly with progress feedback rather than failing immediately.
- **Authoring/build reuse**: `ModuleSandboxes` keeps one `docker.io/oven/bun:1-slim` container per Module (`network: "open"`, `mounts: []`, `pids: 256`) shared across authoring turns and builds, staying warm while `ModulePower` is on. Turning a Module off drains loans, stops the container, and releases capacity.
- **Parallel turn/build mitigation**: Builds ([builds/runtime.ts](../src/main/modules/builds/runtime.ts)) run `bun install --ignore-scripts`, `generate`, `typecheck`, and `build` as `root` inside `/builds/<uuid>` (`chmod 0700`) with private `TMPDIR` and audit build outputs (`auditModuleBuildWorkspace`), while authoring turns run as `bun` in `/workspace`. This isolates files between concurrent turns and builds but is not VM-level snapshot isolation.

### Manifest formats and per-Module settings

`foundry.module.json` parses both `foundry.module/1` and strict `foundry.module-manifest/1`, backed by [`packages/modules/schema/foundry.module.schema.json`](../../../packages/modules/schema/foundry.module.schema.json) for editor assistance. Strict Manifests declare optional `resources` (`memoryBytes`, `cpus`, `storageBytes`), `network` (HTTPS destinations + reason), `persistence.files` (`"none" | "installation"`), `settings` requests/defaults, and `editors[]`. Unsupported requirements (such as unenforced `storageBytes` quotas or unmet minimums above host ceilings) fail preflight clearly (`unsupportedModuleRequirements`).

Effective numeric settings resolve from `MODULE_SETTING_HOST_POLICY` ([`packages/modules/src/settings.ts`](../../../packages/modules/src/settings.ts)): user values → Manifest defaults → host defaults, raised to Manifest minimums and capped by host ceilings. Released `Program`s override the default `resources.memoryBytes` to 512 MiB (`PROGRAM_SETTINGS_POLICY`).

| Setting key | Default | Host ceiling | Unit | Scope |
| --- | --- | --- | --- | --- |
| `resources.cpus` | 1 | 2 | CPUs | Authoring/build & Program sandboxes |
| `resources.memoryBytes` | 2 GiB (512 MiB Program) | 2 GiB | bytes | Authoring/build & Program sandboxes |
| `authoring.deadline` | 10 min | 10 min | ms | Coding turn cancellation deadline |
| `authoring.maxSteps` | 20 | 20 | steps | Agent steps per authoring turn |
| `authoring.source.maxFileCodeUnits` | 4,194,304 | 4,194,304 | UTF-16 code units | Single source file admission |
| `authoring.source.maxBytes` | 16 MiB | 16 MiB | bytes | Aggregate Module source admission |
| `authoring.source.maxFiles` | 2,048 | 2,048 | files | Source file count limit |
| `authoring.source.maxPathCharacters` | 512 | 512 | characters | Source relative path limit |
| `queues.authoring.concurrency` | 1 | 1 | runs | `module/<id>/authoring` pool |
| `queues.workflows.concurrency` | 1 | 4 | runs | `module/<id>/workflows` pool |
| `audit.retentionDays` | 30 | 30 | days | Terminal run retention window |
| `audit.maxTerminalEntries` | 10,000 | 10,000 | entries | Terminal run count ceiling |
| `artifacts.maxFileBytes` | 16 MiB | 16 MiB | bytes | File Artifact save/create admission |
| `artifacts.chunkBytes` | 256 KiB | 256 KiB | bytes | File Artifact chunked reads |
| `explorer.pageSize` | 100 | 100 | entries | Artifact enumeration page size |

`sandbox.idlePolicy` (`keep-on` while Module power is on) and authority keys (`network`, `artifacts.access`, `host.operations`) are rejected as numeric settings; authority is always managed as Grants and Restrictions in Access.

## 6. Unified authorization and Module-facing Gateway capabilities

In accordance with [ADR-0002](../../../docs/adr/0002-unified-authorization-control-plane.md), Works uses `@foundry/authorization` as the single authority control plane for Modules:

- **Grants & Restrictions**: `ModuleAccess` ([access.ts](../src/main/modules/access.ts)) approves and revokes capability and `network` Grants via `createModuleAccess`, and creates/lifts module-scoped `Restriction`s (`deny`, `require-direct-grant`) directly on `Authorization`. Every mutation runs on the `system` pool and emits an `access` audit observation.
- **Live revocable Permits**: Host capabilities (such as `works.execution.start` via `authorizeRuntimePermit`) acquire an unforgeable `Permit` from `@foundry/authorization`. Revoking a Grant or adding a matching `deny` Restriction immediately aborts active permits, cancelling in-flight Gateway invocations and running Module workflows.
- **Network Grant enforcement**: A matching `network` Grant (version 1, digest of normalized HTTPS destinations) configures the released Program container's sandbox allowlist at start; undeclared, unapproved, or restricted requests keep network disabled (`none`). Approving, revoking, or restricting `network` restarts the open app so policy takes effect immediately.

### Landed host capabilities (`main`)

| Capability / Grant | Mode | Scope & behavior |
| --- | --- | --- |
| `works.desktop.theme` (`works.system.theme` legacy alias) | stream | Read-only `{ mode, effective, revision }` snapshots from `DesktopBridge.theme` / `systemTheme`. |
| `works.desktop.notify` | unary | Rate-limited native desktop notifications attributed to the calling Module. |
| `works.desktop.dialog.{open,save}` | unary | Bounded native file dialogs without exposing host paths: `open` returns basenames and base64 bytes, and `save` takes `contentBase64` and returns `{ bytesWritten, canceled, saved, name? }`. |
| `works.desktop.clipboard.{read,write}` | unary | Separately gated, byte-bounded plain-text desktop clipboard access. |
| `works.editors.binding` | unary | Resolves the host-issued opaque `Editor binding` (`artifactId`, `contentId`, `entry`, `mode`). |
| `works.artifacts.{read,save,watch,create,list}` | unary / stream | Chunked `File Artifact` reads, digest-fenced idempotent saves with receipts, live watches, creation, and type-scoped listing (excluding `Module Artifact`s). |
| `works.ai.{generate,stream}` | unary / stream | Host-side model generation and streaming using vault credentials under `ModuleTokenBudget`. |
| `works.agents.{run,stream,cancel}` | unary / stream | Bounded multi-step agent runs with explicit capability constraints and cancellation. |
| `works.execution.start` | unary | Starts an approved `Registered workflow` (`workflows: ["id@version"]` constraint) with idempotent `request` key on `module/<id>/workflows`. Landed workflows: `works.examples.ticker@1`, `works.text.summarize@1`. |
| `works.execution.watch` | stream | Streams snapshot and updates for an execution owned by the calling runtime. |
| `works.execution.cancel` | unary | Cancels an execution owned by the calling runtime. |
| `works.mcp.{tools.list,tools.call,resources.read}` | unary | Host-mediated MCP tool and resource access via `ModuleMcpHub`. |
| `works.modules.call` | unary | Authorized inter-module invocation via `ModuleBus`. |
| `works.secrets.fetch` | unary | Host-mediated HTTP requests injecting vault secrets via `SecretProxy` without exposing secret values to guests. |
| `network` (Grant) | sandbox allowlist | TLS/HTTPS destination allowlist enforced by the sandbox driver at Program start. |

### `module-app:` proxy and reactive theme relay

Views load inside sandboxed iframes on a random `module-app:` origin with no preload bridge. `createModuleProxy` ([proxy.ts](../src/main/modules/runtime/proxy.ts)) enforces:

- Loopback-only upstream target validation (`127.0.0.1`, `[::1]`, `localhost`) and strict response CSP (`default-src 'self'; ...; frame-src 'none'`, `cache-control: no-store`, redirects rejected with `502`).
- Unconditional `404` for `/_foundry*`, `/_module/gateway*`, traversal segments, and `//`.
- Under `/_module/`: `GET` with `Accept: text/event-stream` opens a runtime-bound streaming lifetime (used by `/_module/theme` and future event relays) that aborts immediately when the request or Program endpoint stops; other `GET`/`HEAD`/`POST` requests use a 10 s timeout and 2 MiB POST body cap.
- Outside `/_module/`: only `GET`/`HEAD` of declared View paths or static assets are admitted.

## 7. Landed integration seams (approvals, desktop, artifacts, AI, and ecosystem)

The integration seams originally deferred from the initial harness have landed on `main` over `composeWorks`:

### Live approvals

- Implemented in [`gateway/approvals.ts`](../src/main/gateway/approvals.ts) (`ModuleApprovals`), exposed via the oRPC `approvals` router (`src/main/api/router/approvals.ts`), and rendered in `src/app/approvals/` (`approval-dock.tsx`, `approval-card.tsx`, `approval-prompt.tsx`).
- Pending capability requests create `pending` `Grant` nodes in `@foundry/authorization` and await user approve/deny decisions interactively rather than using ad-hoc per-service brokers.

### `DesktopBridge`

- Defined in [`desktop/bridge.ts`](../src/main/desktop/bridge.ts) with the Electron implementation in [`desktop/electron-bridge.ts`](../src/main/desktop/electron-bridge.ts) and Gateway capability providers in [`gateway/desktop.ts`](../src/main/gateway/desktop.ts).
- Covers native theme observation (`works.desktop.theme`, plus legacy `works.system.theme`), notifications (`works.desktop.notify`), bounded open/save file dialogs (`works.desktop.dialog.{open,save}`), and separately gated clipboard read/write (`works.desktop.clipboard.{read,write}`), falling back cleanly to `createUnavailableDesktopBridge()` in headless daemon and test runs.

### Artifacts, Explorer, Editor bindings, and workspace `modules/`

- **Shell & explorer**: **Artifacts** sits in the top rail band (`/artifacts`, `/artifacts/:artifactId`, `src/app/artifacts/`), filtering out `Module Artifact`s by default and resolving preferred editors via `EditorResolver` and `openSqliteEditorPreferenceStore`.
- **Editor registration & host-owned bindings**: `discoverEditors` reads `editors[]` from `foundry.module-manifest/1`, and `EditorBindings` issues opaque runtime-scoped bindings resolved through `works.editors.binding`, pinning Artifact, Content, entry path, and `read | write` mode on the host.
- **Core Artifact capabilities**: [`artifacts/gateway/contract.ts`](../src/main/artifacts/gateway/contract.ts) and [`artifacts/gateway/providers.ts`](../src/main/artifacts/gateway/providers.ts) implement `works.artifacts.{read,list,watch,save,create}` with chunked reads, digest-fenced idempotent saves, SQLite receipt tracking (`receipts.ts`), evidence recovery (`recoverArtifactEvidence`), and authorization constraints that exclude `Module Artifact`s.
- **Workspace `modules/` convention**: Loadable core Modules live under `modules/` ([`@foundry/agentic-kit`](../../../modules/agentic-kit/README.md), [`@foundry/documents`](../../../modules/documents/README.md), and [`@foundry/sheets`](../../../modules/sheets/README.md)) and package through `@foundry/modules`.

### AI, Agents, ecosystem services, and headless daemon

- `src/main/ai/` (`ModuleAi`, `ModuleAgents`, `ModuleTokenBudget`, `delegation.ts`) and `src/main/gateway/{ai,agents,delegation}.ts` expose host-mediated `works.ai.{generate,stream}` and `works.agents.{run,stream,cancel}` with delegated grants and token caps.
- `src/main/ecosystem/` (`ModuleMcpHub`, `WorksMcpServer`, `ModuleBus`, `SecretProxy`) and `src/main/gateway/{mcp,module-bus,secrets}.ts` expose `works.mcp.*`, `works.modules.call`, and `works.secrets.fetch`.
- [`daemon.ts`](../src/main/daemon.ts) (`startWorksDaemon`) runs `composeWorks` headlessly without Electron.

## 8. Verification strategy

- **Default fast suites** (`bun run --cwd=apps/works test`, `bun run validate`): Vitest unit and integration tests covering `composeWorks`, `SqliteAuthorizationStore` + `SqliteModuleStore`, Marbles engine persistence/recovery/retention, `ModuleSandboxes` and `SandboxCapacity`, `ModuleAuthoring` and 3-way `reconcileProposal`, `createModuleProxy`, `systemTheme`, oRPC transport, and happy-dom UI components—plus repository-wide ADR-0001 and ADR-0003 boundary tests (`bun run test:boundaries`), Biome/Ultracite checks, TypeScript, Sherif, and Knip.
- **Opt-in Electron & native suites** (`electron` project in `apps/works/vitest.config.ts`, `test/integration/electron.test.ts`):
  - `test:electron`: builds the app and runs real Electron processes against `test/fixtures/{vault-stream,module-library,module-preview}.smoke.ts` (vault streaming, restart persistence, `module-app:` proxy + iframe isolation + stop cleanup).
  - `test:module-build` (`WORKS_ELECTRON_BUILD=1`): real Module creation, edits, Microsandbox build, and persisted release/data flow.
  - `test:module-runtime` (`WORKS_ELECTRON_RUNTIME=1`): real Bun Module execution inside Microsandbox rendered through `module-app:`.

These native journeys require a desktop session (and Microsandbox for build/runtime) and remain separate from default `bun run test`.
