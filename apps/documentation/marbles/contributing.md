---
title: Contributing
description: Build, test, and package Marbles from the Foundry repository, understand source ownership, and maintain skills and documentation.
seo:
  title: Contributing to Marbles
---

From the Foundry repository root:

```sh
bun install --frozen-lockfile
bun run build --filter=@foundry.sh/marbles
bun run --cwd=apps/marbles typecheck
bun run check
bun run --cwd=apps/marbles test
bun run --cwd=apps/marbles test:package
```

## Source ownership

| Location | Responsibility |
| --- | --- |
| `src/lib/` | The engine, registry, resource managers, and execution. Imports no code from the authoring or CLI layers. Published as `@foundry.sh/marbles/lib`. |
| `src/authoring/` | Builders and prebuilt steps. Collects declarations in the catalog used by the CLI. |
| `src/workspace/` | Hosts one workspace: discovers automation modules (`source.ts`), creates starters, and ties them together in `host.ts`. |
| `src/process/` | The Marbles process: the daemon, its client, and the engine generation that hosts every attached workspace, with the switch from one generation to the next. |
| `src/cli.ts`, `src/create.ts` | Starts the CLI or dashboard, builds the engine, and copies the catalog into it. |

These paths are under `apps/marbles/`. One tsdown build emits the entry points
with shared chunks, so modules and the CLI use the same catalog.
`bun run marbles` runs the built `dist/cli.js`; rebuild before checking it.

The default tests mock provider operations. One Vitest run covers the
library, the engine and the terminal views; it runs on Bun, which OpenTUI's
renderer needs.
Package checks separately install a tarball into a temporary consumer project
and exercise the library, declarations, and CLI. They also load a module
outside any project installation and run a deterministic step without
providers on `PATH`. They require registry access.

The [contributor guide](https://github.com/Francois-Esquire/foundry/blob/main/CONTRIBUTING.md)
covers repository checks, release PRs, and approval-gated publishing. Release Please
prepares Marbles release notes, including changes to its bundled libraries.

## Build a distributable package

From the Foundry repository root, build the package and write its archive
outside the checkout:

```sh
bun install --frozen-lockfile
bun run build --filter=@foundry.sh/marbles
cd apps/marbles
bun pm pack --ignore-scripts --filename /tmp/foundry.sh-marbles.tgz
```

Distribute that archive for [standalone installation](/marbles/get-started/installation).
`--ignore-scripts` avoids a second build after the explicit build above.
The archive includes declarations, the CLI, and bundled Foundry libraries;
third-party runtime dependencies install from its manifest. This creates a
local archive and does not publish a release.

## Skills

Project skills for coding agents live in the top-level `skills/` directory, one
folder per skill with a `SKILL.md`, laid out for the
[skills CLI](https://github.com/vercel-labs/skills)
(`npx skills add Francois-Esquire/foundry --skill marbles`). A skill is
self-contained: an installed copy cannot read this repository, so
`skills/marbles/` ships a hand-curated `SKILL.md` plus `references/api.md` and
`references/patterns.md`. Public docs and current source own the supported
contract; update `skills/marbles/` alongside them when the public API or
patterns change. During `build`, `apps/marbles/scripts/prepare-distribution.ts`
copies `skills/marbles/` into the package, stamps the package version into
`SKILL.md`, and writes `llms.txt`; `marbles skill install` copies that bundled
skill into a workspace offline.
The repository's own `.agents/skills` and `skills-lock.json` are skills
installed *from* elsewhere and are managed by the CLI, not by hand.

## Documentation

Blume and its configuration live in the `apps/documentation/` package. Marbles
pages live in `apps/documentation/marbles`; `blume.config.ts` selects the published content
and `marbles/meta.ts` orders it. `Marbles`, `Prompts`, and `Research` (a dropdown
containing Overview, Works, and Spyglass) are header tabs, each scoped to its own folder. The home page is the custom `pages/index.astro`, rendered
without a sidebar; its links are not covered by `docs:check`, so confirm them
against the built site.

Each Marbles section has one job:

- **Get Started** guides setup (`.foundry/marbles/index.ts`), a first
  automation, schedules/monitors and the outer loop, and the dashboard.
- **Primitives** (`primitives.md`) is the programming model: the 22 authoring
  primitives in seven families, what each is for, and how they compose. The
  other 8 of the 30 runtime exports (four error classes and the budget helpers)
  are listed in Reference.
- **Concepts** covers ethos, continuous loops, working with agents, budgets and
  routing, durability, and security.
- **Solutions** (`use-cases/`) holds complete systems, each with the same
  sections in the same order (problem, outcome, primitives, composition,
  observing, where people decide, failure and recovery, run and adapt), plus
  smaller recipes.
- **Dashboard (TUI)** explains operating the terminal app.
- **Core guides** (`core/`) explain each area in depth across eight pillars
  (`Workflows`, `Triggers`, `Runtime`, `Agents`, `Environments`, `Tasks`,
  `Artifacts`, `Configuration`).
- **Reference** holds exact API, CLI, MCP, Testing, Embedding, Operations, and
  Roadmap documentation.

A section heading does not need a duplicate child landing page. Software
Factory's first page explains its specific workflow and prerequisites.
Tutorials state the outcome, required setup, files to create, how to verify
success, and the next extension. Shared setup has one canonical home.

Safety and dry-run boundaries live in `reference/operations/safety.mdx`. Old public
routes redirect through `blume.config.ts`; update internal links to the new
routes. Keep contributor setup outside the product quickstart.

### Writing a page

Start with what the reader will do or understand. Use one term for each
concept: a definition describes work, a run executes it, a session keeps a
conversation, and an artifact keeps output files.

Introduce an operation with its input and result, then explain the rules
needed to use it correctly. Keep setup, failure cases, resource lifetime,
and replay requirements near the relevant example. Put detailed options
in Reference and link to them from tutorials.

Name sample steps after their work. Keep workflow composition visible and
put long supporting implementations in expandable sections. Label complete
modules and partial replacements; a reader should know what to copy and
what result to expect. Avoid new abstractions used by only one example.

Most pages use Markdown. Pages with Mermaid diagrams, callouts, or pattern cards
use MDX because Blume renders those components through its MDX pipeline. Internal
links use site routes such as `/marbles/get-started/quickstart`.

```sh
bun run docs:dev
bun run docs:check
bun run docs:typecheck
bun run docs:build
```

If the development server is running, build in isolation with
`bun run --cwd=apps/documentation docs:build --isolated`. This keeps the preview's generated
runtime intact and writes output under `apps/documentation/.blume-verify/dist/`.

The static site is generated in `apps/documentation/dist/`. Blume's generated runtime lives
in `apps/documentation/.blume/`. Both are ignored by Git. When a guide or recipe has to work around the
library, the page says what it does instead.
Where a public page and the code disagree, check the implementation and
tests, then correct the page. Historical proposals do not establish current
capabilities.

Every complete code sample on a public page must load and typecheck.
`apps/documentation/test/marbles/examples.test.ts` enforces the typecheck: it
checks every TypeScript block that imports `@foundry.sh/marbles`, and every
included shared example, against the authoring source. On `primitives.md` and
the Solutions pages every TypeScript block must be a complete module, and each
block is mounted at the `` `.foundry/marbles/<path>` `` the prose names just
before it, so imports between a page's files (and of the Software Factory's
`_factory/` modules) resolve with real types. Keep that file name immediately
above its block. Clearly label API syntax excerpts and incremental
replacements elsewhere. Samples shared with other surfaces live in
`packages/assets/examples/marbles/`; export each file by name in
`packages/assets/package.json`. The docs build preserves subdirectories in
`_shared/marbles/`. Include the generated file in a guide with
`<include>/_shared/marbles/pre-push.ts</include>`. For the Software Factory,
keep `factory.ts` and `_factory/` together in `use-cases/software-factory/`.
Assemble the named files in chapter order and check each version of the launch module.

Use a scratch project with `zod` and `typescript` resolvable beside the sample,
then run `bun run marbles -- --source <path> list` to verify module discovery,
exports, and schemas. Examples that parse GitHub JSON or require real
commit IDs need a local Git fixture and mocked provider and GitHub responses
for behavior checks. Do not publish test pull requests to validate a guide.

CI publishes the built site to GitHub Pages after a successful documentation
build on `main`. Pull requests only validate and build. The site lives at
`https://francois-esquire.github.io/foundry/`, so local previews also use the
`/foundry` deployment base.

The authored first-release introduction lives in `first-release.md`. It is kept
separate from the generated package changelog so regeneration cannot overwrite
it. Integrating that introduction into release generation is a tracked follow-up.
