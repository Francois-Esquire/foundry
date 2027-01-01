# Component contracts

Use when an experiential or UI surface needs a component structure deeper than the
architecture anchor can carry clearly.

- Map experiences and states to the accepted component responsibilities.
- Make accepted composition, ownership, data entry points, actions, and state
  boundaries implementation-precise.
- Name the anatomy—frame, region, item, control, overlay, and state surface—and cut
  seams only where a part varies, is reused, or requires independent control.
- Choose deliberately among a single surface, compound parts, sibling groups, and
  overlapping layers; avoid both a monolith behind a prop wall and speculative
  fragmentation.
- Separate domain and application behavior from presentation concerns.
- Detail the accepted reusable primitives, feature components, layouts, and integration
  edges.
- Keep component contracts in domain and experience vocabulary. Map live transport,
  query, or store data through containers at the concept-owning seam rather than
  imprinting those representations onto render surfaces.
- Require fixtures that exercise the render side without the application runtime or
  live transport; data entry and testability are part of the component boundary.
- Cover loading, empty, failure, interruption, responsive, and accessibility states
  where they matter.
- Keep component boundaries consistent with the accepted architecture and interfaces.

If the required component owner, boundary, composition, or integration edge is absent
or incoherent, report the conflict instead of inventing it here.

Apply this lens inside the numbered Spec that owns the component contract. Do not
create a component artifact merely because this lens was used.

Complete the specification when the experience can be implemented without inventing its
component ownership, composition, state boundaries, or connection to the system.
