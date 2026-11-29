# Composing the product map

Use this when forming or revising `product.md` and `charter.md`. Choose the composition
mode first from [Composition modes](composition-modes.md); read
[Product model](product-model.md) when creating or materially revising `product.md`.

## Placement rules

Test each idea against the current product and Charter.

| Relationship                           | Placement                                                          |
| -------------------------------------- | ------------------------------------------------------------------ |
| Same intended outcome                  | Merge them and preserve useful aliases or distinctions.            |
| Narrower outcome                       | Place it beneath the broader feature.                              |
| Broader outcome                        | Promote it to a parent or product area.                            |
| Distinct outcome with logical reliance | Keep separate Orders and record the dependency.                    |
| Product-wide rule                      | Place it in product principles, boundaries, or constraints.        |
| Fixed solution choice                  | Preserve it as a constraint on the affected Order or product.      |
| Possible implementation                | Keep it out of the product map unless it changes intended meaning. |

Hierarchy answers where an idea belongs. Dependencies answer which other product
outcomes it logically relies on. They do not prescribe implementation order. Do not use
hierarchy, logical dependency, and execution sequence as substitutes for one another.

Avoid forced balance. One product area may contain many features while another contains
one. The map should reflect the product, not a visually tidy taxonomy.

## Boundary with execution

Do not force downstream work to mirror the product map.

```text
Order != Specification
Order != Step
Feature != Task
Charter dependency != execution sequence
```

One Order may produce several Specifications and Steps. Several Orders may converge
into one Step when accepted architecture, contracts, and the real workspace make them
one coherent change.

## Forming Orders

Work backward from the product promise and Destination:

> What recognizable outcomes need to become true for this product to fulfill its
> promise?

When the subject has a Vision, form Orders on its Map by [Vision to Map](vision.md)
and keep only the index line here. Otherwise form the next Order
from the gap between two states:

```text
Today the product can ...
It still cannot answer ...
Therefore the next Order is ...
```

That gap becomes the Order's north star: one question, not a feature list. Then state
what must be true when the Order is complete; that statement is what Requirements will
make testable. Work backward from it to find which earlier Orders it consumes and which
question it unlocks. When an accepted Order reports what it now knows and still does not
know, the "still do not know" is the seed of the next Order on the same subject; give
it a version tag rather than a new subject name.

Each Order should contain only what helps requirements begin. Merge Orders that differ
only in wording. Split an Order when it contains outcomes that can change independently
or when requirements would still need product-level decomposition. Stop an Order at its
north star: do not extend it because related ideas exist.

Keep related Orders separate when each produces a recognizable outcome. Record the
relationship instead of collapsing them into one vague feature.

## Evolving the product

The product definition and feature map are living documents. New evidence, ideas, and
implemented work may change both.

When updating them:

- compare new ideas with the current product promise, use cases, boundaries, and Orders;
- merge aliases and overlaps instead of accumulating duplicates;
- move, split, combine, or rename features when the current hierarchy no longer explains
  the product;
- update affected Order links and dependencies;
- keep completed Orders visible in the product map and roadmap when present, and link
  their implemented result from the Order details when known;
- preserve a major decision only when it explains the current direction or a meaningful
  change in the map.

Edit the current definition in place. Do not append a changelog of routine refinements
or retain stale features merely to preserve history. Archival behavior remains outside
this skill until its rules are defined.

Accepted implementation may feed product truth back into Charter. Update the map when
an Order is fulfilled, the delivered outcome materially differs, features prove to be
one outcome or need splitting, a new Order appears, an Order becomes obsolete, or the
product direction changes.

Keep that feedback at product altitude. Do not copy back Steps, Tasks, changed files,
technical sequencing, or architecture internals. Record the accepted product result and
revise the current map in place.

## Review

Before finalizing, read both documents from the top:

- A reader should understand the product before seeing its feature map.
- The map should cover the foreseeable product without pretending every future feature
  is already known.
- Every feature should have a clear parent or an explicit product-wide role.
- Every Order should express one bounded outcome and point to one stable requirements
  location.
- Every Order should carry one north star, name what it consumes, and name what it
  unlocks; the roadmap should read as a chain of newly answerable questions.
- Every Order should be detailed in exactly one place: its Vision or its
  `charter.md` block, never both.
- Every Order should state whether it needs Discovery or is ready for Requirements.
- Discovery should name a consequential evidence question, not general uncertainty or
  an unresolved product decision.
- Similar ideas should be merged, nested, or distinguished deliberately.
- Dependencies should express logical reliance, not delivery order.
- Downstream Specifications, Steps, and Tasks should not be forced to mirror Orders.
- Open direction should remain visible where it changes the product or an Order.
- Implementation feedback should change Charter only when it changes product truth.

Stop when the whole is useful at a glance and each Order can be deepened independently.
