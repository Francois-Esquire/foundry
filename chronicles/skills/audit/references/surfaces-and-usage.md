# Surfaces and usage

Use these tests for APIs, commands, events, protocols, schemas, component contracts,
service boundaries, file formats, and other surfaces through which work is used.

## Pseudo-build test

Write the smallest realistic consumer against the proposed or existing surface.
Include setup, the primary operation, composition with a neighbor, one failure path,
and cleanup. The example is evidence for the audit, not production implementation.

Inspect what the caller had to know:

- ordering or lifecycle rules not expressed by the surface;
- invariants maintained by hand;
- internal identifiers or storage shapes leaking outward;
- translations repeated across consumers;
- missing operations that force awkward workarounds; and
- failure or partial-success states the contract cannot represent.

## Misuse test

Attempt the plausible wrong call a rushed or unfamiliar consumer will make. Check
whether names, types, defaults, state restrictions, and error behavior prevent the
mistake, reveal it quickly, or allow silent corruption.

## Composition test

Connect the surface to every in-scope neighbor. Test direction, identity transfer,
atomicity, retries, cancellation, backpressure, versioning, and error translation as
applicable. Two locally elegant interfaces can still form a rotten joint.

## Depth test

Compare the complexity hidden behind the surface with the complexity imposed on its
consumer. A strong surface makes common use simple while retaining enough semantic
power for necessary variation. Flag wrappers that merely rename internals and broad
surfaces that export policy or lifecycle management to callers.
