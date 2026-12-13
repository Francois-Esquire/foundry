# `@foundry/docs`

Foundry's documentation site, built with [Blume](https://github.com/haydenbleasel/blume) (Astro + Vite) and deployed to GitHub Pages at [francois-esquire.github.io/foundry](https://francois-esquire.github.io/foundry/).

## Structure

- [`blume.config.ts`](blume.config.ts) — site metadata, navigation tabs, redirects, SEO/JSON-LD, and agent discovery (`llms.txt`, `agents.skills`, AI catalog).
- [`pages/index.astro`](pages/index.astro) — landing page for Marbles, portable prompts, Works, Spyglass, and the docs for coding agents.
- [`marbles/`](marbles/index.md) — Marbles documentation: Get Started, Concepts, Core pillars, Dashboard, Use Cases, and Reference.
- [`prompts/`](prompts/index.md) — Prompt dialect documentation, editor support, and linting.
- [`research/`](research/index.md) — Foundry Research documentation:
  - [`research/works/`](research/works/index.md) — Foundry Works desktop harness and Modules.
  - [`research/spyglass/`](research/spyglass/index.md) — Spyglass workspace analysis and codebase map viewer.
- [`components/`](components/) and [`lib/`](lib/) — reading tools and client-side SVG annotation layer (see [`LAYOUT.md`](LAYOUT.md) and [`annotation-sharing.md`](annotation-sharing.md)).
- [`scripts/prepare-brand.ts`](scripts/prepare-brand.ts) — stages brand files and font licenses in `public/` and standalone examples and screenshots in `_shared/` before validation, development and build. The dev server watches the originals in [@foundry/assets](../../packages/assets/). Edit those originals and add an explicit package export for each new file.
- Blume loads [local Inter and IBM Plex Mono](../../packages/assets/fonts/README.md) for the theme. Annotations use Inter italic. The site publishes both licenses under `/foundry/licenses/`.
- [`scripts/build-example.ts`](scripts/build-example.ts) — generates the static Spyglass map of this repository into `public/spyglass/examples/foundry/` before dev and build.

## Commands

Run from the repository root:

```sh
bun run docs:dev        # build Spyglass example and start Blume dev server
bun run docs:check      # blume validate --strict
bun run docs:typecheck  # tsc --noEmit
bun run docs:build      # build Spyglass example and static output to dist/
bun run test --filter=@foundry/docs
```

To run Blume's SEO/discoverability audit against a built site:

```sh
bun --cwd=apps/documentation blume audit
```

## Agent-ready outputs

Every `blume build` publishes machine-readable documentation surfaces alongside the HTML site:

- `/llms.txt` and `/llms-full.txt`
- `/skill.md` and `/.well-known/agent-skills/index.json` (publishing Foundry's skills from `../../skills`)
- Raw Markdown mirrors at `/<route>.md`
- `/agent-readability.json`, `/.well-known/ai-catalog.json`, `/.well-known/ard.json`, and `/.well-known/api-catalog`
- `/sitemap.xml`, `/robots.txt` (with `Content-Signal`), Open Graph cards, and schema.org JSON-LD

## Deployment

Pushes to `main` trigger [`.github/workflows/docs.yml`](../../.github/workflows/docs.yml), which validates, typechecks, builds `apps/documentation/dist`, and publishes to GitHub Pages.
