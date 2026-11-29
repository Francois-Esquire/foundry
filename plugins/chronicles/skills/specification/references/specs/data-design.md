# Data contracts

Use when data behavior is a cross-cutting design concern rather than a local module
detail.

- Preserve the accepted conceptual ownership separately from storage location.
- Make authoritative records, derived views, identifiers, relationships, and
  lifecycle precise within the accepted data boundaries.
- Specify consistency, concurrency, transaction, ordering, retention, deletion,
  privacy, and recovery semantics where required.
- Map read and write paths across architectural seams without letting a database
  schema become the domain or interchange model.
- Identify schema-evolution and backfill obligations without turning them into a
  delivery plan.

If data ownership, authority, persistence boundaries, or cross-boundary direction are
missing, report the conflict rather than settling it in Specification.

Apply this lens inside each numbered Spec whose contract carries data across a seam.
Do not create a data artifact merely because this lens was used.

Complete the specification when every material datum has an owner and lifecycle, every
cross-boundary representation is deliberate, and failure or concurrency cannot force
implementation to invent data semantics.
