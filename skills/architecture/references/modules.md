# Module design

A module is a unit of responsibility that hides decisions. It is not necessarily a
directory, package, service, class, deployable, or domain concept.

## Find ownership

Assign a module when a coherent responsibility and its invariants need one technical
owner. Separate semantic ownership from mechanical assistance: persistence, transport,
rendering, and execution can serve a concept without owning its meaning.

For each participating module, define:

| Field             | Question                                                                |
| ----------------- | ----------------------------------------------------------------------- |
| Responsibility    | What decision or behavior belongs here?                                 |
| Invariants        | What must this module keep true?                                        |
| Interface         | What is the smallest useful surface callers need?                       |
| Hidden complexity | What knowledge stays behind that surface?                               |
| Dependencies      | What capabilities does it require, and in which direction?              |
| Failure ownership | Which failures can it detect, handle, or expose?                        |
| Change            | Is it reused, deepened, modified, split, created, replaced, or removed? |

## Prefer depth

A deep module provides substantial useful behavior through a small interface. Its
interface includes everything callers must know: operations, types, errors, ordering,
configuration, performance expectations, and temporal constraints.

Pressure-test depth:

- Could meaningful implementation complexity be deleted without changing callers?
- Are callers coordinating steps the module should own?
- Do callers understand storage, transport, retries, or ordering unnecessarily?
- Does the interface expose options that only its implementation needs?
- Can the important behavior be tested through the public surface?

Move coherent complexity inward. Do not hide consequential behavior or failure behind
an interface so vague that callers cannot reason about it.

## Test extension fitness

Before adding a module, store, identifier, clock, adapter, or seam, ask:

1. Which required behavior or repeated pressure earns it?
2. Does the responsibility fit an existing module's purpose and invariants?
3. Does an ecosystem package, industry standard, or codebase convention already own it?
4. Would adding it deepen that module behind the same or a smaller interface?
5. Would it instead add unrelated modes, conditionals, ordering, or failure semantics?
6. What residual responsibility remains after existing capabilities are used?

Choose the smallest coherent treatment:

- **Reuse** when the current interface already owns the capability.
- **Deepen** when new behavior fits and hides more useful work.
- **Modify** when the responsibility fits but the surface or internals must change.
- **Split** when identity, lifecycle, consistency, or failure ownership diverges.
- **Replace** when the existing abstraction encodes the wrong model.
- **Adopt** when an existing package, industry standard, or codebase convention already
  owns the responsibility and survives scrutiny — maintenance cadence, security posture,
  activity, and API quality — against the outcome it must serve. Wrap it behind the
  module's own interface so it can be swapped. A package that fails scrutiny is not a
  shortcut; a bespoke build that exists because the survey was skipped is a regression.
- **Create** when no coherent owner exists.
- **Remove** when the target design makes the mechanism unnecessary.

One hypothetical implementation does not automatically earn an adapter seam. A seam
is real when variation, isolation, ownership, or an external boundary requires it.

## Map modules without flattening them

```text
[Caller] --small interface--> [Deep module]
                                  | owns decisions and invariants
                                  +--> [required capability]
```

List every participating module, including existing modules left unchanged when their
role matters to the target flow. The map should explain ownership and dependency
direction, not reproduce the folder tree.
