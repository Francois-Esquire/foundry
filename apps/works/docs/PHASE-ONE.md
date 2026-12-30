# Works phase one: the micro-app harness

Status: landed on `main` across the headless control plane, live approvals, `DesktopBridge`, Artifacts explorer and Editor binding layer, AI/Agents and ecosystem Gateway capabilities, headless daemon mode, and the `modules/` workspace convention (`@foundry/agentic-kit`, `@foundry/documents`, `@foundry/sheets`).

- Domain vocabulary: [Works context](CONTEXT.md) and [Context Map](../../../docs/CONTEXT-MAP.md)
- Technical contracts & seams: [Phase-one technical specification](PHASE-ONE-TECHNICAL-SPEC.md)
- Operational layout & scripts: [Works README](../README.md)
- Governing architecture decisions: [ADR-0001](../../../docs/adr/0001-package-architecture-and-runtime-boundaries.md), [ADR-0002](../../../docs/adr/0002-unified-authorization-control-plane.md), [ADR-0003](../../../docs/adr/0003-domain-crud-and-store-conventions.md)

Mantra: keep everything super simple. Reuse Foundry's domain packages and execution engine, prove one small seam at a time, and add only what the next feature earns.

## Goal

Establish the local desktop harness and host conventions for authoring, loading, governing, and running micro-app Modules. Works owns the application shell, control plane, authority enforcement, and execution evidence; Modules supply application functionality, views, and editors; Artifacts hold versioned Module source, releases, and user-created files. The shell remains useful without any preinstalled collection of core Modules.

## Current foundation on `main`

The core phase-one harness is implemented on `main` across these subsystems:

- **Headless control plane & daemon**: `composeWorks` ([works.ts](../src/main/works.ts)) assembles persistence, authorization, live approvals, the Marbles execution engine, File Artifacts and Editor bindings, AI/Agents and ecosystem services, Module lifecycle, sandboxes, authoring, settings, power, and auditing with ordered four-stage teardown, cleanly separated from Electron window and vault setup ([index.ts](../src/main/index.ts)) and reusable from headless daemon mode ([daemon.ts](../src/main/daemon.ts)).
- **Required execution engine**: Works starts the Marbles `Engine` backed by SQLite (`engine.sqlite` for `@foundry/queue`, `@foundry/agents` sessions, and execution observations/gaps). Control-plane actions run on the `system` pool; authoring turns and module workflows run on per-Module `module/<id>/authoring` and `module/<id>/workflows` pools.
- **Unified authorization & live approvals**: Module Grants, Restrictions (`deny`, `require-direct-grant`), live revocable `Permit` handles, and interactive approval requests (`ModuleApprovals` in [approvals.ts](../src/main/gateway/approvals.ts) paired with `src/app/approvals/`) run on `@foundry/authorization` (`SqliteAuthorizationStore`) sharing the SQLite database with `@foundry/modules` (`SqliteModuleStore`). Revoking a Grant or adding a `deny` Restriction aborts in-flight invocations and workflows immediately.
- **Portable sandboxes & builds**: `ModuleSandboxes` and the released runtime consume `@foundry/sandbox` (`Driver` + `Containers`, defaulting to `@foundry/sandbox/providers/microsandbox`) under shared `SandboxCapacity` ceilings. One authoring/build Container per Module is shared by chat turns and builds and stays on while Module power is on.
- **Authoring side chat & 3-way reconciliation**: Each Module workspace provides a side chat backed by `@foundry/agents` inside the Module's sandbox (unprivileged `bun` guest user, host-side model routing and vault credentials). Agent edits arrive as reviewable `Edit proposal`s reconciled against the current `Draft` via pure 3-way file reconciliation (`reconcileProposal`) and reach saved source only through an explicit fenced save.
- **`DesktopBridge`, app shell, theme & auditing**: `DesktopBridge` ([bridge.ts](../src/main/desktop/bridge.ts), implemented for Electron in [electron-bridge.ts](../src/main/desktop/electron-bridge.ts)) isolates desktop theme observation, notifications, native file dialogs, and clipboard access from the headless control plane. The frameless shell ([shell.tsx](../src/app/layout/shell.tsx)) provides Home and Artifacts at top, Module shortcuts in the middle, and Modules + Settings at the bottom, with persisted `auto | light | dark` theme synchronization (`works.desktop.theme`, plus legacy `works.system.theme` alias) and six Modules tabs (**Catalog**, **Dashboard**, **Calls**, **Workflow Runs**, **Execution Runs**, **Artifact Saves**).
- **Artifacts explorer & Editor bindings**: `src/main/artifacts/` (`WorksArtifacts`, `EditorResolver`, `EditorBindings`, editor discovery and preferences, receipt store, and `works.editors.binding` / `works.artifacts.{read,list,watch,save,create}` Gateway capabilities) paired with `src/app/artifacts/` powers `/artifacts` and `/artifacts/:artifactId`, opening user `File Artifact`s in registered editor Modules (`modules/{documents,sheets}` over `modules/agentic-kit`).
- **AI, Agents & ecosystem Gateway capabilities**: `src/main/ai/` (`ModuleAi`, `ModuleAgents`, `ModuleTokenBudget`, delegation) and `src/main/ecosystem/` (`ModuleMcpHub`, `WorksMcpServer`, `ModuleBus`, `SecretProxy`) expose authorization-governed `works.ai.{generate,stream}`, `works.agents.{run,stream,cancel}`, `works.desktop.*`, `works.mcp.*`, `works.modules.call`, and `works.secrets.fetch` capabilities alongside `works.execution.{start,watch,cancel}` and Grant-moderated HTTPS `network` egress.
- **Manifest, settings, power & per-Module layout**: Both `foundry.module/1` and strict `foundry.module-manifest/1` (with committed JSON Schema) are supported. Per-Module settings and unified Access (Grants + Restrictions) live on the **Access & settings** tab beside a per-Module power switch. Installed Modules live under `~/.foundry/modules/<moduleId>/{source,artifact,data}` with file-backed blobs in `.library/blobs/`. Default tests run in Vitest; opt-in native Electron smokes (`test:electron`, `test:module-build`, `test:module-runtime`) also run through Vitest (the `electron` project in `apps/works/vitest.config.ts`).

## Phase-one scope and status

| Area | Status on `main` | Scope & acceptance boundary |
| --- | --- | --- |
| Headless control plane & Marbles execution engine | **Landed** | Required engine startup/teardown; durable SQLite queue, session, and observation stores; named `system` and per-Module pools; source save provenance and startup recovery. |
| Authoring side chat & proposal reconciliation | **Landed** | Per-Module side chat in the shared sandbox; reviewable proposals; pure 3-way Draft reconciliation; stale-base refusal; cancellation, questions, and explicit fenced save/build/preview. |
| Unified `@foundry/authorization` & Access UI | **Landed** | Durable Installation + SQLite Grants and module-scoped Restrictions; live `Permit` revocation aborting active invocations/workflows; Grant-moderated HTTPS network allowlist with restart-on-change. |
| Portable `@foundry/sandbox`, Manifest & Module settings | **Landed** | `@foundry/sandbox` `Driver`/`Containers` seam; `foundry.module/1` and `foundry.module-manifest/1` validation; per-Module dot-notation settings capped by host ceilings; Module power switch; `{source,artifact,data}` layout. |
| System theme & frameless app shell | **Landed** | Main-owned `auto \| light \| dark` theme synced with `nativeTheme`; `works.desktop.theme` stream (with `works.system.theme` legacy alias) + `module-app:` SSE relay; Home, Artifacts, Module shortcuts, Modules, and Settings rail; Vitest Electron smoke coverage. |
| Modules catalog & auditing UI | **Landed** | Catalog beside Dashboard, Calls, Workflow Runs, Execution Runs, and Artifact Saves; correlated live updates + retained history; unknown usage stays unknown; failed saves never appear as committed saves. |
| Live approvals | **Landed** | Interactive approval flow (`ModuleApprovals`, oRPC `approvals` router, renderer approval dock) backed by pending `@foundry/authorization` Grants. |
| `DesktopBridge` seam | **Landed** | Explicit `DesktopBridge` boundary (`src/main/desktop/`) isolating desktop theme, notifications, native file dialogs, and clipboard access from `composeWorks`, with headless unavailability fallbacks. |
| Artifacts explorer, Editor bindings & `modules/` | **Landed** | Permanent **Artifacts** rail destination (`/artifacts`, `/artifacts/:artifactId`); `Editor registration` + host-owned `EditorBindings`; `works.editors.binding` and `works.artifacts.{read,list,watch,save,create}` capabilities; workspace `modules/` convention (`agentic-kit`, `documents`, `sheets`). |
| AI, Agents, ecosystem & headless daemon | **Landed** | Host-side `ModuleAi`, `ModuleAgents`, `ModuleTokenBudget`, `ModuleMcpHub`, `WorksMcpServer`, `ModuleBus`, `SecretProxy`, and headless `startWorksDaemon` (`src/main/daemon.ts`). |

## Core requirements

### Authoring chat alongside the Module workspace

Each Module workspace includes a side chat that edits a scratch copy of the user's current `Draft` inside the Module's shared authoring/build `Container`. Provider keys and model API calls stay on the host; host mounts and host commands remain absent from the guest.

- One authoring/build `Container` per Module is reused by chat turns and builds and stays on while `Module power` is on.
- Agent output becomes an `Edit proposal` against the captured `Draft` snapshot. Acceptance rechecks the saved binding on main, runs pure 3-way reconciliation against the current `Draft` (preserving disjoint typing and surfacing whole-file conflicts), and never overwrites saved source implicitly.
- Explicit save commits the `Draft` through a fenced in-place write on the `system` pool; explicit build/publish creates an immutable tagged `Version`.

### Permanent shell navigation

The shell rail keeps permanent destinations at the top and bottom with loaded Module shortcuts in the middle band:

- **Top**: **Home** and **Artifacts** (`/artifacts`, `/artifacts/:artifactId`).
- **Middle**: shortcuts to loaded Modules opening `/m/:moduleId`.
- **Bottom**: **Modules** (library + auditing) and **Settings** (application vault and provider credentials; global Settings expansion remains deferred).

### Modules catalog, usage, and auditing

The permanent **Modules** destination exposes six tabs backed directly by the Marbles execution store and typed observations:

- **Catalog**: Module creation, import, source workspace, releases, power, settings, and Access.
- **Dashboard**: execution and call counts with clear Module/time scope; missing token or cost measurements remain unknown rather than becoming zero or estimated facts.
- **Calls**: engine-correlated model turns, tool calls, and Gateway invocations.
- **Workflow Runs**: executions of `Registered workflow`s with status and progress.
- **Execution Runs**: all durable engine runs across named pools, correlated to Module and Agent session, including failed-save attempts outside the committed-save list.
- **Artifact Saves**: committed source, release, and `File Artifact` saves with `Save origin` and recovery status.

Secrets never enter audit payloads; raw prompts, arguments, and file bodies follow explicit redaction rules.

### Per-Module settings vs. authorization authority

Settings and authority are strictly separated:

- **Module settings** (limits and preferences declared via dot-notation keys in `foundry.module.json` and overridden per Module within host ceilings) live in host-owned Works state and never grant authority.
- **Authority** (capabilities, `Registered workflow` access, HTTPS `network` destinations, and future broader Artifact scopes) is governed solely by `@foundry/authorization` `Grant`s and `Restriction`s on the Module's **Access & settings** tab.
- Application/global Settings remains focused on the encrypted credential vault; global policy expansion is deferred.

### Shared system state and the Gateway boundary

Host state is exposed to Modules only as bounded, versioned, read-only `System slice`s and explicit capabilities over the Module Gateway—never as shared renderer state or ambient environment variables. `works.desktop.theme` (with `works.system.theme` preserved as a legacy alias) exposes `{ mode, effective, revision }`, relayed to sandboxed Views over `module-app:` SSE streaming while `/_foundry*` and `/_module/gateway*` remain unconditionally blocked.

### Validated Module configuration and per-Module layout

`foundry.module.json` remains the single Module Manifest, supporting legacy `foundry.module/1` and strict `foundry.module-manifest/1` (resources, HTTPS network requests, `persistence.files`, settings requests/defaults, and `editors[]`) with a committed JSON Schema for editor assistance. The TypeScript parser is authoritative.

Installed Modules use `~/.foundry/modules/<moduleId>/`:

- `source/` — buildable workspace files including `foundry.module.json` (authoring/build input only).
- `artifact/` — checked-out selected `Version` outputs mounted read-only at `/foundry/program`.
- `data/` — persistent private Installation files (`data.sqlite` and companions) mounted read-write at `/foundry/files` unless `persistence.files` is `"none"`.

### Landed phase-one integration surfaces

All three originally deferred integration surfaces have landed on `main` over the unified control plane:

1. **Live approvals**: `ModuleApprovals` ([approvals.ts](../src/main/gateway/approvals.ts)), the oRPC `approvals` router, and `src/app/approvals/` surface pending `@foundry/authorization` Grants interactively in the renderer dock without ad-hoc callback brokers.
2. **`DesktopBridge`**: [bridge.ts](../src/main/desktop/bridge.ts) and [electron-bridge.ts](../src/main/desktop/electron-bridge.ts) isolate desktop theme observation, notifications, native file dialogs, and clipboard access from `composeWorks`, allowing headless daemon and test execution via `createUnavailableDesktopBridge()`.
3. **Artifacts explorer, Editor bindings, and workspace `modules/`**: `src/main/artifacts/` and `src/app/artifacts/` provide typed `File Artifact` browsing and creation, `Editor registration` discovery (`editors[]` in `foundry.module-manifest/1`), host-owned `EditorBindings` (`works.editors.binding`), `works.artifacts.{read,list,watch,save,create}` Gateway capabilities with fenced saves and receipts, and v1 workspace Modules under `modules/` ([`@foundry/agentic-kit`](../../../modules/agentic-kit/README.md), [`@foundry/documents`](../../../modules/documents/README.md), and [`@foundry/sheets`](../../../modules/sheets/README.md)).

## Known limitations and open follow-ups

- **No VM-level snapshot isolation between parallel turns and builds**: turns and builds share one authoring/build `Container` per Module. An unprivileged `bun` guest user runs authoring tools while builds run as `root` in a `0700` `/builds/<uuid>` directory with private `TMPDIR`, preventing accidental cross-contamination of inputs, but both still share one kernel, CPU/memory budget, `pids: 256`, `/tmp`, and network until a substrate snapshot layer exists.
- **Starter template stays on `foundry.module/1`**: strict `foundry.module-manifest/1` is opt-in and validated alongside the legacy format; migrating the starter template is separate follow-up work.
- **Released app network allowlists are HTTPS/TLS only**: plain HTTP to an approved host fails closed; approving or revoking network access restarts the open app to enforce the new policy.
- **Legacy `.data/` migration**: Works migrates legacy `~/.foundry/modules/.data/<dir>` into `<moduleId>/data/` automatically when safe, and refuses with explicit offline-recovery instructions if competing copies or a `.data-moving` directory exist.
- **Memory-only workflow outputs & unpruned agent transcripts**: `Registered workflow` outputs live in memory for the owning runtime lifetime, and `Agent session` transcripts do not yet have automated retention policies; both belong with phase-two workflow and retention work.
- **Gateway call observation cap**: per-Program Gateway call observations cap at 500 detailed entries before recording overflow counts.
- **Native verification scope**: `test:electron`, `test:module-build`, and `test:module-runtime` require a desktop session (and an installed Microsandbox runtime for build/runtime tests) and remain separate from default `bun run test`.

## Next phases

- [Phase two: local-first collaborative workspaces](PHASE-TWO.md) adds optional secure remote workspaces, organization catalogs, Module variants, shared File Artifact collaboration, RBAC, remote auditing, and host-owned bounded resource autoscaling.
- [Phase three: the Module library](PHASE-THREE.md) builds on the landed phase-one Artifacts / Editor binding and AI/Agents seams, with v1 [`@foundry/agentic-kit`](../../../modules/agentic-kit/README.md), [`@foundry/documents`](../../../modules/documents/README.md), and [`@foundry/sheets`](../../../modules/sheets/README.md) landed in `modules/` and collaborative releases following phase two.
