---
name: architecture
description: >
  Architect code from instructions, domain models, documents, existing code, tests,
  configuration, or another useful corpus. Use when work needs target modules,
  technical ownership, interfaces, seams, dependency direction, data and state,
  integrations, or a coherent system structure before implementation. Produces
  architecture.md and structures.md, the tables, types, and use cases the
  architecture adds or changes.
argument-hint: "[subject] [analysis-only]"
---

# Architecture

Turn intent and relevant evidence into coherent code architecture.

```text
orient -> targeted archaeology -> architect -> architecture.md + structures.md
```

## Workflow

### 1. Orient

Read the instructions and available corpus. Identify the intended change, required
behavior, constraints, relevant system, and architectural questions. Separate desired
behavior from the current implementation.

Use an existing domain model when supplied. Do not require one. When intent or behavior
is too ambiguous to support architecture, preserve the exact uncertainty instead of
burying it in a technical assumption.

### 2. Perform targeted archaeology

When a codebase exists, inspect only the parts that could change or constrain the
design. Trace:

- entry points and callers;
- modules, ownership, interfaces, and seams;
- dependency direction;
- data, identities, and sources of truth;
- invariants expressed by code and tests; and
- runtime, compatibility, and operational constraints.

Stop when the architectural decisions are grounded. Do not produce a repository
inventory or describe files that have no design consequence.

Use [architecture archaeology](references/archaeology.md) when the current system is
material to the design.

Current code is evidence, not the target architecture. Preserve structures that earn
their place. Reject incidental structure that only exists because of history.

### 3. Architect

Choose the technical shape that realizes the intended behavior:

- Assign each responsibility and invariant to one module.
- Prefer deep modules that hide meaningful complexity behind small interfaces.
- Place seams where behavior or implementations genuinely vary.
- Reuse an existing module when its interface already owns the responsibility.
- Deepen or modify it when the responsibility fits its conceptual model.
- Create, split, replace, or remove modules only when ownership, behavior, consistency,
  or failure responsibility demands it.
- Define dependency direction and what each caller must know.
- Choose sources of truth, persistence, consistency, and computed state.
- Design integrations, permissions, failure handling, recovery, observability,
  deployment, and UI composition only when the subject earns them.

Do not translate every domain concept or capability into its own module, record,
interface, or event. Architecture should concentrate complexity, not mirror nouns.

Write the representative call site before choosing modules: the few lines a caller
would type to construct, configure, and use the result. It is the specification the
modules must satisfy; a constraint discovered while implementing is absorbed inside a
module and does not change the call site.

Trace representative behavior and one consequential awkward path through the proposed
architecture while shaping it. Use the result to deepen ownership and interfaces in
the same design pass.

For consequential decisions, compare credible alternatives and state the deciding
constraints, tradeoffs, and evidence that could reverse the choice.

When a design adds structure — a table, a concept, a module, a migration — or replaces an
existing clean one, the simpler alternative is the default and the added complexity must
earn its place. Two obligations follow, in order.

First, generate. A candidate from a different layer must exist to lose to it: produce at
least one alternative barred from the primary's central mechanism and layer — if the primary
chunks in storage, the alternative may not touch storage — so genuinely different frames
compete, not variations of one. Generation precedes evaluation; an anchored design critiqued
against "itself, but simpler" only reproduces the anchor. When the candidates come out close,
or the change touches a schema, a public contract, or a migration, run two independent design
passes that do not see each other and reconcile them, rather than one pass judging its own
alternative.

Then, evaluate. Produce a qualitative comparison across the surviving candidates and the
simplest capability that satisfies the outcome, on the axes the change actually touches (new
tables and concepts, migration cost, invariants upheld, reclaim and lifecycle, blast radius,
dedup, memory), and decide off that comparison. Complexity a clean existing structure already
absorbs is a regression, not progress. Record both the divergent candidate and the
comparison; simplicity is the default that added complexity must measurably beat.

Load only the guidance the architecture needs:

- [model synthesis](references/model-synthesis.md) when a domain or behavioral model
  must be translated into technical ownership;
- [module design](references/modules.md) for ownership, depth, interfaces, and changes
  to participating modules;
- [code architecture](references/code-architecture.md) for multi-module topology,
  state, seams, dependencies, and cross-system concerns;
- [composable system](references/composable-system.md) when one hub owns the
  lifecycle of many instances, the variants are open, and callers need to know
  what they got without checking;
- [cyclic architecture](references/architecture-loop.md) when uncertainty or competing shapes need
  iterative tracing and pressure; and
- [architecture quality map](references/quality.md) to expose load-bearing weaknesses before
  settling the architecture.

### Public naming

Before settling public type, field, and operation names, prefer the simplest name the
caller's context can support:

1. Define the concept, its owner, and what changes or behavior it represents. Decide
   whether callers need to see it before naming an internal mechanism as public state.
2. Check the model, available glossaries, architecture documentation, and nearby public
   contracts for established meanings and actual collisions. Missing documentation is
   not a reason to invent longer names.
3. Try the shortest familiar, unabbreviated name in representative declarations and
   caller expressions. Let the enclosing type, module, and operation supply context;
   remove words that merely repeat it.
4. Test the reading against the behavior. Add a qualifier only to resolve a concrete
   collision or a plausible misunderstanding that context cannot resolve. Do not encode
   every implementation detail or guard against hypothetical future names.
5. Define precise semantics in the existing architecture documentation or a short
   declaration comment when needed. A name need not carry its whole definition, but a
   comment cannot rescue a misleading name or two conflicting meanings in one context.

The check is complete when each name reads correctly in use and each retained qualifier
resolves an identifiable ambiguity. Keep this reasoning brief; record only consequential
naming choices in the existing artifacts. Do not create a separate naming inventory or
change behavior merely to justify a shorter name.

### 4. Shape `architecture.md`

Create or update `architecture.md` unless the caller asks for analysis only. Use the
[architecture template](templates/architecture.md).

- List every module participating in the proposed architecture.
- Mark each module as existing or new, locate it, and state its architectural change.
- Keep diagrams focused on ownership, topology, dependency direction, or flow.
- Explain only consequential choices whose rationale is not already clear in a table.
- Keep only sections and concerns the architecture earns.

State each decision once. Use tables for ownership and comparisons, declarations for
shapes, and short prose for tradeoffs. Do not paraphrase a table or diagram below it,
repeat governing requirements, or narrate the design process.

### 5. Shape `structures.md`

Create or update `structures.md` beside `architecture.md` unless the caller asks for
analysis only. Use the [structures template](templates/structures.md). It is the concrete data realization of
the architecture: the persisted tables, the types that cross module boundaries, and
the use cases those shapes must serve.

- Open with the change table. Name every table and type the architecture touches, mark
  each existing or new, and state whether it is extended, created, replaced, or removed.
- Declare tables in the workspace's own schema idiom, complete enough to review:
  columns, enums, defaults, constraints, indexes, and any rule the schema cannot express.
- Declare each type the way consumers will see it, with a field table that gives every
  field one meaning. Derive row types from the schema where the idiom allows it.
- Group use cases by consumer. Each states the reads and writes it performs against
  the declared shapes, so a reader can check that the shapes serve the behavior.
- When nothing persisted or exchanged changes, keep the file and say so in its summary.
  The change table is then empty and the rest is omitted.

The Architecture handoff requires both files. Missing `structures.md` means the
phase is incomplete, even when `architecture.md` describes the data in prose.

## Architecture boundary

Architecture chooses technical ownership, modules, interfaces, seams, dependencies, data,
state, integrations, and system structure. It may identify concrete code locations and
public operations where those choices are architectural.

Shape declarations are architectural: tables, columns, constraints, indexes, and the
types that cross seams belong in `structures.md`, as do the read and write shapes
that justify an index, fence, or transaction. Procedure and handler bodies and
migrations do not.

Architecture does not write implementation steps, delivery sequencing, estimates, acceptance
scenarios, QA plans, or code beyond those declarations. It stops when the architecture
is coherent enough that those details can be defined without rediscovering ownership,
structure, or shape.
