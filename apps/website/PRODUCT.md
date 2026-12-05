# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Static Astro site in `apps/website`, integrated with Bun and Turborepo, with selective React islands (`@astrojs/react`).
All page copy, navigation, and the homepage Marbles code panel (`src/components/marbles-snippet.astro`, using Astro's built-in `<Code>` component) are server-rendered into static HTML. Interactive WebGPU illustrations (`KiteHero` in `src/components/kite-hero.tsx` backed by `src/gpu/kite/`, and `PondFooter` in `src/components/pond-footer.tsx` backed by `src/gpu/pond/`, built with `vgpu` and `@vgpu/wgsl`) mount as client islands, mark their `<canvas>` `aria-hidden="true"` until ready, and gracefully unmount or hide their canvas when WebGPU is unavailable.

Legacy reference files (`src/components/ascii-sculpture.tsx`, `src/components/ascii-scene.tsx`, `src/components/ascii-fallback.ts`, `src/examples/marbles-assess.ts.txt`, and `src/examples/marbles-walkthrough.ts`) remain in source for reference and are not mounted on any route.

## Product purpose

Foundry is a creator-centric collection of open-source local tools and libraries. The website introduces Marbles and the TypeScript libraries that power it on the homepage, with dedicated pages for Marbles, Tools, and Foundry Research.
Its primary outcome is for visitors to explore and use the tools. The broader vision connects them: people can shape the way they work, take tools apart, and make them their own. Running tools on your own machine and working with your own files are central to the message. Developer tools are today's starting point. Local execution does not imply that every integration works offline.

The through-line: Foundry turns things people normally accept as given (an automation, an application harness, a codebase's shape) into things they can open up and change. Local and open source are the preconditions. Each product proves the idea in its own terms; the hero names what they share.

One level owns the expressive display treatment: the hero headline. Product and section headlines are the second level. Product names and section labels sit as small labels above their headline.

### Homepage (`/`, `src/pages/index.astro`)

The homepage spotlights **Marbles** and six core exploded libraries behind it:

- **Hero stage (`KiteHero` + hero copy):** Eyebrow `"Local · Open source · MIT"`, headline `"Tools that come apart. On purpose."`, supporting copy `"Foundry builds Marbles and the local, open-source TypeScript libraries that power it."` set in body type, and primary CTA `"See Marbles"` linking to `#marbles`.
- **Marbles fold (`#marbles`):** Product label `"Marbles"`, headline `"Agentic infrastructure, unpacked."`, short description (`"Run tests, ask an agent to review the diff, and pause for approval in a single TypeScript workflow."`), and links to `/marbles/` (`"Explore Marbles"`) and the Marbles docs.
- **Marbles snippet fold (`"Watch an incident log with Codex"`):** `<MarblesSnippet />` (`src/components/marbles-snippet.astro`) statically server-renders a ten-line exported `.foundry/marbles/assess.ts` module using the current ambient Marbles API (`artifact`, `agent`, `step`, `triage.generate`, `feed.artifact`, and `monitor`). Do not replace real code with an invented diagram or timeline.
- **Libraries section (`#libraries`):** Label `"Libraries"`, headline `"And the parts that power it."`, framing that Marbles bundles 14 MIT-licensed TypeScript packages in the repository with six core libraries highlighted in a two-column table (`Package` | `What it is`) linking to `packages/<name>` on GitHub, paired with the unnumbered isometric SVG `<ExplodedStack />` (`src/components/exploded-stack.astro`, importing `libraries` from `src/site.ts`) showing Marbles pulled apart into `@foundry/workflows`, `@foundry/agents`, `@foundry/models`, `@foundry/workspaces`, `@foundry/artifacts`, and `@foundry/sandbox`. Keep `<ExplodedStack />` and `src/site.ts` true to the real package graph; update them if Marbles' dependencies change. Parts are not numbered.
- **About Foundry (`#about`):** `"Your workflows live in your project."` with the repository facts (runs on your machine, keeps state on disk, MIT licensed, built from libraries readable in the same repository) and a link to GitHub.
- **Closing section & footer:** `"Pick a tool. Take it apart."` noting both `@foundry.sh/marbles` on npm and running from a checkout, pointing to the documentation site, followed by `<PondFooter client:visible />` in `src/layouts/site-layout.astro` with links to `Marbles`, `Tools`, `Research`, `Documentation`, and `GitHub`.

### Dedicated pages and machine-readable endpoints

Top navigation (`src/site.ts`, `src/layouts/site-layout.astro`) links to `Tools` (`/tools/`), `Research` (`/research/`), `Docs`, and `GitHub` with `aria-current="page"` on active routes.

- **`/marbles/` (`src/pages/marbles.astro`):** Dedicated Marbles page (`"Make work you can inspect and change."`) covering tasks and observers, composing steps and workflows, the Software Factory guide, and running via CLI, Bun embedding, or MCP, routing into the canonical Blume docs URLs.
- **`/tools/` (`src/pages/tools.astro`):** Tools overview (`"One tool, built from readable parts."`) pairing Marbles with the table of six core `@foundry/*` libraries alongside a link to all 15 private workspace packages in `packages/`.
- **`/research/` (`src/pages/research.astro`):** Foundry Research (`"Explorations built on the same parts."`) showcasing:
  - **Works** — Local Electron desktop harness and headless control plane for authoring, governing, and running sandboxed micro-app Modules (including early Documents and Sheets modules) with encrypted vault separation and live revocable permits via `@foundry/authorization`. Explicitly labeled as a private research project in the repository (core Phase 1 harness landed on `main`; not published to npm).
  - **Spyglass** — Read-only TypeScript workspace analyzer powered by a universal Rust/WebAssembly engine (`crates/spyglass-*`), saving structural and Git-evolution datasets outside the repository with a local interactive codebase map and browser Web Worker scanner. Listed under Research, published on npm as `@foundry.sh/spyglass`, with links to the saved map of Foundry, the public GitHub scanner, and the local quickstart.
  - **Shared foundation** — explains how Works and Spyglass exercise the same libraries and links back to `/tools/`.
- **`/404` (`src/pages/404.astro`):** `noindex` not-found page (`"Page not found — Foundry"`) omitting canonical, Open Graph, Twitter, and JSON-LD tags, linking home and to the docs.
- **Discovery endpoints:**
  - `/llms.txt` (`src/pages/llms.txt.ts`), linked from `<link rel="describedby" href="/llms.txt" type="text/plain" />` in `site-layout.astro` alongside the docs site's `agent-readability.json`.
  - `/robots.txt` (`src/pages/robots.txt.ts`), declaring `Allow: /`, `Content-Signal: search=yes, ai-input=yes, ai-train=yes`, and the sitemap URL.
  - `/sitemap.xml` (`src/pages/sitemap.xml.ts`), listing `/`, `/marbles/`, `/tools/`, and `/research/`.
  - JSON-LD structured data in `site-layout.astro` (`Organization`, `WebSite`, `WebPage`, plus `SoftwareApplication` for `Foundry Marbles` linked via `mainEntity` on `/` and `/marbles/`, with `operatingSystem: "macOS, Linux"` and `softwareRequirements: "Node.js or Bun. The terminal dashboard requires Bun."`).

### Editorial guardrails

- Earlier slogans (`"Make something your way"`, `"Always in the making"`, `"We're crafting the tools for crafting"`, `"We're starting with code"`) are retired. Avoid `"your way"` and other generic lines that could describe any product.
- The printer metaphor is rejected.

## Capabilities and constraints

Documentation lives in `apps/documentation/`, is built by Blume, and is deployed separately to `https://francois-esquire.github.io/foundry/` by the Deploy documentation workflow. Non-root Blume documentation URLs use no trailing slash.

The user connected this app to Vercel: pushes deploy to `foundry.sh`. Changes to this website therefore become public through the configured Git deployment.

## Evidence on hand

The root README and package READMEs describe the implemented tools and libraries.
Marbles (`@foundry.sh/marbles`) and Spyglass (`@foundry.sh/spyglass`) are available on npm and also run from the repository. Works is a private research app in the repository and is not published to npm. The repository has an MIT license.
Shared `@foundry/*` libraries are private workspace packages available in the repository source — do not claim they are independently published to npm.
Do not invent customers, usage metrics, or commercial availability. Verify release status before adding installation or availability claims.

## Open decisions

- Color accents beyond the warm paper and ink palette, motion tuning for the WebGPU scenes (`KiteHero` and `PondFooter`), and whether dedicated visuals belong on `/marbles/`, `/tools/`, and `/research/` remain open.
- Whether the unmounted reference files (`src/components/ascii-*.ts(x)` and `src/examples/marbles-assess.ts.txt` / `marbles-walkthrough.ts`) should be archived, repurposed, or removed.
- The site presents today's tools and research direction clearly without promising unshipped capabilities.
