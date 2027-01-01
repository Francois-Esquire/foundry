# Document types

Choose form from the reader's task. File type and source format do not determine the
document.

| Reader task                                     | Primary form                      | Essential content                                                                                          |
| ----------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Use or change a package safely                  | README, with earned linked guides | Purpose, boundaries, basic use, vocabulary, ownership, important behavior, extension and validation path   |
| Understand why the system has its current shape | Conceptual or architecture guide  | Vocabulary, responsibilities, seams, flows, decisions, consequences, and known tensions                    |
| Call a stable surface correctly                 | API or interface reference        | Contract, inputs, outputs, errors, lifecycle, invariants, examples, and version or compatibility notes     |
| Complete a concrete task                        | How-to guide                      | Preconditions, ordered actions, verification, recovery, and links to underlying concepts                   |
| Learn the system progressively                  | Tutorial                          | A working path with explanation at the moment each concept becomes relevant                                |
| Operate or recover a running system             | Runbook                           | Signals, diagnosis, bounded actions, safety constraints, escalation, recovery, and proof of restoration    |
| Change the code safely                          | Contributor guide                 | Ownership, extension seams, local workflow, validation, compatibility obligations, and review expectations |
| Preserve a consequential choice                 | Decision explanation or ADR       | Context, decision, alternatives, consequences, authority, and supersession conditions                      |

## Selection rules

1. Use the caller's requested form when it can serve the reader honestly.
2. Update the current canonical document instead of creating a competing explanation.
3. Split reference from guidance when exhaustive contract detail would bury the task.
4. Split operations from architecture when emergency use needs a shorter and safer path.
5. Keep historical explanation out of the current guide unless it explains a surviving
   constraint or points to a dedicated history/decision record.
6. Prefer links over duplicated truth when another document owns the detail.

## Scope calibration

A document should be as broad as the reader's task and no broader. Code adjacency does
not mean file adjacency: a package guide may need cross-package consumers, while a
single public interface reference may deliberately exclude its implementation. State
the boundary when a reasonable reader could mistake omitted material for absence.
