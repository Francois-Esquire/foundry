# HTML

Produce one self-contained HTML document that opens locally without a network
connection.

## Start from the shell

Adapt `assets/index-shell.html` rather than inventing a new visual system. Preserve its
design tokens, semantic state classes, responsive frame, source-link treatment, and
accessibility foundations. Replace the example content and remove unused sections;
do not leave shell labels in the finished output.

Use `index.html` unless the caller supplies another filename.

## House standard

- Inline CSS and inline SVG.
- No CDN scripts, remote fonts, trackers, or network dependencies.
- Use JavaScript only for requested or clearly earned interaction.
- Use semantic landmarks, one `h1`, ordered headings, descriptive links, visible
  keyboard focus, and controls that work from the keyboard.
- Respect reduced motion and avoid motion that carries essential meaning.
- Support narrow and wide viewports without horizontal page scrolling.
- Keep diagrams legible at 200% zoom and pair them with text or tables when exact
  details matter.
- Use relative links to nearby sources and evidence.
- Provide print styles that preserve content and remove decorative navigation.

## One-file composition

Keep the page navigable rather than cramming everything above the fold. Use a concise
header, a section index when the page is long, and content-led sections selected from
the visual grammar. Prefer progressive disclosure through native elements such as
`details` when secondary material would interrupt the main reading path.

When navigation changes visible content, keep the interaction deterministic. The static
starting state must remain understandable when JavaScript is unavailable.

## Verification

Open the file locally. Check navigation, links, focus order, controls, narrow viewport,
wide viewport, zoom, reduced-motion behavior, and print layout as applicable. Record
what could not be inspected.
