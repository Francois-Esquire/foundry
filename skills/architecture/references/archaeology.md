# Architecture archaeology

Use archaeology to discover the current system pressures that can shape or constrain
the design. It is targeted investigation, not repository documentation.

## Start with questions

Turn the intended change into a short set of architectural questions. Examples:

- Where does this behavior enter the system?
- At what layer does this responsibility belong — and am I about to solve it where the
  data or code sits today, rather than where the domain already models it?
- Which module currently owns the decision?
- What data is authoritative, and who mutates it?
- Which callers, consumers, or runtimes constrain the seam?
- What failure, compatibility, or ordering obligation is already encoded?

Do not browse broadly before naming the questions. Each inspected path should answer
one, revise one, or expose a better one.

## Trace the system

Follow representative vertical slices from entry to effect:

```text
entry -> coordination -> domain decision -> state change -> observation
```

For an awkward path, include failure and recovery:

```text
trigger -> partial success -> failure owner -> retry or reconciliation -> visible result
```

Inspect code, tests, configuration, schemas, runtime boundaries, and operational
evidence only where they participate in those traces. Prefer symbols and call paths
over directory inventories.

## Classify findings

| Finding              | Meaning                                            | Architecture treatment |
| -------------------- | -------------------------------------------------- | ---------------------- |
| Obligation           | Behavior or compatibility the target must preserve | Accommodate explicitly |
| Existing capability  | Mechanism that already fits the responsibility     | Reuse or deepen        |
| Constraint           | Boundary the design cannot wish away               | Architecture around it |
| Incidental structure | Historical shape without a current obligation      | Do not inherit it      |
| Transient anchor     | Load-bearing today but slated to change or be removed | Design past it; never a ceiling |
| Contradiction        | Current evidence conflicts with intended behavior  | Surface the conflict   |
| Unknown              | A load-bearing claim lacks evidence                | Keep it unresolved     |

Current code is evidence, not authority over the target shape. Tests can reveal real
contracts, but they can also preserve accidental behavior; connect each constraint to
the intent or consumer that makes it necessary.

Tag every Obligation and Constraint as durable or transient. A shape that is load-bearing
today but slated to change or be removed by this effort or a known adjacent one is a
transient anchor: design past it, never treat it as a ceiling. Ask of each constraint,
"does the consumer or intent that makes this necessary survive the change I am making?" If
none does, reclassify it as incidental or transient — do not inherit it. A limit is a claim
about the durable target, not a fact about today's code.

A spike or benchmark that compares options inside one approach validates the micro-choice,
not the approach: winning "how to slice this cell" silently accepts that the thing is one
cell. Name the framing an experiment assumes and question that framing, not only the winner
inside it.

## Build the current-shape map

Record only findings with a design consequence:

| Area                           | Current owner or mechanism | Evidence                     | Durable consumer or intent      | Consequence                               |
| ------------------------------ | -------------------------- | ---------------------------- | ------------------------------- | ----------------------------------------- |
| <behavior, state, or boundary> | <symbol or module>         | <path, test, or observation> | <who still needs it, or "none"> | <reuse, deepen, split, replace, or leave> |

A row whose durable consumer is "none" is a transient anchor, not a constraint to design around.

Before finalizing the map, reconcile its case set against the domain model's enumerated
behaviors and inputs. Code shows what exists, not what the domain requires: a modality the
model names but the code lacks is an Unknown or a gap to design for, not an absence. When
the code enumerates fewer cases than the model, the map is incomplete — the missing cases
are the signal. Do not let a code inventory cap the case set the domain has already named.

Stop when the important behavior, ownership, state, dependencies, and constraints can
be traced without guessing. More repository knowledge after that point is inventory,
not architecture.
