# `@foundry/docs`

Foundry's documentation site, built with [Blume](https://github.com/haydenbleasel/blume) (Astro + Vite) and deployed on Vercel at [docs.foundry.sh](https://docs.foundry.sh).

## Structure

- [`blume.config.ts`](blume.config.ts) — site metadata, Vercel server adapter, navigation tabs, redirects, SEO/JSON-LD, Open Graph branding, hosted `/mcp` server, and agent discovery (`llms.txt`, `agents.skills`, AI catalog).
- [`pages/index.astro`](pages/index.astro) — landing page for Marbles, portable prompts, Works, Spyglass, and the docs for coding agents.
- [`marbles/`](marbles/index.md) — Marbles documentation: Get Started, Concepts, Core pillars, Dashboard, Use Cases, and Reference.
- [`prompts/`](prompts/index.md) — Prompt dialect documentation, editor support, and linting.
- [`research/`](research/index.md) — Foundry Research documentation:
  - [`research/works/`](research/works/index.md) — Foundry Works desktop harness and Modules.
  - [`research/spyglass/`](research/spyglass/index.md) — Spyglass workspace analysis and codebase map viewer.
- [`components/`](components/) and [`lib/`](lib/) — reading tools and client-side SVG annotation layer (see [`LAYOUT.md`](LAYOUT.md) and [`annotation-sharing.md`](annotation-sharing.md)).
- [`scripts/prepare-brand.ts`](scripts/prepare-brand.ts) — stages brand files and font licenses in `public/` and standalone examples and screenshots in `_shared/` before validation, development and build. The dev server watches the originals in [@foundry/assets](../../packages/assets/). Edit those originals and add an explicit package export for each new file.
- Blume loads [local Inter and IBM Plex Mono](../../packages/assets/fonts/README.md) for the theme. Annotations use Inter italic. The site publishes both licenses under `/licenses/`.
- [`scripts/build-example.ts`](scripts/build-example.ts) — generates the static Spyglass map of this repository into `public/spyglass/examples/foundry/` before dev and build.

## Commands

Run from the repository root:

```sh
bun run docs:dev        # build Spyglass example and start Blume dev server
bun run docs:check      # blume validate --strict
bun run docs:typecheck  # tsc --noEmit
bun run docs:build      # build Spyglass example and Vercel Build Output tree to .vercel/output/
bun run test --filter=@foundry/docs
```

To run Blume's SEO/discoverability audit against a built site:

```sh
bun --cwd=apps/documentation blume audit
```

## Agent-ready outputs

Every `blume build` publishes machine-readable documentation surfaces alongside the HTML site:

- Hosted Streamable HTTP MCP server at `/mcp` (`/.well-known/mcp.json` and `/.well-known/mcp/server-card.json`)
- `Accept: text/markdown` content negotiation and raw Markdown mirrors at `/<route>.md`
- `/llms.txt` and `/llms-full.txt`
- `/skill.md` and `/.well-known/agent-skills/index.json` (publishing Foundry's skills from `../../skills`)
- `/agent-readability.json`, `/.well-known/ai-catalog.json`, `/.well-known/ard.json`, and `/.well-known/api-catalog`
- `/sitemap.xml`, `/robots.txt` (with `Content-Signal`), Open Graph cards, and schema.org JSON-LD

## Deployment

Vercel Git integration builds and deploys `apps/documentation` directly to [docs.foundry.sh](https://docs.foundry.sh) using [`vercel.json`](vercel.json) and Blume's `@astrojs/vercel` Build Output API tree (`.vercel/output`). Page `date` and `lastModified` timestamps live in frontmatter (updated automatically on commit by `.husky/pre-commit` via `bun run docs:stamp-dates --staged`), so deploys stay on fast shallow clones.

[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) and [`.github/workflows/docs.yml`](../../.github/workflows/docs.yml) validate, typecheck, test, and build the documentation on CI.
