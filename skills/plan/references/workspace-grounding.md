# Workspace grounding

Grounding identifies the implementation delta between accepted Specs and the place
where they must become real. Inspect only what changes the Plan.

## What to find

For each relevant Spec, locate:

- the current owner and implementation path;
- modules, files, data, systems, or assets that must change;
- consumers and compatibility paths affected by the change;
- migrations, removals, or staged transitions;
- dependencies that constrain execution order;
- available direct and integrated checks;
- access or evidence limits.

Follow the current path far enough to see its observable result and affected consumers.
Do not inventory unrelated packages or repeat the repository tree.

## Map the delta

State the relationship directly:

```text
current state -> required change -> specified target state
```

Use concrete verbs such as extend, add, migrate, preserve, replace, remove, or prove.
Distinguish inspected locations from likely ones.

The workspace explains implementation effort. It does not override accepted ownership,
module boundaries, dependency direction, interfaces, or contracts.

## Handle contradictions

Separate three cases:

- **Implementation delta:** the workspace differs, but the accepted target remains
  executable. Plan the change.
- **Execution uncertainty:** the target remains valid, but coupling, migration, or
  missing proof makes the route uncertain. Sequence work to expose the risk early.
- **Upstream conflict:** implementation appears to require different behavior,
  ownership, architecture, or contract semantics. Report the conflict and stop the
  affected path.

Do not invent an adapter, temporary contract, data model, or ownership transfer to hide
an upstream conflict.

## Place the findings

Put the shared baseline and important current-to-target changes in `plan.md`. Put exact
locations, affected consumers, and local checks in the Step that uses them. Prefer links
and short facts over archaeology narration.
