<!-- Required: header, Summary, Constraints, Current shape when a system exists, Architecture with Module map, Interfaces and flows, Data and state, Decisions, Complexity comparison when the architecture adds or replaces structure, Risks and open questions. Omit other sections only when the architecture does not earn them. Remove every instruction. -->

# Architecture: <subject>

> **Status:** <draft | blocked | accepted>
> **Governing input:** <accepted requirements.md, model.md, and evidence>

## Summary

<Two or three sentences: the technical change and the consequential assumption, if any.>

## Constraints

- <technical, operational, compatibility, or environmental constraint>

## Current shape

| Area            | Existing mechanism              | Evidence                                    | Architecture consequence                   |
| --------------- | ------------------------------- | ------------------------------------------- | ------------------------------------------ |
| <relevant area> | <current structure or behavior> | <code, test, configuration, or observation> | <reuse, deepen, replace, split, or remove> |

## Architecture

### Module map

```text
[<Caller>] --uses--> [<Module>: <owned responsibility>]
                         |
                         └─ through <Interface> --> [<Module>: <owned responsibility>]
```

| Module   | Existing/new      | Location                  | Owns                            | Interface                | Depends on     | Architecture change                                 | Complexity hidden                  |
| -------- | ----------------- | ------------------------- | ------------------------------- | ------------------------ | -------------- | --------------------------------------------------- | ---------------------------------- |
| <module> | <existing or new> | <current or planned path> | <responsibility and invariants> | <what callers must know> | <dependencies> | <reuse, deepen, modify, create, replace, or remove> | <behavior or mechanism kept local> |

## Interfaces and flows

```text
[<Participant>] --<operation or trigger>--> [<Interface>]
                                                |
                                                v
                                      [<Owning Module>]
                                                |
                         <result, event, or error> --> [<Observer>]
```

<Trace one representative use and one consequential awkward path. Name the failure owner. Do not restate the diagram.>

## Data and state

| Data or identity   | Owner           | Source of truth                | Consistency            | Persistence          |
| ------------------ | --------------- | ------------------------------ | ---------------------- | -------------------- |
| <data or identity> | <owning module> | <authoritative representation> | <required consistency> | <storage or derived> |

> **Structures:** [`structures.md`](structures.md) declares the tables, types, and use cases these owners realize.

## Cross-cutting architecture

| Concern          | Owner                       | Architecture                      | Failure responsibility                    |
| ---------------- | --------------------------- | --------------------------------- | ----------------------------------------- |
| <earned concern> | <module or external system> | <mechanism and enforcement point> | <detection, response, and recovery owner> |

## Decisions

| Decision               | Alternatives            | Rationale                            | Consequences                                            |
| ---------------------- | ----------------------- | ------------------------------------ | ------------------------------------------------------- |
| <architectural choice> | <credible alternatives> | <deciding constraints and tradeoffs> | <effects on ownership, interfaces, data, or operations> |

## Complexity comparison

<When the architecture adds or replaces structure: the divergent candidate from a different layer, the axes compared, and why the chosen shape beats both it and the simplest capability that satisfies the outcome. Omit only when nothing added structure.>

## Risks and open questions

- <technical risk, assumption, uncertainty, or unresolved architectural decision>
- <disagreement with requirements.md or model.md, the decision it needs, and its owner; omit when none>
