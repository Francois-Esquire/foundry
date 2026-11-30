# Examples — opinionated "what good looks like," loaded selectively

These are **finely tuned worked designs**: concrete, domain-specific shapes that embed our design
principles and opinions about how a particular kind of thing should work. Unlike `references/`—the
method—an example is **only right for its domain and altitude.**

## The hazard — and the rule

An example is a _shape_. Load one whose domain doesn't match the work and it **imprints the wrong
shape**: a React-component example will quietly push a server-side API toward component thinking, and
the design comes out misshaped. So:

> **Load only the example whose domain matches the accepted design. If none match,
> load none. Never bulk-load this folder.**

- **Keyed off the design.** The accepted design names the altitude and domain or medium. Only then consult the
  manifest below and pull the matching example.
- **One at a time.** If two genuinely apply, prefer the one at the closer altitude; don't stack them.
- **Zero is a valid answer.** No match → design from the method alone. A forced-fit example is worse
  than none.
- **An example shows, it doesn't dictate.** It's a worked example of good craft, not a template to
  fill. Take the _principles and shape_; don't copy its specifics into an unrelated domain.

## Manifest

Load when the work's domain matches a row. (Expanding surface — add rows as examples land.)

| Load when the work is…                                                          | Example                                         |
| ------------------------------------------------------------------------------- | ----------------------------------------------- |
| A UI component for a **design system** (its API, variants, composition, tokens) | [UI component](./ui-component-design-system.md) |
| A frontend **feature or page** with data, states, composition, and proof        | [Frontend feature](./frontend-feature.md)       |

## Self-correction — the example comparison

Loading during orientation is only the first use. The second is the payoff: once you have a **draft
surface**, and a matching example exists, hold the design up against it. The example is a purposeful
worked shape, so the **gap between your design and it is a question worth answering.**

1. Lay your design's interface beside the example's **principles** (§2) and **interface** (§3).
2. For each principle the example embeds, ask: _does my design honor it?_
3. Classify every divergence:
   - **Justified** — the domain genuinely differs. Keep it, and note _why_ (this is the design talking
     back).
   - **Drift** — you simply missed it. Correct toward the example.
4. The list of drifts is your correction list; the justified divergences stay.

**This is two-way.** The loop corrects the _design_ — and the _corpus_. A **justified** divergence that
keeps recurring across designs is the example being incomplete: promote it (add a variant, a caveat,
or a new example). So designs sharpen against examples, and examples sharpen from designs. That is
the self-correcting mechanism.

> **Guardrail:** the comparison is _justify-or-correct each divergence_, never _erase all divergence_.
> Forcing the design to match imprints the wrong shape — the exact failure the load rule warns about.
> This is a working specification check. Acceptance and proof deepen it later.

## The shape of an example

Every example follows the same sections, so they're predictable to load and to write:

1. **Domain & when to load** — the exact trigger; what's _out_ of scope.
2. **Principles embedded** — the opinions this example encodes (the load-bearing part).
3. **The designed surfaces** — contracts, composition, flows, or interactions at the example's
   natural altitude.
4. **The worked shape** — code, topology, state matrices, or other concrete material that makes the
   design falsifiable without becoming an implementation template.
5. **Rationale & anti-patterns** — why this shape, and the tempting wrong turns it rejects.
6. **scope note** — what it deliberately omits.

## Adding one

Write the file in the shape above, add a manifest row with a _precise_ domain trigger, and keep the
opinions explicit — an example with no opinions is just sample code.
