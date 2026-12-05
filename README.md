<div align="center">

<a href="https://foundry.sh">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme-hero-light.png" />
    <img alt="Foundry — Tools that come apart. On purpose." src="docs/assets/readme-hero-light.png" width="100%" />
  </picture>
</a>

<br />
<br />

Local-first TypeScript tools, shared libraries, and agentic engineering skills.<br />
Everything runs on your machine, keeps its state on disk, and sends nothing anywhere unless you tell it to.

<br />

**[Website](https://foundry.sh)** · **[Documentation](https://francois-esquire.github.io/foundry/)** · **[Quickstart](https://francois-esquire.github.io/foundry/marbles/get-started/quickstart)** · **[Agent Skills](skills/README.md)** · **[`llms.txt`](https://francois-esquire.github.io/foundry/llms.txt)** · **[Contributing](CONTRIBUTING.md)**

<br />

[![CI](https://github.com/Francois-Esquire/foundry/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/Francois-Esquire/foundry/actions/workflows/ci.yml?query=branch%3Amain)
[![npm: @foundry.sh/marbles](https://img.shields.io/npm/v/@foundry.sh/marbles?label=%40foundry.sh%2Fmarbles&color=1c1a17)](https://www.npmjs.com/package/@foundry.sh/marbles)
[![Documentation](https://img.shields.io/badge/docs-Blume-3f3f46)](https://francois-esquire.github.io/foundry/)
[![License: MIT](https://img.shields.io/badge/license-MIT-3f3f46)](LICENSE)

</div>

---

## Marbles

**Agentic infrastructure, unpacked.**

[Marbles](apps/marbles/README.md) (`@foundry.sh/marbles`) turns recurring engineering rituals and coding-agent loops into inspectable TypeScript under `.foundry/marbles/`. Combine deterministic shell steps, durable workflows, schedules, monitors, human approval gates, and coding-agent harnesses (Claude Code, Codex, Pi, or hosted models)—then run them once from the CLI, keep the daemon running, operate them in the terminal dashboard, or dispatch them over MCP.

```ts
// .foundry/marbles/assess.ts
import { agent, artifact, feed, monitor, step } from "@foundry.sh/marbles";

export const brief = artifact({ name: "brief", type: "text/markdown" });
export const triage = agent({ provider: "codex", prompt: "Check incidents." });

export const assess = step("assess").do(async () => {
  const { text } = await triage.generate("Check log.");
  await feed.artifact(brief, { "brief.md": text });
});

export const watch = monitor("incidents.md").every("1m").do(() => assess());
```

### What you do by hand → In Marbles

| By hand | In Marbles |
| --- | --- |
| Run lint, tests, and ask an agent to review a diff | Compose three steps under `verdict.parallel(...)` |
| Try an agent edit in an isolated checkout | `workflow().config({ worktree: true })` or `workspace.current.git.withWorktree(...)` |
| Switch harnesses when Claude's weekly quota runs low | `usage.share("claude-code")` + `reviewer.extend({ provider })` |
| Pause before a risky push or release | `await run.ask.approval({ title })` |
| Resume a long agent conversation across runs | `await reviewer.session({ session: ref })` |

### Quickstart

**In your terminal** *(Node.js 22.18+ or Bun 1.3.14+; interactive TUI dashboard requires Bun)*:

```sh
bun add --global @foundry.sh/marbles
marbles trigger assess
```

**For your coding agent** *(Claude Code, Codex, and compatible harnesses)*:

```sh
npx skills add Francois-Esquire/foundry --skill marbles
```

Or point any agent directly at [`llms.txt`](https://francois-esquire.github.io/foundry/llms.txt) or [`skill.md`](https://francois-esquire.github.io/foundry/skill.md).

<br />

<p align="center">
  <img alt="Marbles OpenTUI dashboard showing live provider usage limits and model list prices across Claude Code, Codex, Vercel, and Pi" src="apps/marbles/stories/screenshots/provider-usage.png" width="88%" />
  <br />
  <sub>The Marbles terminal dashboard: live provider quota windows, spend tracking, and model pricing across harnesses.</sub>
</p>

[Marbles README](apps/marbles/README.md) · [Docs](https://francois-esquire.github.io/foundry/marbles) · [Core Pillars](https://francois-esquire.github.io/foundry/marbles/core/workflows) · [Software Factory](https://francois-esquire.github.io/foundry/marbles/use-cases/software-factory) · [API Reference](https://francois-esquire.github.io/foundry/marbles/reference/api)

---

## Portable Prompts

Author dialect-independent prompts once with the `prompt` template tag exported from `@foundry.sh/marbles` (`$skill`, `@file`, `@"agent (agent)"`), and render them automatically in the notation each harness expects—Claude Code, Codex, Pi, or direct API models—backed by [`@foundry/prompts`](packages/prompts/README.md), [lint rules](tooling/linting/README.md), and a [VS Code extension](tooling/vscode-extension/README.md).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/documentation/prompts/images/harnesses-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="apps/documentation/prompts/images/harnesses-light.png" />
    <img alt="Portable prompt references highlighted in VS Code for Claude Code, Codex, and Pi" src="apps/documentation/prompts/images/harnesses-light.png" width="88%" />
  </picture>
</p>

[Prompts Docs](https://francois-esquire.github.io/foundry/prompts) · [Editor Support](https://francois-esquire.github.io/foundry/prompts/editor) · [Linting](https://francois-esquire.github.io/foundry/prompts/lint)

---

## Foundry Research

Alongside Marbles, Foundry explores local-first application harnesses and codebase cartography in the open. Both projects live in this repository so they share architecture, libraries, and lessons directly.

| Project | Status | What it explores | Links |
| --- | --- | --- | --- |
| [**Works**](apps/works/README.md) | Research *(private)* | An Electron desktop harness and control plane for authoring, governing, and running sandboxed micro-app **Modules**—including [Documents](modules/documents/README.md) and [Sheets](modules/sheets/README.md) over [Agentic Kit](modules/agentic-kit/README.md). | [README](apps/works/README.md) · [Docs](https://francois-esquire.github.io/foundry/research/works) · [Architecture](https://francois-esquire.github.io/foundry/research/works/architecture) |
| [**Spyglass**](apps/spyglass/README.md) | Research / Alpha *(`@foundry.sh/spyglass`)* | Read-only TypeScript workspace analysis as a CLI, library, Rust core ([`crates/spyglass-*`](crates/README.md)), and local browser map where packages are islands, files are settlements, and dependencies are sea routes. | [README](apps/spyglass/README.md) · [Docs](https://francois-esquire.github.io/foundry/research/spyglass) · [Live Map of Foundry](https://francois-esquire.github.io/foundry/research/spyglass/examples) |

---

## How It Comes Apart

Foundry is structured into strictly acyclic tiers ([ADR-0001](docs/adr/0001-package-architecture-and-runtime-boundaries.md), [ADR-0002](docs/adr/0002-unified-authorization-control-plane.md), [ADR-0003](docs/adr/0003-domain-crud-and-store-conventions.md)). Every library's `.` and `./store/memory` entry points are 100% Web-standard TypeScript with zero `node:*` imports; OS adapters live under `./node` and provider integrations under `./providers/*`.

```mermaid
flowchart TB
  subgraph Apps["Applications"]
    marbles["Marbles (@foundry.sh/marbles)"]
    works["Works (apps/works)"]
    spyglass["Spyglass (@foundry.sh/spyglass + crates/spyglass-*)"]
  end

  subgraph Domains["Domains (packages/*)"]
    exec["workflows · queue · scheduling · tasks"]
    ai["agents · authorization · sandbox"]
    content["workspaces · artifacts · modules"]
  end

  subgraph Tools["Tools & Engines (packages/*)"]
    engines["models · prompts · usage"]
  end

  subgraph Primitives["Primitives (packages/*)"]
    prim["core · lib"]
  end

  marbles --> Domains
  marbles --> Tools
  works --> Domains
  Domains --> Tools
  Domains --> Primitives
  Tools --> Primitives
```

<details>
<summary><strong>Shared libraries (15 packages across 3 tiers)</strong></summary>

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
<summary><strong>Agentic engineering — 14 standalone skills, Chronicles plugin & machine-readable docs</strong></summary>

<br />

- **Standalone Skills ([`skills/`](skills/README.md))** — 14 self-contained skills (`foundry`, `marbles`, `test-discipline`, `requirements`, `modeling`, `architecture`, `specification`, `plan`, `implementation`, `research`, `prototype`, `audit`, `visualization`, `documentation`), installable individually via `npx skills add Francois-Esquire/foundry --skill <name>`.
- **Chronicles Plugin ([`plugins/chronicles/`](plugins/chronicles/README.md))** — Claude Code and Codex plugin composing the standalone engineering skills into a gated Charter → Orders → Requirements → Modeling → Architecture → Specification → Planning → Implementation workflow.
- **Machine-Readable Docs** — the Blume site publishes [`llms.txt`](https://francois-esquire.github.io/foundry/llms.txt), [`llms-full.txt`](https://francois-esquire.github.io/foundry/llms-full.txt), [`skill.md`](https://francois-esquire.github.io/foundry/skill.md), raw `.md` mirrors for every page, [`agent-readability.json`](https://francois-esquire.github.io/foundry/agent-readability.json), and [`/.well-known/agent-skills/index.json`](https://francois-esquire.github.io/foundry/.well-known/agent-skills/index.json).
- **Examples & Rust Crates** — [Foundry Agent Harness](examples/foundry-agent-harness/README.md) and the [Rust Cargo workspace](crates/README.md) (`foundry-paths`, `spyglass-*`).

</details>

<details>
<summary><strong>Repository map</strong></summary>

```text
apps/
  marbles/         Standalone CLI, daemon, TUI dashboard, and MCP server (@foundry.sh/marbles)
  works/           Research: Electron desktop harness for sandboxed Modules (@foundry/works)
  spyglass/        Research: Workspace analysis CLI, library, and map viewer (@foundry.sh/spyglass)
  documentation/   Blume documentation site (francois-esquire.github.io/foundry)
  website/         Astro marketing site (foundry.sh)
packages/          15 shared TypeScript libraries (Domains, Tools & Engines, Primitives)
modules/           Works Modules: agentic-kit, documents, sheets
crates/            Rust workspace: foundry-paths and Spyglass core/FS/SDK/TS crates
skills/            14 standalone agent skills installable via `npx skills add`
plugins/           Chronicles Claude Code & Codex plugin
examples/          Runnable examples using Foundry's published packages
tooling/           Release tooling, shared tsconfig, prompt linting, and VS Code extension
docs/              Architecture Decision Records (ADRs), Context Map, and README assets
```

</details>

---

## Develop & Contribute

Foundry uses **Bun `1.4.5`**, **Turborepo**, **Vitest**, and **Cargo** (for Rust crates).

```sh
git clone https://github.com/Francois-Esquire/foundry.git
cd foundry
bun install --frozen-lockfile
```

| Surface | Command | Where |
| --- | --- | --- |
| **Docs site (Blume)** | `bun run docs:dev` | [`apps/documentation/`](apps/documentation/README.md) |
| **Main website (Astro)** | `bun run dev --filter=@foundry/website` | [`apps/website/`](apps/website/README.md) |
| **Marbles from source** | `bun run build --filter=@foundry.sh/marbles && bun run marbles -- --help` | [`apps/marbles/`](apps/marbles/README.md) |
| **Works desktop app** | `bun run dev --filter=@foundry/works` | [`apps/works/`](apps/works/README.md) |
| **Spyglass from source** | `bun run dev:spyglass` | [`apps/spyglass/`](apps/spyglass/README.md) |
| **Full validation** | `bun run validate` | Ultracite, Sherif, TypeScript, Knip, boundary tests, plugin sync |

Public packages release independently on npm (`@foundry.sh/marbles` `0.0.4`, `@foundry.sh/spyglass` `0.0.3` — both `0.0.x` alphas); shared libraries in `packages/*` and Foundry Works remain private workspace packages.

See [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md), and [docs/CONTEXT-MAP.md](docs/CONTEXT-MAP.md) for setup, standards, testing discipline, and release procedures.

## License

[MIT](LICENSE)
