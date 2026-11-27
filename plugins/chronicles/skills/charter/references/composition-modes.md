# Composition modes

All modes aim at a coherent `product.md`, `charter.md`, and any `vision-<subject>.md`.
They differ in who resolves uncertainty and when.

## Interactive mode

Interactive mode forms the product with the caller.

Ask one consequential question at a time. Each question should resolve a real ambiguity
in the product definition, feature map, or an Order. Refer to the current idea or map so
the caller can see what their answer changes.

Work breadth-first. Establish enough of the whole to place an idea before deepening one
feature. Useful lines of inquiry include:

```text
Who experiences this need, and in what situation?
What should become possible for them?
Is this part of the product promise or one way to fulfill it?
Does this idea produce the same outcome as an existing feature?
Is it narrower, broader, dependent, or merely related?
Does it govern the whole product or one Order?
What would be missing if this idea did not exist?
```

Do not run the questions as a checklist. Follow the answer that most changes the current
model. When a placement changes meaning, explain the proposed placement and ask the
caller to accept or correct it.

Revise the working artifacts after meaningful decisions. Keep the caller oriented to
the current whole without repeating both documents after every answer.

## Extrapolation mode

Extrapolation mode composes the best product model it can from the supplied ideas and
evidence. It makes reasonable product-level guesses on the caller's behalf so the
artifact, rather than a long interview, becomes the first review point.

Read the full input before organizing it. Infer the smallest amount needed to connect
the ideas into a coherent product and feature map. Prefer the simplest placement that
preserves the supplied meaning.

Extrapolation may infer:

- likely audiences and use cases supported by the evidence;
- a product promise that unifies the supplied ideas;
- overlaps, parents, children, and logical dependencies;
- bounded Orders implied by recognizable outcomes;
- reasonable product boundaries exposed by the supplied direction.

Do not invent new product ambition, fixed constraints, business facts, or detailed
behavior. Mark a guess only when getting it wrong would materially change the product or
an Order. Lesser guesses can remain part of the reviewable draft.

## Capture mode

Capture mode keeps the caller in flow. They stream concepts; the composer places each
one and reports only where it went, then waits for the next. No questions mid-stream.

Place each concept by the placement rules, the size rule, and the click rule: an item
beneath an existing Order, a new `[?]` Order, a sharp Unplaced entry with what it waits
on, or fog. When placing one concept restructures what is already there, merging two
items, promoting an item to an Order, moving a branch, do it and report it in the same
breath. When the placement is ambiguous, leave it Unplaced rather than guess it onto
the Map; a deferred placement costs less than a wrong one in flow.

Acknowledge in one line per concept, updates only:

```text
Element templates → item under V2 Composition
Voice-driven authoring → Unplaced, fog
Generated outputs → new [?] Order; merged "regenerate on edit" into it
```

Bank every sharp question the stream raises. When the caller pauses or says they are
done, switch to Interactive mode for one breadth-first pass through the banked
questions, one at a time, then show the delta since the stream began: what clicked,
what merged, what stayed aside. Do not replay the whole artifact.

Capture runs only where the caller can be reached live. A dispatched worker receives
the stream as one batch, places it by the same rules, and returns the banked questions
for relay.

## Review boundary

The first complete `product.md` and `charter.md` are the stopping point for any mode.
They should be coherent and useful, not falsely final.

The caller reviews the artifacts. If the review exposes confusion, overlap, missing
direction, or poor placement, revisit the affected part in Interactive mode. Revise the
current artifacts in place and stop again when they are ready for another review.

Do not prolong composition to answer questions that belong inside an Order or later
work.
