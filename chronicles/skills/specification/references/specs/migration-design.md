# Migration contracts

Use when an accepted transition from current to target needs precise behavior and
proof.

- Define current, transitional, and target states without weakening the target
  architecture.
- Identify compatibility surfaces, data transformation, coexistence, cutover,
  rollback, and retirement semantics.
- State the accepted owner of truth and behavior at every transitional state.
- Protect interfaces and dependency direction from temporary alternate seams that
  would become accidental architecture.
- Record ordering constraints and proof needed at state transitions without creating
  implementation Steps or Tasks.

If a transitional state's owner, compatibility seam, or dependency direction is not
accepted, report the gap rather than designing it here.

Apply this lens inside the numbered Spec that owns the transitional contract. Do not
create a migration artifact merely because this lens was used.

Complete the specification when every transitional state is valid and owned, the target
design remains intact, and implementation need not invent transition semantics.
