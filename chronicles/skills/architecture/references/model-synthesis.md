# Model synthesis

Use this when a domain model, ontology, behavioral model, or equivalent account of the
problem exists. The model supplies meaning; architecture assigns technical ownership
and mechanisms.

## Preserve meaning before choosing shape

Extract the model's load-bearing distinctions:

- vocabulary and conceptual boundaries;
- identities and value-like concepts;
- invariants and decision owners;
- commands, observations, events, and background behavior;
- state transitions, ordering, failure, and recovery; and
- external actors and systems.

Do not map every noun to a module, type, table, service, identifier, or event. Several
concepts may belong behind one deep interface; one concept may require several
technical participants while retaining one semantic owner.

## Map behavior to architecture

Trace each representative behavior through the proposed structure:

```text
actor or trigger
  -> entry surface
  -> decision owner
  -> state or external effect
  -> required observation
```

For each route, ask:

- Where is the invariant enforced once?
- What must the caller know?
- Which part owns failure and recovery?
- Does a serving representation leak inward?
- Is an observation being incorrectly implied by a write path?

Use a compact synthesis map:

| Modeled concern          | Required behavior or invariant | Technical owner | Surface or mechanism                        |
| ------------------------ | ------------------------------ | --------------- | ------------------------------------------- |
| <concept or interaction> | <what must remain true>        | <module>        | <operation, event, computation, or adapter> |

## Reconcile with current reality

Compare the clean conceptual shape with archaeology in both directions:

```text
model -> clean ownership -> target architecture
current obligations -> constraints and reusable mechanisms -> target architecture
```

The model should prevent accidental code structure from defining the domain. Current
evidence should prevent a conceptually elegant design from ignoring real obligations.
Neither silently overwrites the other.

When they conflict, identify whether the issue is a model ambiguity, an implementation
constraint, an incidental legacy shape, or a genuine contradiction. Preserve the
uncertainty when the available evidence cannot decide it.
