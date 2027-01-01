---
name: specification
description: >
  Turn accepted architecture and behavior into precise public contracts that
  implementation can satisfy without making new product or architecture decisions.
  Use when callers, module interfaces, APIs, messages, events, data exchanges, errors,
  ordering, retries, compatibility, or observable acceptance behavior must be defined.
  Produce specification.md and numbered spec-NN-name.md files only when supporting
  contracts carry substantial detail. Not for choosing seams, changing ownership or
  domain meaning, planning delivery, writing code, or executing tests.
argument-hint: "[subject]"
---

# Specification

Turn accepted architecture and behavior into precise public contracts that
implementation can satisfy without making new product or architecture decisions.

Architecture chooses modules, ownership, seams, and dependency direction. Specification
defines the contract across each accepted seam. A public contract is anything another
participant must understand, whether the connection is in-process, across a network,
event-driven, file-based, physical, or human-facing.

```text
accepted behavior + accepted seams
  -> contract graph
  -> caller-first public contracts
  -> end-to-end traces
  -> observable acceptance
```

## Governing question

> What must each participant know and guarantee for the accepted behavior to work
> across the accepted seams?

## Inputs

Read the supplied corpus by meaning, not filename. It must establish:

- accepted concepts, behavior, rules, states, events, and invariants;
- accepted modules, owners, seams, dependency direction, and sources of truth;
- accepted tables and types, the architecture's structures, which contracts reference
  rather than redeclare;
- fixed compatibility, security, operational, or external constraints; and
- unresolved questions that affect a public contract.

Do not proceed through a missing domain rule, owner, seam, or dependency decision.
State the contradiction and the contracts it prevents. When a contract needs a shape
the structures do not declare, report it to Architecture; do not invent it here.

## Workflow

### 1. Build the contract graph

Start from accepted behavior. Map every capability, event, state change, and observation
to the architectural participants that make it real.

```text
[Caller]
  --<intent, call, message, event, or observation>-->
[Interface at accepted seam]
  --> [Owning module]
  --<result, effect, event, or error>-->
[Caller or observer]
```

For each connection, identify:

- the initiator and receiver;
- the owner of the behavior and invariants;
- the accepted seam and dependency direction;
- the information crossing the seam;
- the observable result, effect, event, refusal, or error; and
- the owner of failure handling and recovery.

Every important behavior must reach its accepted owner through a public contract.
Every public contract must realize accepted behavior.

### 2. Define the contract from the caller's view

Read [interfaces](references/specs/interfaces.md). Begin with representative usage. It
should express the caller's intent and result without exposing private coordination,
storage, providers, or transport details.

Define only what a caller must know:

- the contract's purpose, owner, participants, and direction;
- operations, commands, queries, messages, events, or streams;
- semantic inputs, outputs, effects, and observations;
- preconditions, postconditions, invariants, and authority rules;
- required, optional, defaulted, and mutually exclusive values;
- absence, refusal, validation, and error semantics;
- ordering, timing, cancellation, repetition, and idempotency;
- concurrency, interruption, retry, recovery, and terminal outcomes;
- compatibility and evolution obligations; and
- visible qualities such as consistency, latency, privacy, or accessibility.

Keep the contract small. Hide behavior that callers should not coordinate. Remove
pass-through operations and representation details that make callers understand the
implementation. Tests should exercise the same contract callers use.

An abstraction in a public contract — an interface, variant type, wrapper, or
indirection — is complexity implementation inherits: the specification is the surface
implementation builds on, so every abstraction it carries is a handhold implementation
will extend. The smallest contract that carries the behavior is the default; added
surface must beat it on a named axis. An abstraction earns its place only by buying
variation that exists now: agnostic instead of specific code serving a present, named
second runtime, transport, or caller — not one anticipated; a genuine second
implementation; or an established codebase convention. State why — name what the
abstraction buys. One implementation, no present second consumer, and no convention
means the concrete shape, not a seam callers must learn. Collapse an unwarranted
abstraction this phase introduced; when an accepted seam fails the warrant, report it
to Architecture rather than repairing it here. Record the warrant beside the
abstraction it justifies.

### 3. Add a protocol shape only when required

Define the semantic contract first. Add a protocol binding only when the accepted
architecture or an existing compatibility obligation fixes the protocol.

A protocol binding may describe an HTTP route, RPC method, event topic, queue message,
command, plugin hook, file format, or device exchange. Specify only what consumers must
rely on:

- operation, route, topic, command, or message identity;
- request, response, event, or record shape and field meaning;
- statuses, errors, partial success, and acknowledgement;
- correlation, ordering, delivery, and duplication rules;
- authentication, authorization, and sensitive-data constraints;
- versioning, deprecation, and negotiation; and
- timeouts, limits, pagination, backpressure, or streaming when material.

Do not select a protocol. Do not choose libraries, framework annotations, private
types, helper functions, database schemas, or deployment mechanics. Examples may make
the public contract concrete, but must not freeze irrelevant implementation detail.

### 4. Trace behavior end to end

Walk the primary behavior through the contract graph. Then trace the awkward paths that
matter:

- refusal or invalid input;
- absence or stale state;
- interruption, timeout, or cancellation;
- duplicate or reordered delivery;
- partial completion and retry;
- concurrent attempts;
- dependency failure and recovery; and
- observation by another participant.

At every hop, confirm that the receiver has enough information to act, the owner can
protect its invariant, and the caller can understand the outcome without inspecting an
implementation. State, identity, errors, and events must retain the meaning established
by the accepted behavior.

Contract work may reveal a poor upstream decision. Report it when a sound contract
would require moving a seam, changing ownership or dependency direction, inventing a
module, or redefining domain behavior. Do not repair it inside Specification.

### 5. Define acceptance at the contract

Read [acceptance and proof](references/acceptance.md). State observable success and
prohibited outcomes for each load-bearing contract. Cover failure, interruption,
repetition, timing, and recovery when they change what a caller can observe.

Use examples or Gherkin only when they make a rule easier to review. Define the evidence
needed to exercise the public contract without turning the specification into a QA plan
or claiming that proof already exists.

### 6. Review the contracts together

Check that:

- every important behavior reaches its accepted owner;
- every connection has one direction and complete semantics;
- callers need no private implementation knowledge;
- every abstraction names the present variation or convention that warrants it, and
  unwarranted ones are collapsed or reported to Architecture;
- errors, state, identity, timing, and events agree across contracts;
- optional protocol bindings preserve their semantic contracts;
- acceptance exercises public behavior; and
- unresolved source contradictions remain visible.

Before the contract is ready, spot where it grew complex — added operations, variants,
rules, options, wrapping, or indirection, in any form, not only abstraction — and unwrap
it before justifying it: fold the variant, inline the indirection, drop the option,
shrink the surface, and keep only what the accepted behavior cannot be expressed without.
Do not justify contract complexity you have not first tried to remove. Complexity the
contract itself introduced is unwrapped here; complexity forced by an accepted seam,
ownership, or domain rule is reported to its owner, not repaired here.

The specification is ready when implementation requires coding judgment but no new
product behavior, ownership, seam, public contract, failure semantics, or acceptance
decision.

## Artifact

Use one flat specification package:

```text
specification.md
spec-01-<name>.md
spec-02-<name>.md
spec-03-<name>.md
```

`specification.md` is the core contract and index. Create it from
[the core template](templates/specification.md). Keep the contract graph, shared rules,
cross-contract behavior, and acceptance visible there.

Create a numbered Spec only when one cohesive public contract has enough detail to make
the core document hard to read. Use [the Spec template](templates/spec.md). Number Specs
in reading order, give each a concrete contract name, place them beside
`specification.md`, and link every Spec from the core document. Preserve existing
numbers when revising the package. Remove a Spec whose content becomes small enough to
belong in the core document.

Reference guides provide principles for shaping a contract. They do not prescribe Spec
types or filenames. Read [contract lenses](references/specifications.md) only when a
contract needs deeper treatment. When the subject matches an entry in
[worked examples](examples/README.md), load only the matching example selectively and
compare your draft against its principles; never bulk-load examples.

## Boundary

Specification defines public contracts across accepted seams. It does not choose or
move seams, change ownership or dependency direction, redefine domain behavior, design
module internals, select protocols, plan delivery, write code, or execute tests.
