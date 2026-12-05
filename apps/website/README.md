# foundry.sh

The Astro site at [foundry.sh](https://foundry.sh) introduces Marbles, its TypeScript libraries, and the Works and Spyglass research projects. Setup guides and API references live on the [documentation site](https://francois-esquire.github.io/foundry/).

From the repository root:

```sh
bun install --frozen-lockfile
bun run dev --filter=@foundry/website
bun run build --filter=@foundry/website
bun run typecheck --filter=@foundry/website
```

To preview the production output:

```sh
cd apps/website
bun run preview
```

The app participates in the existing root build and typecheck tasks. It needs no
environment variables or server runtime. If configurable environment values are
added, load and validate them through Varlock.

## Content

- `src/pages/index.astro`: the home page (`KiteHero`, `#marbles`, `MarblesSnippet`,
  `#libraries` with `ExplodedStack`, `#about`, and closing section); `marbles.astro`,
  `tools.astro`, `research.astro` (Works and Spyglass), `spyglass/scan.astro`
  (`noindex` browser GitHub scanner mounting `ScanPage` from `apps/spyglass`),
  `404.astro`, `llms.txt.ts`, `robots.txt.ts`, and `sitemap.xml.ts` sit beside it.
- `src/components/kite-hero.tsx` and `src/gpu/kite/`: interactive WebGPU sky-and-kite
  canvas mounted behind the homepage hero folds, built with `vgpu` and `@vgpu/wgsl`.
- `src/components/marbles-snippet.astro`: server-rendered ten-line Marbles automation
  panel built with Astro's `<Code>` component.
- `src/components/exploded-stack.astro`: isometric SVG drawing in `#libraries` showing
  Marbles pulled apart into six core libraries imported from `src/site.ts`.
- `src/components/pond-footer.tsx` and `src/gpu/pond/`: interactive WebGPU sailboat
  pond canvas and footer navigation (`Marbles`, `Tools`, `Research`, `Documentation`,
  `GitHub`).
- `src/components/arrow.astro`: shared inline SVG arrow used in buttons and text links.
- `src/components/ascii-sculpture.tsx`, `ascii-scene.tsx`, `ascii-fallback.ts`, and
  `src/examples/marbles-*`: earlier reference files kept in source and not mounted on
  any route.
- `src/layouts/site-layout.astro`: metadata, Open Graph / X social cards,
  schema.org JSON-LD, agent discovery links, navigation, and `PondFooter`.
- `public/og.png`: 1200×630 Open Graph and X social share card matching the
  warm-paper exploded-assembly design system.
- `src/site.ts`: site metadata, navigation links, core library list, and documentation
  and repository destinations.
- `src/styles/global.css` and `src/styles/product-page.css`: shared layout, responsive
  rules, and design tokens.

Bricolage Grotesque is self-hosted through its Fontsource package. Inter is
self-hosted in `public/fonts/`, with its license in `public/fonts/OFL.txt`.

The Astro config isolates Vite caches by command so type generation cannot replace the
live preview's development React runtime.

## Deployment

Vercel is connected to this repository and deploys pushes to foundry.sh.
Build from the repository root with `bun run build --filter=@foundry/website`
and publish `apps/website/dist`. The canonical URL is `https://foundry.sh`.

The existing GitHub Pages workflow still publishes `apps/documentation/dist`. Keep that
separate documentation deployment intact. The commercial application belongs
in its own repository and can be linked here once it has a destination.
