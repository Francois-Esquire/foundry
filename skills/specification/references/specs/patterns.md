# Applied patterns

Name the reusable strategies that resolve recurring pressure in this specific design.
Patterns are consequences of analysis, not a catalog to impose on the effort.

## Work

For each candidate pattern, record:

- the observed pressure or repeated problem;
- the forces and constraints that make it non-trivial;
- the implementation rule implied by the accepted strategy and its relevant
  alternatives;
- the exact scope where it applies and where it does not;
- consequences, costs, failure modes, and evolution implications; and
- the architecture and interfaces it realizes without modifying them.

If resolving the pressure requires selecting a new structural strategy, report the
conflict rather than selecting it here.

Reject patterns that merely rename one local implementation choice, anticipate an
unobserved future, or force the domain into a familiar technical shape.

## Use in a Spec

Record an applied pattern only inside the numbered Specs it governs. State the pressure,
bounded rule, affected contracts, and consequences. Do not create a pattern catalog.

## Completion criterion

Every recorded pattern answers an evidenced recurring pressure, has bounded scope and
known consequences, and leaves ownership, seams, and interfaces consistent with the
accepted design.
