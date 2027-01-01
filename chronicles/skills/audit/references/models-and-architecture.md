# Models and architecture

Use these tests for ontologies, domain models, system designs, module structures,
architectures, component models, data models, and their governing decisions.

## Conceptual model tests

- Give each important entity an identity criterion: what makes it this thing, and
  what changes can it survive while remaining the same thing?
- Check categories for overlaps, gaps, role/type confusion, and accidental dependence
  on the current implementation.
- Trace relationships, cardinality, ownership, construction order, and lifecycle
  dependency.
- Walk representative behaviors through state transitions, invariants, exceptional
  paths, and termination.
- Test whether the vocabulary means the same thing across requirements, model,
  architecture, and code-facing specifications.

## Architectural tests

- Assign every consequential responsibility and invariant an owner.
- Draw dependency directions and search for cycles, backchannels, shared mutable
  ownership, and abstractions that require consumers to understand internals.
- Trace data and control from entry through persistence, side effects, recovery, and
  observation.
- Walk cross-module scenarios, including partial failure, retry, cancellation,
  cleanup, and migration.
- Compare the target architecture with relevant workspace evidence. Treat current
  structure as a constraint or delta, not automatic design authority.
- Test whether conditional specifications refine the architecture or quietly compete
  with it.

## Smell probes

Probe for responsibilities split by technical layer rather than domain meaning,
interface surfaces wider than their stable concepts, policy hidden in transport,
temporal coupling, duplicated sources of truth, leaky lifecycle control, and modules
that are shallow despite carrying many concepts.

Use [Surfaces and usage](surfaces-and-usage.md) for every public or cross-boundary
contract whose usability materially affects the design verdict.
