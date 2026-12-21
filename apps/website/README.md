# foundry.sh

The Astro site at [foundry.sh](https://foundry.sh) introduces Marbles, Works and Spyglass, and includes the Field Notes guide. Setup guides and API references live on the [documentation site](https://francois-esquire.github.io/foundry/).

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

- The homepage projects the moving kite from `src/gpu/kite/flight.ts` into SVG. The kite and its string respond to pointer input even without WebGPU. The knot uses the displayed size of the separate fence drawing in `public/art/bank.webp`.
- WebGPU animates the sky and the toy sailboat in the pond. The responsive far bank frames the sides of the full-width pond. Pointer input and the boat share the same downward projection. Without it, `sky.jpg` and the two water stills supply the scenery. Without JavaScript, the responsive `kite*.jpg` stills include the kite. Capture these stills without the foreground, birds, copy or navigation. For the pond, capture only the canvas with the park illustration hidden. Reduced motion stops continuous movement and keeps manual input available.
- `src/site.ts` supplies the product list, footer links, library descriptions, and external destinations. Each of the three footer columns contains three links. Research is the home for Works and Spyglass.
- `src/components/release-run/` takes the Marbles walkthrough from a trigger through a task to an approval. Without JavaScript the page shows every stage and its TypeScript excerpt.
- `src/components/operator-walkthrough/` pairs a small workflow with a simulated terminal run in six beats. `scenario.ts` holds the dashboard destinations, keys and screens, and each beat names the lines of `release-notes.txt` it highlights. The build fails if those lines disappear. Without JavaScript the page lists every beat.
- `src/components/harnesses.astro` lists the opt-in coding harnesses, API gateways, and custom provider plugins supported on `/tools/#harnesses`. The provider icons live in `public/art/harnesses.svg`.
- `src/components/dialects.astro` and `src/components/prompt-comparison.astro` render the example for each harness at build time. On the Prompts page, the same renderer handles edits in the browser. Switching harnesses still works without JavaScript.
- `src/components/prompt-page.ts` highlights the editable fields with the Prompts parser and updates the TypeScript download. The skill example uses the same checker as the VS Code extension. Update the VSIX link in `src/components/prompt-editor.astro` when a new extension ships.
- `src/components/marbles-snippet.astro` renders TypeScript excerpts at build time and links to the matching lines on GitHub. [Shared Marbles examples](src/examples/marbles.ts) pair raw imports from [@foundry/assets](../../packages/assets/) with their GitHub paths. Keep standalone Field Notes downloads beside the chapter.
- `src/layouts/site-layout.astro` owns shared metadata, navigation, and the footer. The standalone scanner at `/spyglass/scan/` mounts the Spyglass app directly.
- The site imports [Inter](../../packages/assets/fonts/inter/) through Vite. The public assets plugin emits the license and [brand files](../../packages/assets/brand/) at stable URLs.

The Astro config isolates Vite caches by command so type generation cannot replace the
live preview's development React runtime.

## Adding a chapter to Field Notes

Read [the editorial plan](./FIELD-NOTES.md) for the narrative and reading order.
Create `src/content/articles/<slug>/index.mdx`. The folder name becomes
`/field-notes/<slug>/`. Give the chapter a place in the guide and a small
exercise readers can try. For example, a draft might begin like this.

```mdx
---
title: Leftovers.
subtitle: Clean up what a run leaves behind.
description: Remove the checkouts and branches a finished task no longer needs.
chapter: 13
stage: Herd
exercise: List what is left
practice: Leave the repository as you found it.
topics: [Worktrees]
author: Mike Tobia
published: 2026-12-19
illustration: /art/notebook.svg
draft: true
---

import Practice from "../../../components/notes/practice.astro";

A finished task leaves a branch and sometimes a checkout behind it.

## List what is left

Run `git worktree list` and count the ones nobody is using.

<Practice title="Leave the repository as you found it.">
  Cleanup is part of the change. Put it in the workflow.
</Practice>
```

- Put the illustration in `public/art/`. For a landscape, add
  `panorama: /art/range.webp` with a 5:1 drawing. Use `subtitle` for an
  italic second headline line and `shortTitle` for a shorter name in the
  contents and page links.
- Choose a `stage` from `Machine`, `Change` and `Herd`, the three parts of the
  handbook in the editorial plan, or `Elsewhere` for a standalone note in Other work. Keep chapters of the same stage together. The Contents
  groups them in reading order.
- Give every chapter a `practice` line and one `Practice` block whose `title`
  repeats it. The Index lists each practice and links to the block.
  Use `**[step](https://francois-esquire.github.io/foundry/marbles/core/workflows/steps)**`
  for a quiet link to a primitive where the story introduces it.
- Match `exercise` to one level-two heading so Things to try opens there.
  Reuse the topic names in the index when they apply. The section links come from level-two headings. Import `MarginNote` and
  `Figure` from `../../../components/notes/` for asides and exercises.
  A margin note can sit on either side and flows inline on smaller screens.
  A figure takes a `caption` and an optional `wide` flag. Give
  `marbles-snippet.astro` a repository `path` or a `download` filename.
- Import `Practice` from `../../../components/notes/practice.astro`. The Index
  links directly to its `#the-practice` anchor.
  Keep a chapter's runnable file beside it as a `.txt`, import it with
  `?raw`, and use `marbles-snippet.astro` for the download and for excerpts.
- Keep interactive components and their CSS beside the chapter. The week of
  builders in The herd shows how to embed a React sketch with `client:load`
  and leave a useful drawing when scripting is unavailable.
- Remove `draft: true` to include the chapter in the next build. The contents
  and page links follow `chapter` order. Social cards, the sitemap and
  `llms.txt` use the same collection. Only the feed at `/field-notes/rss.xml`
  uses publication dates for ordering. A future date does not delay publication.

## Deployment

Vercel is connected to this repository and deploys pushes to foundry.sh.
Build from the repository root with `bun run build --filter=@foundry/website`
and publish `apps/website/dist`. The canonical URL is `https://foundry.sh`.

The existing GitHub Pages workflow still publishes `apps/documentation/dist`. Keep that
separate documentation deployment intact. The commercial application belongs
in its own repository and can be linked here once it has a destination.
