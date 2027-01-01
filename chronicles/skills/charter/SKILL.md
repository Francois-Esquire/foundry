---
name: charter
description: >
  Chronicles product-altitude chartering: map broad, unresolved product direction into a
  product definition (product.md), feature map and bounded Orders (charter.md), subject
  Visions (vision-<subject>.md), and optional lightweight roadmap (roadmap.md). Use when
  an initiative must be decomposed into bounded outcome Orders before Requirements begins.
argument-hint: "[subject]"
---

# Chronicles Charter

Charter builds and maintains the product definition and the map of bounded outcomes that
compose it. It works at product altitude: defining the whole, positioning features within
that whole, and forming bounded Orders that can guide Requirements independently.

Charter decomposes intention. Planning decomposes execution.

## Inspect current state

Before chartering or revising the map, run the charter script
(`"${CLAUDE_PLUGIN_ROOT}/scripts/charter.sh"`, or
[charter.sh](../../scripts/charter.sh) relative to this skill when `CLAUDE_PLUGIN_ROOT`
is unset). It reports which root artifacts and Visions exist, the Order index, and the
roadmap's global map.

## Scope and boundary

Charter is a durable product structure, not a temporary pre-Requirements scratchpad. Use
Charter when broad software or non-software initiatives cannot yet enter Requirements as
one bounded outcome. Already-bounded work bypasses Charter and starts at Requirements.

Charter does not write detailed requirements, model the domain, choose a technical
solution, define contracts, or sequence implementation.

## Artifacts

At the root of `docs/chronicles/`, Charter creates or updates:

- `product.md` — current product definition, from [the Product template](templates/product.md)
  and [Product model](references/product-model.md);
- `charter.md` — current feature map and Orders, from
  [the Charter template](templates/charter.md);
- `vision-<subject>.md` — one per subject large enough to spawn several Orders, holding
  its future state, invariants, unplaced capabilities, and committed Map, from
  [the Vision template](templates/vision.md) and [Vision to Map](references/vision.md).
  The Vision is expansive; the Map is decisive;
- `roadmap.md` — optional lightweight map of possible Order progression, only when the
  caller wants one, from [the Roadmap template](templates/roadmap.md) and
  [the Roadmap format](references/roadmap.md).

Keep only sections the product earns.

## Orders and efforts

An Order names a bounded product outcome that deserves its own Requirements reasoning. It
is a unit of product demand — not a screen, service, task, release, architecture unit,
team boundary, or renamed epic. It must be bounded enough for focused discovery or
Requirements without reopening product-level decomposition.

An Order is a major version of its subject. It answers exactly one north-star question,
consumes what earlier Orders established, and unlocks the next question. The roadmap
reads as a chain of newly answerable questions, and an Order ends when its question is
answered; the next question belongs to another Order.

Each Order points to a stable `docs/chronicles/<order>/` directory whose `requirements.md`
Requirements will own. Keep Order directories flat and represent feature nesting in
`charter.md` so hierarchy can change without moving downstream artifacts. A later Order
on the same subject joins its version tag to the slug (`docs/chronicles/rate-negotiation-v2/`)
and is its own effort with its own Chronicle.

An Order whose subject has a Vision is detailed in that Vision; `charter.md` keeps only
its index line. An Order without a Vision keeps its block in `charter.md`. Either way
each Order records only what helps Requirements begin:

```text
name, with a version tag when the subject has earlier Orders
north star
outcome
use case
place in the feature map
consumes: outcomes of earlier Orders it logically relies on
unlocks: the question the next Order can take up
fixed constraints
open decisions
requirements readiness
discovery questions when needed
discovery findings when available
requirements link
```

## Requirements readiness

Each Order records one of two readiness states:

- `Discovery` — a consequential factual or experiential question needs evidence before
  Requirements can proceed faithfully.
- `Ready` — available intent and evidence are sufficient to begin Requirements.

Do not default an Order to `Discovery` because it is novel, complex, or uncertain. Use it
when the caller asks for discovery or when a specific question cannot be answered from
supplied evidence or accessible code and its answer could materially change requirements.
Missing product authority is not a research question; keep an undecided product choice
visible for the caller rather than treating more evidence as approval. Record focused
discovery questions and link findings when available. When reviewed findings answer every
consequential question, update the Order to `Ready`.

## Anchoring Orders

Charter may hold many candidate Orders while direction is unsettled. The moment the human
agrees on an Order as an anchor point (such as V1 or V2 of a subject), translate it into
`docs/chronicles/<order>/requirements.md` before Charter ends. Create the file with
status `draft`, the Order as governing input, the north star verbatim as the guiding
question, and the Order's outcome, use case, consumes, unlocks, fixed constraints, and
open decisions carried in as the opening content. Write nothing the Order does not
already say. Create no `chronicles.md` and no other artifact for it.

An agreed Order without an anchor is Charter work left undone; a candidate Order the
human has not agreed to gets no anchor. When an Order's north star or outcome later
changes in Charter, update the anchor's header and guiding question in the same pass so
the two never disagree.

## Boundary with execution

Charter describes how outcomes belong together in the product. Planning later decides
which workspace changes execute together:

```text
Order != Specification
Order != Step
Feature != Task
Charter dependency != execution sequence
```

Order, Plan, and Step share one altitude-independent vocabulary: a framing question
(north star), what each consumes, what it introduces, and what it unlocks.

## Composing

Choose Interactive, Capture, or Extrapolation mode from
[Composition modes](references/composition-modes.md). Interactive and Capture run only
where the human can be reached live; a dispatched worker composes by Extrapolation and
returns consequential questions for relay.

Apply [Composing the product map](references/composing-the-map.md) for placement, forming
Orders, and evolving the map. Charter work is done when every item in that reference's
Review list holds for the current `product.md` and `charter.md`; the artifacts are the
review point, not proof that every product question is settled.
