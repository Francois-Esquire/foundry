# Auditing code quality

Use this reference for the independent code-quality audit after every implemented
work unit. It translates Clean Code principles into review lenses without treating slogans,
line counts, or personal taste as defects.

A code smell is evidence worth investigating, not an automatic finding. Report it only
when the current code and its affected reach show a concrete maintenance, correctness,
testability, or operational consequence.

## Read the change in context

Inspect the stable work-unit commit or bounded diff, then read enough surrounding code to
understand:

- the governing domain vocabulary and accepted design;
- the module that owns the behavior and its public seam;
- callers, consumers, and dependency direction;
- state transitions, side effects, failures, and cleanup;
- tests and operational instrumentation; and
- the local conventions that remain compatible with the accepted design.

Do not promote legacy placement into target architecture or demand a redesign in the
name of cleanliness. Route a correction that changes an accepted owner, interface,
dependency, behavior, work-unit boundary, or acceptance bar to the caller.

## Look for change pressure

Use these broad smells to judge consequence:

- **Rigidity** — one reasonable change requires edits across many unrelated places.
- **Fragility** — a local change breaks distant behavior for reasons the interface does
  not reveal.
- **Immobility** — useful policy is trapped inside framework, transport, database, or UI
  machinery.
- **Viscosity** — the easiest change path violates the intended design or duplicates
  behavior.
- **Opacity** — a maintainer cannot predict behavior without reconstructing incidental
  control flow or hidden state.
- **Needless complexity** — abstractions, options, or indirection exist for unearned
  futures rather than current behavior.

These consequences matter more than whether a function, class, or file crosses an
arbitrary size threshold.

## Meaning and names

Look for:

- names that reveal domain intent and use the governing vocabulary;
- misleading distinctions such as `data`, `info`, `manager`, `helper`, or numbered
  variants that conceal different responsibilities;
- nouns for stable concepts and verbs for behavior;
- abbreviations, booleans, and generic containers that force callers to remember
  hidden meaning; and
- one term being used for several concepts, or several terms for the same concept.

A familiar generic name is acceptable when the concept is genuinely generic and its
scope makes the meaning obvious. Renaming without improved understanding is churn.

## Functions and control flow

Look for:

- more than one reason for a function to change;
- mixed abstraction levels, such as domain decisions interleaved with row mapping or
  transport parsing;
- deeply nested conditionals, repeated guards, boolean behavior switches, and hidden
  fallthrough;
- long parameter lists or recurring data clumps that signal a missing concept;
- temporal coupling where calls must occur in an undocumented order;
- mutation, I/O, time, randomness, or transaction ownership hidden behind a query-like
  name; and
- extraction that produces shallow forwarding functions without improving meaning,
  locality, reuse, or testability.

Prefer a coherent readable operation over mechanical smallness. A short function can
still mix responsibilities; a longer function may remain cohesive when its steps share
one purpose and level of abstraction.

## Modules, objects, and boundaries

Look for:

- **Divergent change** — one module changes for several unrelated reasons.
- **Shotgun surgery** — one domain change requires coordinated edits across many
  modules.
- **Feature envy** — behavior lives with a caller but primarily interprets another
  owner's state.
- **Inappropriate intimacy** — callers navigate collaborator internals or depend on
  incidental representation.
- **Middle-man modules** — a public layer forwards calls without hiding complexity or
  enforcing policy.
- **Leaky boundaries** — domain APIs expose database rows, transport payloads,
  framework objects, or instrumentation machinery.
- **Speculative generality** — extension points, factories, strategies, or universal
  schemas have no current second use or governing requirement.

Favor deep modules: small coherent interfaces that hide meaningful implementation and
keep related decisions local. Do not merge similar-looking code whose reasons to change
are different.

## Data, state, and side effects

Look for:

- primitive obsession where raw strings, numbers, or maps repeatedly carry domain
  rules;
- invalid state combinations that ordinary construction permits;
- duplicated sources of truth or derived state that can drift;
- nullable or optional values that defer one invariant to every caller;
- implicit defaults or fallbacks that erase absence, corruption, refusal, or failure;
- side effects that occur before validation, outside the accepted transaction, or
  without an observable owner; and
- caches or mutable singletons whose lifetime and invalidation are unclear.

Do not ban nulls, tagged results, exceptions, or return values universally. Judge
whether the chosen representation preserves the accepted semantics and makes required
handling difficult to omit.

## Errors, resources, and cleanup

Look for:

- broad catches that discard error identity or useful context;
- error strings used where callers require stable typed outcomes;
- exceptions used for expected domain alternatives, or result codes that callers can
  silently ignore, when either choice conflicts with local contracts;
- partial mutation before refusal or stale detection;
- missing rollback, cancellation, disposal, listener removal, or temporary-file cleanup;
  and
- logs or diagnostics that leak secrets while still failing to identify owner,
  correlation, or outcome.

The review asks whether the error model fits the language, repository, and accepted
interface. It does not impose “always throw” or “never return null.”

## Duplication, comments, and residue

Look for:

- duplicated business rules or validation policy with no single owner;
- copy-paste branches that have already begun to drift;
- comments that narrate syntax, contradict code, preserve history, or compensate for
  unclear structure;
- suppressions, TODOs, feature flags, compatibility shims, and debug paths introduced
  by the work unit without an explicit lifecycle; and
- dead exports, parameters, branches, fixtures, or abstractions left after refactoring.

Keep comments that explain non-obvious constraints, external behavior, safety reasons,
or decisions the code cannot express. Similar code is not necessarily duplication when
it represents separate policies.

## Tests and instrumentation

Look for:

- tests coupled to private methods, internal call order, or incidental object shape;
- mocks of owned collaborators that let broken integration remain green;
- weak assertions, tautological expectations, snapshots without a stable contract, or
  tests that were never observed failing for the intended reason;
- shared fixtures and helpers more complex than the behavior they explain;
- production branches or accessors added only for tests;
- flaky dependence on real time, randomness, scheduling, network, or shared durable
  state when a controlled seam is available; and
- diagnostics mixed into pure logic, unstable prose used as an API, duplicate terminal
  events, high-cardinality fields, or sensitive payloads.

Use [Testing implementation behavior](testing.md) to distinguish a code smell from a
missing proof layer and to choose the fitting corrective test.

## Turn smells into findings

Before reporting a smell, answer:

1. What exact code exhibits it?
2. Which accepted responsibility, boundary, or quality property does it weaken?
3. What concrete change, failure, misunderstanding, or operational burden follows?
4. Is the cause owned by the work unit, an adjacent blocker, or unrelated debt?
5. What is the smallest correction that removes the consequence without redesigning?

If those answers are weak, keep investigating or omit the finding. If they are strong,
report it through [Validating and auditing a work unit](validation.md) with severity,
acceptance impact, evidence, consequence, and correction.
