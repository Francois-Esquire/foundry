---
name: Foundry
description: Ink drawings and TypeScript on warm paper.
colors:
  paper: "#f4f1ea"
  ink: "#1c1a17"
  muted: "#544f48"
typography:
  display:
    fontFamily: 'Baskerville, "Baskerville Old Face", "Iowan Old Style", Georgia, serif'
    fontWeight: 400
    letterSpacing: "-0.035em"
  body:
    fontFamily: "Inter, sans-serif"
    lineHeight: 1.65
  code:
    fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace'
    fontSize: "13px"
---

# Foundry

The homepage should feel like looking up from the grass. Keep the camera fixed. The clouds drift and the kite pulls against its string, tied to the tall fence post. Keep the small paper kite high in the fisheye sky, its ribbon trailing to the left. Let people tug the string without changing their view.

## Foundry emblem

The front-facing wooden printing block is Foundry’s default emblem. The F and rounded rim share a raised face. A dark recess separates them. Keep the block square and upright.

- Use [the original SVG](../../packages/assets/brand/foundry.svg) on paper. Its open areas let the texture show through. The documentation uses the same drawing in the surrounding text color for light and dark themes.
- Use [the PNG](../../packages/assets/brand/foundry.png) on unknown backgrounds, including the repository README and the Foundry Prompts extension. Only the corners are transparent.
- Use [the simplified block](../../packages/assets/brand/favicon.svg) in browser tabs and [the padded icon](../../packages/assets/brand/apple-touch-icon.png) on home screens.

## Composition

- Use ink on warm paper across the site. Vary the density of the ink for depth. Leave the brightest parts of the sky the color of the page.
- Leave room on the left for the headline and a short introduction. On a phone, keep the kite and fence above the text.
- Set headings in a book serif. Use the emblem alone for the home link. Set prose and step labels in Inter and code in monospace. Keep links and navigation in the same ink.
- Let the grass run into a barn cropped by the right edge of the homepage. Save the open range and its receding fences for the opening of Field Notes. Follow the barn with a tin can telephone for Prompts and wooden blocks for Tools & Libraries. Beside the quickstart, the wide chalk court alternates single and paired squares.
- Put the footer links above the pond. Look across the full-width pond at 45°. Keep the far bank low and open in the middle, with upright tufts of grass and reeds at the sides. Let a few small strokes, the boat’s reflection and its wake suggest water on the paper. Draw crests from the simulated surface so the wake keeps spreading when the boat turns.
- Check the stills as well as the live WebGPU scenes. Both show the same objects against the paper. The foreground drawing stays still as the clouds and kite move. Its three marbles reappear in the workflow controls. A marble marks the reader’s place on the hopscotch court. The wooden marble run shows how a trigger starts work and a gate waits for approval. Use the drawing as the control and keep its caption useful without motion. Carry the paper grain across the illustrations, code, and water. Leave open space between sections without horizontal rules.
- Carry the objects through to the other pages. A jar spills marbles, a swing set stands in the grass for Works, and a spyglass lies on a folded map. On Tools, a stack of wooden blocks leads into the exploded library diagram.

## Reading the code

The five marbles show steps, an agent, a workflow, a CLI invocation and a call from Claude Code over MCP. Print the code directly on the page, using weight, italics and ink density to distinguish TypeScript tokens. Link excerpts to their original lines in the repository and provide downloads for standalone examples. The library drawing and list use the same data in `src/site.ts`. Keep both aligned with the packages Marbles imports.
