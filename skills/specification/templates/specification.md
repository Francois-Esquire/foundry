<!-- Required: header, Contract graph, Shared contract, Specs when any exist, Acceptance, Unresolved contradictions. Omit other sections only when the work does not earn them. Remove every instruction. -->

# Specification: <subject>

> **Status:** <draft | blocked | accepted>
> **Governing input:** <accepted requirements.md, model.md, architecture.md, structures.md>

<Explain the implementation contract this package establishes, how the accepted model
and architecture shaped it, and the most important judgment used to divide the work.
Name any consequential uncertainty that still limits the specification.>

## Contract graph

```text
[<Caller>]
  --<intent, call, message, event, or observation>-->
[<Interface at accepted seam>] --> [<Owning module>]
  --<result, effect, event, or error>-->
[<Caller or observer>]
```

<Every accepted seam appears here and reaches a contract below or in a numbered Spec.
Name the seam that has no contract yet and why.>

## Shared contract

<Explain the definitions, invariants, behavioral rules, error semantics, compatibility
constraints, or quality obligations that govern more than one specification. Keep
concern-local detail in its owning document.>

| Concern                                                         | Governing rule | Consequence                          |
| --------------------------------------------------------------- | -------------- | ------------------------------------ |
| <term, invariant, state, error, quality, or compatibility rule> | <precise rule> | <what implementations must preserve> |

## Specs

<Explain why each supporting Spec stands alone. Create one only when its public
contract would make this document hard to read.>

| Spec                                 | Public contract     | Participants                    | What it establishes         |
| ------------------------------------ | ------------------- | ------------------------------- | --------------------------- |
| [Spec 01: <name>](spec-01-<name>.md) | <cohesive contract> | <callers, owner, and observers> | <most important guarantees> |
| [Spec 02: <name>](spec-02-<name>.md) | <cohesive contract> | <participants>                  | <guarantees>                |

## Cross-Spec behavior

<Show only interactions that cross specification boundaries. Prefer a compact route or
sequence over repeating each specification.>

```text
<trigger>
  -> <participant: responsibility>
  -> <participant: responsibility>
  -> <observable result>

<failure or interruption>
  -> <owner: response>
  -> <recovery or terminal outcome>
```

| Interaction   | Participants   | Contract                                  | Failure owner                 |
| ------------- | -------------- | ----------------------------------------- | ----------------------------- |
| <interaction> | <participants> | <ordering, data, event, or response rule> | <owner and required behavior> |

## Acceptance

<Capture obligations that span several Specs. Keep local acceptance criteria with
their owning Spec.>

| Behavior   | Situation                  | Observable result         | Prohibited result        | Evidence needed                     |
| ---------- | -------------------------- | ------------------------- | ------------------------ | ----------------------------------- |
| <behavior> | <precondition and trigger> | <what must be observable> | <what must never happen> | <proof through the public contract> |

## Unresolved contradictions

- <Conflicting or missing authority, its implementation consequence, and the decision required. Omit when none remain.>
