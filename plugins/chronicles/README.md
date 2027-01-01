# Chronicles

Chronicles is a Claude Code and Codex plugin that composes Foundry's standalone
engineering skills into a gated, end-to-end workflow — from broad product chartering down
to step-by-step implementation.

```text
Broad initiative → Charter → Orders
                               ↓
Requirements → Modeling → Architecture → Specification → Planning → Implementation
```

- **Standalone skills live in [Foundry's `skills/` directory](https://github.com/Francois-Esquire/foundry/blob/main/skills/README.md)** and have zero
  dependency on Chronicles. Install any of them individually with `npx skills add`.
- **Chronicles-only skills (`core`, `charter`) live here** in `plugins/chronicles/skills/`
  and orchestrate the standalone skills (materialized from Foundry's `skills/` directory via
  `bun run plugins:sync` so cached plugin installs stay self-contained), dedicated phase
  agents, read-only status scripts, and a canonical `docs/chronicles/<effort>/chronicles.md`
  continuity record.

## Install

The `plugin-marketplace` branch publishes the contents of Foundry’s `plugins/`
directory. Both clients use the same catalog and install `chronicles@foundry`.

If you registered the old marketplace from the default branch, remove that
registration before adding the new one. For a user installation, run
`claude plugin marketplace remove foundry --scope user` or
`codex plugin marketplace remove foundry`, then reinstall below.

### Claude Code

```sh
claude plugin marketplace add 'Francois-Esquire/foundry#plugin-marketplace'
claude plugin install chronicles@foundry
```

### Codex

```sh
codex plugin marketplace add Francois-Esquire/foundry --ref plugin-marketplace
codex plugin add chronicles@foundry
```

### Local checkout

From the Foundry repository root, use the local catalog in place of the
published branch. Choose the commands for your client.

```sh
claude plugin install chronicles --marketplace ./plugins
```

```sh
codex plugin marketplace add ./plugins
codex plugin add chronicles@foundry
```

For a single Claude Code session, run `claude --plugin-dir ./plugins/chronicles`.

### Individual standalone skills (any agent via `skills` CLI)

If you want one capability without Chronicles orchestration:

```sh
npx skills add Francois-Esquire/foundry --skill architecture
```

## Quick start

- **Start or continue a Chronicles effort:** invoke `/chronicles:core <effort>` (or name
  Chronicles in your prompt). Core inspects `docs/chronicles/` and routes to the right
  phase.
- **Map a broad, unresolved initiative:** invoke `/chronicles:charter` to create
  `product.md`, `charter.md`, subject `vision-<subject>.md` files, and bounded Orders.
- **Enter any phase directly:** invoke any skill directly when its governing inputs
  already exist (e.g. `/chronicles:architecture`, `/chronicles:audit`,
  `/chronicles:documentation`).

## Architecture

[plugin.json](plugin.json) follows the [Agent Plugins 1.0.0 schema](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json).
Codex presentation settings live under `extensions.com.openai`. Claude Code
reads the generated [.claude-plugin/plugin.json](.claude-plugin/plugin.json).
Both clients discover Chronicles through the [Foundry marketplace](../.claude-plugin/marketplace.json).
The bundled agents use Claude Code’s agent format.

### Chronicles-only skills

| Skill | Responsibility |
| --- | --- |
| [`core`](skills/core/SKILL.md) | Effort orientation, phase routing, handoffs, and `chronicles.md` continuity |
| [`charter`](skills/charter/SKILL.md) | Product-altitude direction (`product.md`, `charter.md`, `vision-*.md`, `roadmap.md`) and bounded Orders |

### Composed standalone skills (synced from [Foundry's `skills/` directory](https://github.com/Francois-Esquire/foundry/blob/main/skills/README.md))

| Skill | Output | Role |
| --- | --- | --- |
| [`requirements`](skills/requirements/SKILL.md) | `requirements.md` | Natural-language intent, constraints, success, and open questions |
| [`modeling`](skills/modeling/SKILL.md) | `model.md` | Technology-neutral ontology, boundaries, behavior, rules, and events |
| [`architecture`](skills/architecture/SKILL.md) | `architecture.md`, `structures.md` | Technical ownership, modules, seams, tables, types, and use cases |
| [`specification`](skills/specification/SKILL.md) | `specification.md`, `spec-NN-*.md` | Caller-first public contracts and observable acceptance |
| [`plan`](skills/plan/SKILL.md) | `plan.md`, `step-NN-*.md` | Workspace-grounded sequential Steps, Tasks, and exit gates |
| [`implementation`](skills/implementation/SKILL.md) | Code + validation report | One accepted work unit implemented in vertical behavior slices |
| [`research`](skills/research/SKILL.md) | `research.md` | Bounded factual/empirical investigation |
| [`prototype`](skills/prototype/SKILL.md) | `prototype.md` + spike | Cheapest tangible construction to test a bounded uncertainty |
| [`audit`](skills/audit/SKILL.md) | `audit.md` / `suggestions.md` / `corrections.md` | Independent adversarial review (human-invoked during orchestrated runs) |
| [`visualization`](skills/visualization/SKILL.md) | `index.html` or Markdown | Navigable visual rendering of established material |
| [`documentation`](skills/documentation/SKILL.md) | `README.md`, glossary, architecture guide | Evidence-led codebase documentation (human-invoked during orchestrated runs) |

### Agents

| Agent | Mounted skill | Responsibility |
| --- | --- | --- |
| [Orchestrator](agents/orchestrator.md) | `chronicles:core` | Sequence phases, manage context, verify handoffs, and maintain `chronicles.md` |
| [Charter](agents/charter.md) | `chronicles:charter` | Map broad product direction into bounded Orders and anchors |
| [Requirements](agents/requirements.md) | `chronicles:requirements` | Synthesize requirements |
| [Modeler](agents/modeler.md) | `chronicles:modeling` | Build technology-neutral domain model |
| [Architect](agents/architect.md) | `chronicles:architecture` | Choose concrete technical solution and structures |
| [Specifier](agents/specifier.md) | `chronicles:specification` | Define public contracts and acceptance obligations |
| [Planner](agents/planner.md) | `chronicles:plan` | Produce `plan.md` and sequential Step files |
| [Engineer](agents/engineer.md) | `chronicles:implementation` | Implement one assigned work unit |

The Orchestrator coordinates routes and gates without performing phase craft; phase
agents work within their assigned boundaries and return defects or authority questions
rather than silently resolving them. `research`, `prototype`, and `visualization` run via
`Skill` when earned; `audit` and `documentation` remain human-invoked during orchestrated
runs.

## Scripts

`scripts/` contains zero-dependency, read-only Bash helpers used by `core` and `charter`:

- `scripts/status.sh [effort]` — lists all efforts under `docs/chronicles/` or inspects
  one effort's header, current handoff, and artifacts.
- `scripts/charter.sh` — prints root Charter artifacts, Visions, Order index, and roadmap
  map.
- `scripts/artifacts.sh <effort>` — lists an effort's artifacts and status headers
  without reading `chronicles.md`.

## License

[MIT](LICENSE)
