# Interface contracts

Specify how callers and neighboring parts use the shaped design. An interface is
everything a participant must know to interact correctly, not only a signature.

## Work

- Begin from the surface already exercised in architecture. Deepen it here;
  do not restart from an implementation-shaped signature.
- Start with representative wished usage or interaction, then complete the accepted
  contract.
- Name the interface owner, participants, direction, and dependency rule.
- Define operations, inputs, outputs, events, and their domain meanings.
- Specify invariants, ordering, defaults, optionality, idempotency, errors, and
  lifecycle behavior where relevant.
- Define compatibility, versioning, performance, or accessibility obligations only
  when the governing input or accepted architecture makes them material.
- Curate what is public and keep implementation details behind the seam.
- Apply the depth test: remove pass-through operations, minimize what callers must
  learn, and confirm the public surface is also a sufficient test surface.
- For each abstraction in the surface — an interface, variant, wrapper, or indirection —
  name the present variation it buys; if none, collapse it to the concrete shape.
- Walk success, absence, failure, interruption, repetition, and recovery scenarios.

If a clean interface requires different ownership, modules, or dependency direction,
report the conflict rather than creating a convenient exception.

## Use in a Spec

Keep usage, complete semantics, and deliberately hidden responsibilities together in
the numbered Spec that owns the public contract. Do not create one global interface
artifact.

## Completion criterion

Every cross-boundary behavior can be exercised without guessing its owner, contract,
semantics, failure behavior, or dependency direction, and each surface remains
consistent with the domain and architecture.
