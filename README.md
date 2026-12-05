# Foundry

[![CI](https://github.com/Francois-Esquire/foundry/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/Francois-Esquire/foundry/actions/workflows/ci.yml?query=branch%3Amain)
[![Publish](https://github.com/Francois-Esquire/foundry/actions/workflows/publish.yml/badge.svg)](https://github.com/Francois-Esquire/foundry/actions/workflows/publish.yml)
[![Website](https://img.shields.io/badge/site-foundry.sh-1c1a17)](https://foundry.sh)
[![Documentation](https://img.shields.io/badge/docs-Foundry-2563eb)](https://francois-esquire.github.io/foundry/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6-3178c6?logo=typescript&logoColor=white)](package.json)
[![Bun](https://img.shields.io/badge/Bun-1.4.5-14151a?logo=bun&logoColor=white)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Tools that come apart. On purpose.**

Foundry is an open-source collection of local-first TypeScript tools, shared libraries, and agentic engineering workflows. Everything runs on your machine, keeps its state on disk, and sends nothing anywhere unless you tell it to.

[Website](https://foundry.sh) · [Documentation](https://francois-esquire.github.io/foundry/) · [Marbles Quickstart](https://francois-esquire.github.io/foundry/marbles/get-started/quickstart/) · [Agent Skills](skills/README.md) · [`llms.txt`](https://francois-esquire.github.io/foundry/llms.txt) · [Contributing](CONTRIBUTING.md)

---

## Spotlight: Marbles

**Agentic infrastructure, unpacked.**

[Marbles](apps/marbles/README.md) (`@foundry.sh/marbles`) turns recurring engineering rituals and coding-agent loops into inspectable TypeScript. Author modules in `.foundry/marbles/` that combine deterministic commands, durable steps, workflows, schedules, monitors, and coding-agent harnesses (Claude Code, Codex, Pi, or hosted models)—then run them once from the CLI, keep the local daemon running, operate them in the terminal dashboard, or dispatch them over MCP.

```ts
// .foundry/marbles/pre-push.ts
import { agent, step, workflow } from "@foundry.sh/marbles";
import { z } from "zod";

const command = z.object({ exitCode: z.number() });
const lint = step("lint").exec("bun run lint", { check: false });
const tests = step("tests").exec("bun test", { check: false });

export const reviewer = agent({
  prompt: "Review the uncommitted changes. Do not edit files.",
});
const review = step("review").do(
  async () => (await reviewer.generate("Review `git diff HEAD`.")).text
);

const verdict = step("verdict")
  .input(z.object({ lint: command, review: z.string(), tests: command }))
  .do((input) => input);

export const prePush = workflow(
  "pre-push",
  verdict.parallel({ lint: lint(), review: review(), tests: tests() })
);
```

### Install Marbles

Requires Node.js 22.18+ or Bun 1.3.14+ (the interactive terminal dashboard requires Bun):

```sh
bun add --global @foundry.sh/marbles
marbles trigger pre-push
```

### What Marbles gives you

- **Composable primitives** — `step`, `workflow`, `agent`, `session`, `monitor`, `schedule`, `observe`, and `durable` in plain TypeScript.
- **Human-in-the-loop control** — pause any run with `run.ask.approval(...)`, inspect live output and cost in the terminal dashboard, and keep authority explicit through `@foundry/authorization`.
- **Quota-aware routing** — inspect live provider usage (`usage.share(...)`) and route work across Claude Code, Codex, Pi, and hosted gateways.
- **Multiple entry surfaces** — standalone CLI, background daemon, OpenTUI dashboard, MCP server (`marbles mcp`), or embedded engine in Bun/Node programs.
- **Portable prompt tooling** — the `prompt` template tag exported from `@foundry.sh/marbles` (rendered across Claude Code, Codex, Pi, and direct API models via `@foundry/prompts`) with reference checking, [lint rules](tooling/linting/README.md), and a [VS Code extension](tooling/vscode-extension/README.md).

Read more: [Marbles README](apps/marbles/README.md) · [Marbles Docs](https://francois-esquire.github.io/foundry/marbles/) · [Prompts Docs](https://francois-esquire.github.io/foundry/prompts/) · [Software Factory Guide](https://francois-esquire.github.io/foundry/marbles/use-cases/software-factory/)

---

## Research Projects

Alongside Marbles, Foundry explores local-first application harnesses and codebase cartography in the open. Both research projects live in this repository so they can share architecture, libraries, and lessons directly.

| Project | Status | What it explores | Read more |
| --- | --- | --- | --- |
| [**Works**](apps/works/README.md) | Research (private) | An Electron desktop harness and control plane for authoring, governing, and running sandboxed micro-app **Modules** (with sample modules for [Documents](modules/documents/README.md) and [Sheets](modules/sheets/README.md) over a shared [Agentic Kit](modules/agentic-kit/README.md)). | [README](apps/works/README.md) · [Docs](https://francois-esquire.github.io/foundry/research/works/) · [Phase 1 Spec](apps/works/docs/PHASE-ONE.md) |
| [**Spyglass**](apps/spyglass/README.md) | Research / Alpha (`@foundry.sh/spyglass`) | TypeScript workspace analysis as a CLI, library, Rust core (`crates/spyglass-*`), and local interactive map viewer—packages as islands, files as settlements, and dependencies as sea routes. | [README](apps/spyglass/README.md) · [Docs](https://francois-esquire.github.io/foundry/research/spyglass/) · [Live Map of Foundry](https://francois-esquire.github.io/foundry/research/spyglass/examples/) |

---

## Shared Libraries

Marbles and Works are assembled from focused, private TypeScript packages organized into three strictly acyclic tiers (see [ADR-0001](docs/adr/0001-package-architecture-and-runtime-boundaries.md) and the [Context Map](docs/CONTEXT-MAP.md)). Their `.` and `./store/memory` entry points stay 100% Web-standard TypeScript with zero `node:*` imports; OS and filesystem adapters live under `./node` and provider integrations under `./providers/*`.

### Domains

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

### Tools & Engines

| Package | Responsibility |
| --- | --- |
| [`@foundry/models`](packages/models/README.md) | Unified model registry and catalog across hosted gateways and coding-agent CLI harnesses. |
| [`@foundry/prompts`](packages/prompts/README.md) | Prompt dialects for Claude Code, Codex, and Pi: reference parsing, host validation, and notation rendering. |
| [`@foundry/usage`](packages/usage/README.md) | Live provider account usage, limits, consumption, and spend across allowance, metered, and credit billing. |

### Primitives

| Package | Responsibility |
| --- | --- |
| [`@foundry/core`](packages/core/README.md) | Dependency-free shared kernel: agent/skill/MCP declarations, reference protocol, `Storage` contract, and errors. |
| [`@foundry/lib`](packages/lib/README.md) | Shared utilities: paths, digests, canonical JSON, globs, MIME classification, `TypedEmitter`, and SQLite helpers. |

---

## Agentic Engineering & Ecosystem

Foundry ships first-class artifacts for coding agents alongside its human documentation:

- **Standalone Agent Skills ([`skills/`](skills/README.md))** — 14 self-contained skills (`foundry`, `marbles`, `test-discipline`, plus the 11 engineering skills `requirements`, `modeling`, `architecture`, `specification`, `plan`, `implementation`, `research`, `prototype`, `audit`, `visualization`, and `documentation`) ready for Claude Code, Codex, and compatible harnesses:
  ```sh
  npx skills add Francois-Esquire/foundry --skill marbles
  ```
- **Chronicles Plugin ([`plugins/chronicles/`](plugins/chronicles/README.md))** — a Claude Code and Codex plugin composing those skills into a gated Charter → Orders → Requirements → Modeling → Architecture → Specification → Planning → Implementation workflow.
- **Machine-Readable Docs** — the Blume documentation site automatically publishes [`llms.txt`](https://francois-esquire.github.io/foundry/llms.txt), [`llms-full.txt`](https://francois-esquire.github.io/foundry/llms-full.txt), [`skill.md`](https://francois-esquire.github.io/foundry/skill.md), raw `.md` mirrors for every page, [`agent-readability.json`](https://francois-esquire.github.io/foundry/agent-readability.json), and `/.well-known/agent-skills/index.json`.
- **Prompt Tooling & Examples** — [lint rules](tooling/linting/README.md) (ESLint, Oxlint, Biome), a [VS Code extension](tooling/vscode-extension/README.md), [Rust crates](crates/README.md) (`foundry-paths`, `spyglass-*`), and the [Foundry Agent Harness example](examples/foundry-agent-harness/README.md).

---

## Repository Map

```text
apps/
  marbles/         Standalone CLI, daemon, TUI dashboard, and MCP server (@foundry.sh/marbles)
  works/           Research: Electron desktop harness for sandboxed Modules (@foundry/works)
  spyglass/        Research: Workspace analysis CLI, library, and map viewer (@foundry.sh/spyglass)
  documentation/   Blume documentation site (francois-esquire.github.io/foundry)
  website/         Astro marketing site (foundry.sh)
packages/          15 shared TypeScript libraries (Domains, Tools/Engines, Primitives)
modules/           Works Modules: agentic-kit, documents, sheets
crates/            Rust workspace: foundry-paths and Spyglass core/FS/SDK/TS crates
skills/            14 standalone agent skills installable via `npx skills add`
plugins/           Chronicles Claude Code & Codex plugin
examples/          Runnable examples using Foundry's published packages
tooling/           Release tooling, shared tsconfig, prompt linting, and VS Code extension
docs/              Architecture Decision Records (ADRs) and Context Map
```

---

## Websites & Local Development

Foundry uses Bun (`1.4.5`), Turborepo, Vitest, and Cargo (for Rust crates).

```sh
git clone https://github.com/Francois-Esquire/foundry.git
cd foundry
bun install --frozen-lockfile
```

| Surface | Command | Where it lives |
| --- | --- | --- |
| **Documentation site (Blume)** | `bun run docs:dev` | [`apps/documentation/`](apps/documentation/README.md) → [francois-esquire.github.io/foundry](https://francois-esquire.github.io/foundry/) |
| **Main website (Astro)** | `bun run dev --filter=@foundry/website` | [`apps/website/`](apps/website/README.md) → [foundry.sh](https://foundry.sh) |
| **Marbles from source** | `bun run build --filter=@foundry.sh/marbles && bun run marbles -- --help` | [`apps/marbles/`](apps/marbles/README.md) |
| **Works desktop app** | `bun run dev --filter=@foundry/works` | [`apps/works/`](apps/works/README.md) |
| **Spyglass from source** | `bun run dev:spyglass` | [`apps/spyglass/`](apps/spyglass/README.md) |
| **Full validation** | `bun run validate` | Lint/format (Ultracite), deps (Sherif), typecheck, dead code (Knip), boundary tests, plugin sync |

### Versioning & Releases

Public packages release independently on npm: `@foundry.sh/marbles` (`0.0.4`) and `@foundry.sh/spyglass` (`0.0.3`). Both are alpha on `0.0.x`, with breaking changes allowed until the `0.1.0` API milestone. Shared libraries in `packages/*` and Foundry Works remain private workspace packages.

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) for contributor setup, repository standards, testing discipline, and release procedures.

## License

[MIT](LICENSE)
