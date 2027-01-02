# Context Map

See [ADR-0001](./adr/0001-package-architecture-and-runtime-boundaries.md) for package tiers and runtime boundaries, [ADR-0002](./adr/0002-unified-authorization-control-plane.md) for the unified authorization control plane, [ADR-0003](./adr/0003-domain-crud-and-store-conventions.md) for domain CRUD, store port, error, timestamp, and concurrency conventions, and [ADR-0004](./adr/0004-host-owned-telemetry-and-execution-evidence.md) for host-owned telemetry, analytics, and execution evidence.

## Contexts

### Primitives

- **Core** (`packages/core`): shared kernel of identifiers, error contracts, and cross-context reference protocols
- **Lib** (`packages/lib`): application-agnostic utilities shared across contexts

### Tools / Engines

- **Assets** (`packages/assets`): shared brand files, fonts, Marbles examples, Prompts screenshots, and build/Vite asset helpers
- [Prompts](../packages/prompts/CONTEXT.md): reads, checks, and writes prompts across CLI harness dialects
- [Usage](../packages/usage/CONTEXT.md): observes and reports provider account limits, consumption, charges, and spend
- **Models** (`packages/models`): unified model catalog and provider access across remote providers and CLI harnesses

### Domains

- [Authorization](../packages/authorization/CONTEXT.md): unified authorization control plane of authority DAG grants, decidable scope lattice, guardrails, and revocable permits
- **Workspaces** (`packages/workspaces`): durable catalog over an authoritative workspace source
- **Artifacts** (`packages/artifacts`): stable artifact identity, versioned content, and directly usable files
- [Events](../packages/events/README.md) owns subscriptions, pending deliveries, retries, leases and receiver settlement. Producers describe facts inside their own commits. Hosts own authority, schema installation and execution context.
- **Tasks** (`packages/tasks`): task backlog tracking what there is to do, what is ready, and what is done
- **Modules** (`packages/modules`): workspace module contracts, registry, packaging, and composition
- **Agents** (`packages/agents`): agent harnesses, sessions, authorization, skills, and tools
- [Sandbox](../packages/sandbox/CONTEXT.md): portable, OS-agnostic sandbox execution surface and durable container orchestration across local, cloud, and virtual drivers
- **Workflows** (`packages/workflows`): multi-step durable workflows and step hooks
- [Queue](../packages/queue/CONTEXT.md): durable job execution, concurrency pools, retries, leases, and suspensions
- [Scheduling](../packages/scheduling/CONTEXT.md): recurring and future schedules that dispatch each due occurrence once

### Applications

- [Marbles](../apps/marbles/CONTEXT.md): composable local automation host with agent judgment
- [Works](../apps/works/docs/CONTEXT.md): Foundry Works desktop application for authoring and running workspace modules
- [Spyglass](../apps/spyglass/CONTEXT.md): scans TypeScript workspaces into structural datasets, lenses, and viewers

## Relationships

- **Domains → Tools / Engines → Primitives**: dependency direction is strictly acyclic across tiers (`Primitives` ← `Tools / Engines` ← `Domains`); tools never depend on domains, and shared contracts move down to `Core`
- **Core (Shared Kernel)**: provides shared primitives to every context; `@foundry/core/agents` holds the reference vocabulary shared among `Prompts`, `Agents`, and `Models`
- **Workspaces → Artifacts → Modules**: `Artifacts` gives stable identity and versioned content to entries cataloged by `Workspaces`; `Modules` composes `Artifacts` and `Sandbox` into runnable workspace modules
- **Scheduling → Queue → Workflows**: `Scheduling` claims due occurrences and dispatches them as jobs into `Queue`; `Workflows` executes multi-step `Workflow` and `Step` runs on `Queue` through a queue handler
- **Authorization ← Agents, Modules, Workflows, Hosts**: `Authorization` owns grants, approval quorums, restrictions, invocation claims, and revocable permits; domain runtimes and hosts consume its control plane rather than duplicating authorization stores
- **Marbles → Domains, Tools / Engines**: composes `Authorization`, `Workspaces`, `Artifacts`, `Tasks`, `Agents`, `Sandbox`, `Queue`, `Scheduling`, `Workflows`, `Models`, `Prompts`, and `Usage` behind local host facades; each Marbles `ProviderPlugin` translates one configured provider instance (`antigravity`, `claude-code`, `codex`, `cursor`, `gateway`, `hermes`, `opencode`, `pi`, `vercel`) across `@foundry/models/providers/*`, `@foundry/prompts/providers/*`, and `@foundry/usage/providers/*` under the same instance id while preserving billing provider and identity in `Usage`
- **Works → Authorization, Artifacts, Modules, Agents, Sandbox, Queue, `@foundry.sh/marbles`**: composes workspace modules, artifacts, authorization, agent runs, queues, sandboxes, and the embedded Marbles engine into a desktop host
- **Spyglass → Workspaces (scanned subjects)**: analyzes TypeScript workspaces read-only into datasets, projections, and lenses
