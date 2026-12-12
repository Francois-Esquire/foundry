# foundry.sh

The Astro site at [foundry.sh](https://foundry.sh) introduces Marbles, Works, Spyglass, and the Ranch. Setup guides and API references live on the [documentation site](https://francois-esquire.github.io/foundry/).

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

- The homepage projects the moving kite from `src/gpu/kite/flight.ts` into SVG. The kite and its string respond to pointer input even without WebGPU. The knot uses the displayed size of the separate fence drawing in `public/art/bank.webp`. Research keeps the original rotatable sketch.
- WebGPU animates the sky and the toy sailboat in the pond. The responsive far bank frames the sides of the full-width pond. Pointer input and the boat share the same downward projection. Without it, `sky.jpg` and the two water stills supply the scenery. Without JavaScript, the responsive `kite*.jpg` stills include the kite. Capture these stills without the foreground, birds, copy or navigation. For the pond, capture only the canvas with the park illustration hidden. Reduced motion stops continuous movement and keeps manual input available.
- `src/site.ts` supplies the product list, footer links, library descriptions, and external destinations. The footer links to the library drawing on Tools and the WebGPU sketches on Research.
- `src/components/first-run.astro` puts a playable hopscotch court next to the quickstart using `public/art/court.webp`. The radio buttons and marble follow the perspective of the chalk squares. The squares and guide links work without JavaScript.
- `src/components/marbles-snippet.astro` renders TypeScript excerpts at build time and links to the matching lines on GitHub. The homepage walkthrough, product pages, and Ranch import their examples as raw text. If you move an example, update its path, the excerpt markers, and the inputs in `turbo.json`.
- `src/layouts/site-layout.astro` owns shared metadata, navigation, and the footer. The standalone scanner at `/spyglass/scan/` mounts the Spyglass app directly.
- The site uses system serif fonts and self-hosted Inter in `public/fonts/` with its license.

The Astro config isolates Vite caches by command so type generation cannot replace the
live preview's development React runtime.

## Deployment

Vercel is connected to this repository and deploys pushes to foundry.sh.
Build from the repository root with `bun run build --filter=@foundry/website`
and publish `apps/website/dist`. The canonical URL is `https://foundry.sh`.

The existing GitHub Pages workflow still publishes `apps/documentation/dist`. Keep that
separate documentation deployment intact. The commercial application belongs
in its own repository and can be linked here once it has a destination.
