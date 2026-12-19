<div align="center">

<a href="https://foundry.sh">
  <img alt="Foundry home" src="packages/assets/brand/foundry.png" width="84" height="84" />
</a>

# Foundry

Foundry builds Marbles, a local TypeScript runtime for workflows that use coding agents.<br />
The MIT-licensed libraries behind it live in this repository.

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

Write a code review as a TypeScript workflow in `.foundry/marbles/`. A step can run your tests, ask a coding agent to read the diff, or pause for approval. [Marbles](apps/marbles/README.md) keeps the run history on disk.

Run a workflow once from the CLI or leave the daemon running for schedules and monitors. Use the terminal dashboard to inspect runs and approvals, or trigger work from an MCP client. Save this as `.foundry/marbles/assess.ts`:

```ts
import { agent, artifact, feed, monitor, step } from "@foundry.sh/marbles";

export const brief = artifact({ name: "brief", type: "text/markdown" });
export const triage = agent({ provider: "codex", prompt: "Check incidents." });

export const assess = step("assess", async () => {
  const { text } = await triage.generate("Check log.");
  await artifact.write(brief, { "brief.md": text });
  await feed.post({ artifact: brief, title: "Incident brief" });
});

export const watch = monitor("incidents.md").every("1m").do(() => assess.with({}));
```

### What you do by hand → In Marbles

| By hand | In Marbles |
| --- | --- |
| Run lint, tests, and ask an agent to review a diff | Compose three steps with `workflow().parallel({ ... }).next(verdict)` |
| Try an agent edit in an isolated checkout | `workflow().config({ worktree: true })` or `worktree.create(...)` |
| Switch harnesses when Claude's weekly quota runs low | `usage.share("claude-code")` + `reviewer.extend({ provider })` |
| Pause before a risky push or release | `await run.ask.approval({ title })` |
| Resume a long agent conversation across runs | `await reviewer.session({ session: ref })` |

### Quickstart

The Marbles CLI runs on Node.js or Bun. The terminal dashboard requires Bun.

```sh
bun add --global @foundry.sh/marbles
marbles --help
```

The [first automation guide](https://francois-esquire.github.io/foundry/marbles/get-started/quickstart) starts with a step you can run without a model account. To run the incident example above, [set up Codex](https://francois-esquire.github.io/foundry/marbles/get-started/installation), save the file in your project, and run `marbles trigger assess`.

To install the Marbles skill for your coding agent:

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

[Marbles README](apps/marbles/README.md) · [Docs](https://francois-esquire.github.io/foundry/marbles) · [Workflows](https://francois-esquire.github.io/foundry/marbles/core/workflows) · [Software Factory](https://francois-esquire.github.io/foundry/marbles/use-cases/software-factory) · [API Reference](https://francois-esquire.github.io/foundry/marbles/reference/api)

---

## Portable prompts

Import the `prompt` tag from `@foundry.sh/marbles` to refer to a skill as `$skill`, a file as `@file`, or an agent as `@"agent (agent)"`. When a session opens, Marbles renders those references for Claude Code, Codex, Pi, or a direct API model.

The [prompt library](packages/prompts/README.md) implements the dialects. The [lint rules](tooling/linting/README.md) check references, and the [VS Code extension](tooling/vscode-extension/README.md) highlights them as you write.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="packages/assets/screenshots/prompts/harnesses-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="packages/assets/screenshots/prompts/harnesses-light.png" />
    <img alt="Portable prompt references highlighted in VS Code for Claude Code, Codex, and Pi" src="packages/assets/screenshots/prompts/harnesses-light.png" width="88%" />
  </picture>
</p>

[Prompts Docs](https://francois-esquire.github.io/foundry/prompts) · [Editor Support](https://francois-esquire.github.io/foundry/prompts/editor) · [Linting](https://francois-esquire.github.io/foundry/prompts/lint)

---

## Foundry Research

Works runs desktop apps in sandboxes. Spyglass maps the packages and files in a TypeScript workspace.

| Project | Status | What it explores | Links |
| --- | --- | --- | --- |
| [**Works**](apps/works/README.md) | Private workspace app | An Electron app for building and running sandboxed Modules, including [Documents](modules/documents/README.md) and [Sheets](modules/sheets/README.md) over [Agentic Kit](modules/agentic-kit/README.md). | [README](apps/works/README.md) · [Docs](https://francois-esquire.github.io/foundry/research/works) · [Architecture](https://francois-esquire.github.io/foundry/research/works/architecture) |
| [**Spyglass**](apps/spyglass/README.md) | [![npm: @foundry.sh/spyglass](https://img.shields.io/npm/v/@foundry.sh/spyglass?label=%40foundry.sh%2Fspyglass&color=1c1a17)](https://www.npmjs.com/package/@foundry.sh/spyglass) | Follow imports across a TypeScript workspace and see which files depend on a package. | [Explore Foundry's map](https://francois-esquire.github.io/foundry/research/spyglass/try-it-out) · [Scan a public GitHub repository](https://foundry.sh/spyglass/scan/) · [Scan a local checkout](https://francois-esquire.github.io/foundry/research/spyglass/start-here) |

---

## How it comes apart

<a href="https://foundry.sh">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme-hero-light.png" />
    <img alt="Foundry — Tools that come apart. On purpose." src="docs/assets/readme-hero-light.png" width="100%" />
  </picture>
</a>

Foundry is structured into strictly acyclic tiers ([ADR-0001](docs/adr/0001-package-architecture-and-runtime-boundaries.md), [ADR-0002](docs/adr/0002-unified-authorization-control-plane.md), [ADR-0003](docs/adr/0003-domain-crud-and-store-conventions.md)). Every library's `.` and `./store/memory` entry points are 100% Web-standard TypeScript with zero `node:*` imports. Portable utilities such as the core path resolver also run on Deno. OS adapters live under `./node` and provider integrations under `./providers/*`.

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
<summary><strong>Agentic engineering — 15 standalone skills, Chronicles plugin & machine-readable docs</strong></summary>

<br />

- **Standalone Skills ([`skills/`](skills/README.md))** — 15 self-contained skills (`foundry`, `marbles`, `test-discipline`, `vibe-check`, `requirements`, `modeling`, `architecture`, `specification`, `plan`, `implementation`, `research`, `prototype`, `audit`, `visualization`, `documentation`), installable individually via `npx skills add Francois-Esquire/foundry --skill <name>`.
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
skills/            15 standalone agent skills installable via `npx skills add`
plugins/           Chronicles Claude Code & Codex plugin
examples/          Runnable examples using Foundry's published packages
tooling/           Release tooling, shared tsconfig, prompt linting, and VS Code extension
docs/              Architecture Decision Records (ADRs), Context Map, and README assets
```

</details>

---

## Develop & Contribute

Use the Bun version in the root [package.json](package.json). Turborepo runs workspace commands, Vitest runs tests, and Cargo builds the Rust crates.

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

Marbles and Spyglass are available on npm. Works and the shared libraries in `packages/*` are private workspace packages.

See [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md), and [docs/CONTEXT-MAP.md](docs/CONTEXT-MAP.md) for setup, standards, testing discipline, and release procedures.

## License

[MIT](LICENSE)
