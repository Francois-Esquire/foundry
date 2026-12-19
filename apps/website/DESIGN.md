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

## Art direction

### Scenes

Give the reader a sense of place at the start of a journey, at a turning point, or on the way home. Think of the kite above the fence, the barn beside the grass, or the open range that begins and ends Field Notes. Let the drawing spread to the edge of the page. Use a softer touch for clouds, water and distant grass. Leave the light on the paper.

### Spot illustrations

The drawing style and the subject come from different places. Keep them apart.

#### How to draw

Draw like a nineteenth-century American wood engraving from a Midwestern school primer. Single-color relief printing on warm, unbleached paper. Confident outlines, sparse directional hatching, occasional stippling, generous untouched paper. Modest, tactile, instructional and slightly imperfect.

The Midwestern classicism is in the structure, not the subject. Keep the composition plain, sturdy and balanced, and draw the object with practical accuracy.

Follow the [Works sandbox](./public/art/sandbox.svg) and [building blocks](./public/art/blocks.svg). Leave broad faces clear. Tuck a few strokes under a lip, inside a recess or where two things meet. Wrap the lines on a round form the same way its closed end curves, or the form will look hollow. Check the drawing at reading size. If the hatching looks like a gray patch, take some out.

#### What to draw

Draw childhood toys from the twentieth century, roughly the 1920s to the 1980s, with a 1950s sentiment. Think of the jar of marbles, the tin can telephone, the toy robot and the toy diner. Choose familiar objects with a quiet sense of childhood ingenuity. A modern object is welcome too, as long as it is drawn the same way. The camera in Field Notes is one.

Use a familiar object for product introductions, shorter notes and inline examples.

## Composition

- Use ink on warm paper across the site. Vary the density of the ink for depth. Leave the brightest parts of the sky the color of the page.
- Leave room on the left for the headline and a short introduction. On a phone, keep the kite and fence above the text.
- Set headings in a book serif. Use the emblem alone for the home link. Set prose and step labels in Inter and code in monospace. Keep links and navigation in the same ink.
- Follow the Marbles narrative and flywheel watermill scene with a tin can telephone for Prompts, wooden blocks for Tools & Libraries, and a barn cropped by the right edge of the homepage for Field Notes.
- Put the footer links above the pond. Look across the full-width pond at 45°. Keep the far bank low and open in the middle, with upright tufts of grass and reeds at the sides. Let a few small strokes, the boat’s reflection and its wake suggest water on the paper. Draw crests from the simulated surface so the wake keeps spreading when the boat turns.
- Check the stills as well as the live WebGPU scenes. Both show the same objects against the paper. The foreground drawing stays still as the clouds and kite move. On Marbles, the wooden marble run shows how a trigger starts work, opens a task, and waits at a gate for approval. Use the drawing as the control and keep its caption useful without motion. Carry the paper grain across the illustrations, code, and water. Leave open space between sections without horizontal rules.
- Carry the objects through to the other pages. A jar spills marbles, a pail and spade sit in a wooden sandbox for Works, and a spyglass lies on a folded map. On Tools, a stack of wooden blocks leads into the exploded library diagram. Leave the broad faces clear and save the hatching for the arch and the seams between blocks.
- On Prompts, let the telephone wire join two lightly ruled slips of paper. Give the slips a narrow hatched shadow. A wooden pencil box with a sliding lid introduces skills between the editable prompt and the VS Code example.
- Give each Module a world of its own. On Works, a windmill fits into the house alongside a printing press and a music box. On Tools, a homework machine engraving introduces `@foundry/modules` alongside the sandboxed capability model.
- On Works, let readers try the new button on a stack of interview notes. The key in the tin bird’s back shows how a Module can have AI built in. The two scenes in a traveling theater show how teams can build different versions of the same app.

## Reading the code

The five marbles show checks, docs drift, isolated fixes in worktrees, usage routing, and human approvals. Print the code directly on the page, using weight, italics and ink density to distinguish TypeScript tokens. Link excerpts to their original lines in the repository and provide downloads for standalone examples. The library drawing and list use the same data in `src/site.ts`. Keep both aligned with the packages Marbles imports.
