<div align="center">

<a href="https://foundry.sh">
  <img alt="Foundry" src="packages/assets/brand/foundry.png" width="76" height="76" />
</a>

# Foundry

**Local-first TypeScript tools, skills, and libraries for working with coding agents — built from parts that come apart.**

<br />

**[Website](https://foundry.sh)** · **[Docs](https://francois-esquire.github.io/foundry/)** · **[Field Notes](https://foundry.sh/field-notes/)** · **[Agent Skills](skills/README.md)** · **[Contributing](CONTRIBUTING.md)**

<br />

[![CI](https://github.com/Francois-Esquire/foundry/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/Francois-Esquire/foundry/actions/workflows/ci.yml?query=branch%3Amain)
[![npm: @foundry.sh/marbles](https://img.shields.io/npm/v/@foundry.sh/marbles?label=%40foundry.sh%2Fmarbles&color=1c1a17)](https://www.npmjs.com/package/@foundry.sh/marbles)
[![License: MIT](https://img.shields.io/badge/license-MIT-3f3f46)](LICENSE)

</div>

---

## What's in Foundry

Foundry is a monorepo of MIT-licensed TypeScript libraries (`packages/*`) and the tools built on top of them. Each layer is strictly acyclic, Web-standard at its core, and designed to be used either through the flagship apps or as standalone building blocks.

| Project | What it does | Links |
| --- | --- | --- |
| [**Marbles**](apps/marbles/README.md) | Local TypeScript runtime, daemon, terminal Control Room, onboarding/diagnosis Wizard, and MCP server for autonomous workflows and coding agents (`@foundry.sh/marbles`). | [README](apps/marbles/README.md) · [Walkthrough](https://foundry.sh/marbles/#walkthrough) · [Primitives](https://francois-esquire.github.io/foundry/marbles/primitives) · [Solutions](https://francois-esquire.github.io/foundry/marbles/use-cases) |
| [**Portable Prompts**](packages/prompts/README.md) | Write `$skill`, `@file`, and `@"agent (agent)"` references once with the `prompt` tag and render natively for Claude Code, Codex, and Pi. | [Docs](https://francois-esquire.github.io/foundry/prompts) · [Lint rules](tooling/linting/README.md) · [VS Code extension](tooling/vscode-extension/README.md) |
| [**Spyglass**](apps/spyglass/README.md) | Fast Rust + TypeScript dependency mapper for exploring imports and package boundaries across a workspace (`@foundry.sh/spyglass`). | [README](apps/spyglass/README.md) · [Docs](https://francois-esquire.github.io/foundry/research/spyglass/start-here) · [Web scanner](https://foundry.sh/spyglass/scan/) |
| [**Works**](apps/works/README.md) | *Research* — Electron desktop harness for running sandboxed, artifact-backed Modules (`Documents`, `Sheets`, `Agentic Kit`). | [README](apps/works/README.md) · [Docs](https://francois-esquire.github.io/foundry/research/works) · [Architecture](https://francois-esquire.github.io/foundry/research/works/architecture) |
| [**Skills & Chronicles**](skills/README.md) | 15 standalone engineering skills plus the [Chronicles](plugins/chronicles/README.md) Claude Code & Codex plugin for gated Charter → Implementation workflows. | [Skills](skills/README.md) · [Chronicles](plugins/chronicles/README.md) · [`llms.txt`](https://francois-esquire.github.io/foundry/llms.txt) |

---

## Quick start

**Run Marbles** (Node.js or Bun for headless commands; Bun for the interactive Control Room):

```sh
bun add --global @foundry.sh/marbles
marbles                  # First-run onboarding wizard (works with no API key)
marbles skill install    # Installs the version-matched Marbles skill offline
```

Explore what you can assemble from Marbles' primitives in the [interactive walkthrough](https://foundry.sh/marbles/#walkthrough), the [seven Solutions](https://francois-esquire.github.io/foundry/marbles/use-cases) (Software Factory, Component Factory, Evaluation Pipelines, Skill Evolution, Codebase Stewardship, Research Pipelines, Knowledge Maintenance), and [Field Notes](https://foundry.sh/field-notes/).

**Map a TypeScript workspace with Spyglass:**

```sh
bun add --global @foundry.sh/spyglass
spyglass --help
```

**Install any standalone Foundry skill:**

```sh
npx skills add Francois-Esquire/foundry --skill <name>
```

---

## How it comes apart

<a href="https://foundry.sh">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme-hero-light.png" />
    <img alt="Foundry — Tools that come apart. On purpose." src="docs/assets/readme-hero-light.png" width="100%" />
  </picture>
</a>

The 16 shared libraries in `packages/*` follow a strict three-tier dependency graph — **Primitives** (`core`, `lib`) ← **Tools & Engines** (`assets`, `models`, `prompts`, `usage`) ← **Domains** (`workflows`, `queue`, `scheduling`, `tasks`, `agents`, `authorization`, `sandbox`, `workspaces`, `artifacts`, `modules`) — governed by [ADR-0001](docs/adr/0001-package-architecture-and-runtime-boundaries.md)–[ADR-0004](docs/adr/0004-host-owned-telemetry-and-execution-evidence.md). Every library's `.` and `./store/memory` entry points are 100% Web-standard TypeScript with zero `node:*` imports; OS adapters live under `./node` and provider integrations under `./providers/*`.

<details>
<summary><strong>Shared libraries (16 packages across 3 tiers)</strong></summary>

<br />

**Domains**

| Package | Responsibility |
| --- | --- |
| [`@foundry/agents`](packages/agents/README.md) | Agent runtime: tool-calling loop over an AI SDK model, persisted sessions, MCP servers, skills, and authorization gates. |
| [`@foundry/artifacts`](packages/artifacts/README.md) | Stable artifact identity, versioned content, blob storage, and filesystem delivery. |
| [`@foundry/authorization`](packages/authorization/README.md) | Unified authorization control plane: authority DAG grants, decidable scope lattice, restrictions, and revocable permits. |
| [`@foundry/modules`](packages/modules/README.md) | Artifact-backed Modules: packaging, installation, host capability contracts, and program supervision. |
| [`@foundry/queue`](packages/queue/README.md) | Durable job execution, concurrency pools, retries, leases, and suspensions. |
| [`@foundry/sandbox`](packages/sandbox/README.md) | Portable `Sandbox` interface and container orchestration over microVMs or an in-memory filesystem. |
| [`@foundry/scheduling`](packages/scheduling/README.md) | Recurring and future schedules that claim and dispatch each due occurrence once. |
| [`@foundry/tasks`](packages/tasks/README.md) | Task backlog with dependencies, parents, derived availability, and atomic batch commands. |
| [`@foundry/workflows`](packages/workflows/README.md) | Durable workflow runtime: composable step trees, retries, restarts, and human suspensions. |
| [`@foundry/workspaces`](packages/workspaces/README.md) | Durable registration of source directories: identity, inclusion rules, and reconciled file inventories. |

**Tools & Engines**

| Package | Responsibility |
| --- | --- |
| [`@foundry/assets`](packages/assets/README.md) | Shared brand files, fonts, Marbles examples, Prompts screenshots, and build/Vite asset helpers. |
| [`@foundry/models`](packages/models/README.md) | Unified model registry and catalog across hosted gateways and coding-agent CLI harnesses. |
| [`@foundry/prompts`](packages/prompts/README.md) | Prompt dialects for Claude Code, Codex, and Pi: reference parsing, host validation, and notation rendering. |
| [`@foundry/usage`](packages/usage/README.md) | Live provider account usage, limits, consumption, and spend across allowance, metered, and credit billing. |

**Primitives**

| Package | Responsibility |
| --- | --- |
| [`@foundry/core`](packages/core/README.md) | Dependency-free shared kernel: agent/skill/MCP declarations, reference protocol, `Storage` contract, and errors. |
| [`@foundry/lib`](packages/lib/README.md) | Shared utilities: paths, digests, canonical JSON, globs, MIME classification, `TypedEmitter`, and SQLite helpers. |

</details>

<details>
<summary><strong>Repository map</strong></summary>

```text
apps/
  marbles/         CLI, daemon, Control Room TUI, Wizard, and MCP server (@foundry.sh/marbles)
  spyglass/        Workspace analysis CLI, library, and map viewer (@foundry.sh/spyglass)
  works/           Research: Electron desktop harness for sandboxed Modules (@foundry/works)
  documentation/   Documentation site (francois-esquire.github.io/foundry)
  website/         Marketing site & Field Notes (foundry.sh)
packages/          16 shared TypeScript libraries (Domains, Tools & Engines, Primitives)
modules/           Works Modules: agentic-kit, documents, sheets
crates/            Rust workspace: foundry-paths and Spyglass crates
skills/            15 standalone agent skills
plugins/           Chronicles Claude Code & Codex plugin
examples/          Runnable examples using Foundry's packages
tooling/           Release tooling, shared tsconfig, prompt linting, and VS Code extension
docs/              Architecture Decision Records (ADRs), Context Map, and README assets
```

</details>

---

## Develop & Contribute

Use the Bun version in [package.json](package.json). Turborepo orchestrates builds, Vitest runs tests, and Cargo builds the Rust crates.

```sh
git clone https://github.com/Francois-Esquire/foundry.git
cd foundry
bun install --frozen-lockfile
```

| Surface | Command | Where |
| --- | --- | --- |
| **Docs site** | `bun run docs:dev` | [`apps/documentation/`](apps/documentation/README.md) |
| **Main website** | `bun run dev --filter=@foundry/website` | [`apps/website/`](apps/website/README.md) |
| **Marbles from source** | `bun run build --filter=@foundry.sh/marbles && bun run marbles -- --help` | [`apps/marbles/`](apps/marbles/README.md) |
| **Works desktop app** | `bun run dev --filter=@foundry/works` | [`apps/works/`](apps/works/README.md) |
| **Spyglass from source** | `bun run dev:spyglass` | [`apps/spyglass/`](apps/spyglass/README.md) |
| **Full validation** | `bun run validate` | Ultracite, Sherif, TypeScript, Knip, boundary tests, plugin sync |

See [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md), and [docs/CONTEXT-MAP.md](docs/CONTEXT-MAP.md) for setup, standards, and testing discipline.

## License

[MIT](LICENSE)
