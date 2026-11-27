---
name: visualization
description: >
  Render established material as a visual overview, flow, map, diagram, wireframe, or
  navigable reference. Use when requirements, models, architectures, interfaces, plans,
  evidence, journeys, or mixed documents are hard to understand in prose. Defaults to a
  self-contained index.html and can produce Markdown for schematic or lo-fi work. Not
  for testing a proposed idea through construction.
argument-hint: "[subject] [html|markdown]"
---

# Visualization

Turn a body of established material into a visual representation that is easier to
understand and navigate.

## Input contract

Start from the caller's canonical entry point when one exists, then read the sources
it indexes that are relevant to the requested view. The entry point may be a document,
manifest, specification, plan, report, directory map, or supplied brief. Its filename
does not determine the visualization.

Establish:

- the source material and its authority;
- the audience and question the view should answer;
- the requested controls and output location; and
- inaccessible sources or media that constrain the result.

Do not claim to represent unread material. Link or cite the source behind every
consequential rendered claim when the output format supports it.

## Controls

Resolve the controls from the request or use these defaults:

```text
fidelity: defined
format: html
focus: overview
interactivity: navigable
density: balanced
audience: supplied or general
```

Read [Controls](references/controls.md) when any control is explicit, ambiguous, or
requires a non-default decision. Natural-language direction is sufficient; do not
require the caller to write a configuration block.

Read [Rendering](references/rendering.md). Visualization may summarize, connect, and
visually expose missing or conflicting information, but it does not repair, judge, or
add decisions.

## Choose the format

- **HTML** — read [HTML](references/html.md) and adapt
  [the index shell](assets/index-shell.html). Unless the caller supplies another
  filename, write `index.html`.
- **Markdown** — read [Markdown](references/markdown.md). Use `visualization.md` by
  default unless another filename is supplied.
- **Auto** — use Markdown for schematic or lo-fi static work; use HTML when the view
  benefits from navigation, richer layout, responsive composition, or interaction.

Fidelity and format are independent. A refined relationship map may be Markdown when
portability matters more than layout.

## Build the visual model

Read [Visual grammar](references/visual-grammar.md). Select only the structures that
answer the view's question: overview, relationships, sequence, state, surface,
coverage, evidence, or experience.

Before rendering, form a compact internal model of:

- the things being shown;
- their relationships or order;
- source-backed, inferred, proposed, open, blocked, and completed states;
- the most important reading path; and
- the source links or evidence pointers the output must preserve.

The visual model is working material, not a new authority.

## Render and verify

Create one output file. Prioritize comprehension over copying source prose. Use
diagrams, maps, tables, cards, annotations, or wireframes only where they clarify a
relationship, sequence, state, or comparison.

Before completion, verify that:

- the output answers the declared question for its audience;
- every consequential claim is sourced, inferred, or proposed visibly;
- no source conflict or open question was smoothed over;
- the selected fidelity is consistent throughout;
- navigation, labels, links, and reading order work;
- HTML is self-contained, responsive, keyboard-usable, and opens without network
  access; and
- Markdown remains legible in plain text as well as a renderer.

Open or render the result when the available environment permits it. Report any
visual, interaction, or environment check that could not be performed.

## Boundaries

Visualization owns representations, not the source material. It does not test proposed
ideas, write requirements, settle architecture, plan delivery, implement production
behavior, or audit correctness. Rendered output is derivative.

The skill prescribes filenames, not directories. It never assumes a particular
workflow or branded artifact system.
