# Markdown

Use Markdown when portability, rapid revision, or deliberately low fidelity matters
more than precise layout.

## Structure

Begin with the view's question, audience, fidelity, source entry point, and a legend
distinguishing established, inferred, proposed, open, and blocked content.

Use the lightest form that makes the relationship clear:

- headings for regions or stages;
- tables for exact mappings and state matrices;
- numbered lists for strict sequence;
- indented trees for hierarchy;
- fenced text diagrams for topology and wireframes; and
- checklists only for real coverage or disposition state.

Avoid large prose summaries that merely reproduce the sources.

## UI maps

Render source-defined screens or regions as labeled boxes with their primary content,
actions, states, and outgoing transitions. Keep widths readable in plain text. Follow
each wireframe with short annotations for behavior that spatial layout cannot express.

## Flow and state maps

Name every node and edge. Show conditions, branches, convergence, recovery, and
terminal states explicitly. Do not depend on a renderer-specific diagram syntax
unless the caller requests it or the target environment is known to support it.

## Output names

Use `visualization.md` unless the caller supplies another filename.

Verify the result as raw text and rendered Markdown when possible. Links should be
relative and meaningful in both contexts.
