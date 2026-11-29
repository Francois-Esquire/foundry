# Testing implementation behavior

Use this reference when an implementation task contains logic, persistence,
concurrency, recovery, or instrumentation whose failure would undermine the work unit.
Choose the smallest set of tactics that proves the accepted behavior. There is no
universal test pyramid, test count, or coverage target.

## Start from behavior and risk

Before writing production code:

1. Trace the behavior to its requirement, design decision, specification, and work-unit
   acceptance obligation.
2. Check that those sources agree. A test makes a contradiction more durable; it does
   not resolve one.
3. Name the seam through which a real caller observes the behavior.
4. Choose an oracle independent of the implementation: a specified example, invariant,
   prior durable state, emitted contract, or authoritative persisted fact.
5. Choose the lowest proof layer that can expose the risk without lying about broader
   integration.

One behavior may need several related assertions. Keep one reason for the test to fail;
do not split an atomic outcome merely to chase one-assertion style.

## Work one vertical slice at a time

Use a red-green-refactor cycle:

1. **Red** — write one observable example and run it. Confirm it fails because the
   behavior is absent or wrong, not because the harness is broken.
2. **Green** — implement only enough behavior to make that example pass.
3. **Refactor** — improve names, boundaries, duplication, and structure while the
   focused proof remains green.
4. **Repeat** — let each completed slice inform the next example.

Do not front-load a speculative suite. Grow tests and production code together so each
test is grounded in behavior learned from the previous slice.

## Select tactics by seam

### Pure rules and transformations

Exercise deterministic logic through its package or module interface with known
examples. Prefer literal expected results over recomputing the answer with the same
algorithm as production code.

Add property tests when an invariant spans many inputs, such as:

- encode/decode round trips;
- ordering or registration independence;
- Unicode and path preservation;
- idempotency;
- conservation, monotonicity, or immutability; and
- rejection that leaves the prior state unchanged.

Start with representative examples because they explain the behavior. Add properties
to widen confidence, not to obscure the contract behind generated data.

### Domain operations and store conformance

Exercise an operation through its public port with real domain collaborators where
practical. Mock only boundaries outside the behavior's owner, such as a provider,
clock, random source, filesystem, or network transport.

When several adapters promise the same semantics, define one package-owned conformance
suite and run it unchanged against each adapter. Give a harness only the construction,
cleanup, deliberate fault, and structural inspection capabilities that the contract
cannot expose. Keep adapter-specific tests for properties such as schema constraints or
restart that are not shared behavior.

When behavior depends on lifecycle state or operation sequence, use a small transition
table or state model to generate meaningful paths. Keep named examples for the cases a
reviewer must understand directly.

### Databases and durable state

Use the real database adapter and production migration path rather than mocking storage.
An in-memory database is adequate for fast adapter behavior only when connection,
restart, and file semantics do not matter; use a file-backed or persistent database when
they do.

Prove the risks the work unit actually carries:

- atomic commit and rollback across every participating record;
- stale-write fences and unchanged prior state;
- idempotent retry after known and unknown outcomes;
- restart and reconstruction from durable state;
- constraints, corruption isolation, and unsupported-version behavior; and
- migration or coexistence behavior when the work unit owns it.

Prefer public reads as the behavioral oracle. Query rows or schema directly only to
prove a physical obligation such as non-duplication, foreign-key behavior, indexing,
or rollback residue. A raw query must not substitute for proving that callers receive
the right result.

Inject failures at an explicit owned boundary or deterministic barrier. Avoid mocks of
internal calls and assertions about call counts when the observable commitment or
rollback result proves the behavior more strongly.

### Concurrency, retry, and recovery

Control time, ids, scheduling barriers, and durable starting state so races are
repeatable. Assert the winning result, losing result, and final durable state. A timeout
or probabilistic stress loop may supplement this proof but cannot replace a
deterministic race.

For retryable operations, cover:

- same key and same canonical input replays the committed result;
- same key and different input refuses without mutation;
- stale work reports the authoritative current token; and
- ambiguous transport outcome reconciles through the specified durable seam.

### Instrumentation and diagnostics

Treat accepted diagnostics, audit events, and metrics as output contracts. Instrument
operation and transaction boundaries rather than contaminating pure rules with logging.
Capture the real diagnostic sink through its public port and use a controlled clock
when duration is part of the contract.

Prove, as applicable:

- stable code, correlation id, owner id, outcome, and required dimensions;
- success is observable only after durable commit;
- rollback, stale, refusal, cancellation, and corruption report the right outcome;
- one logical operation does not produce misleading duplicate terminal events;
- file bytes, full user content, credentials, and other prohibited data are absent; and
- instrumentation failure follows the accepted failure policy rather than inventing
  one during implementation.

Avoid assertions on prose, incidental event order, or exact latency unless those are
public contracts. Prefer stable fields and bounded relationships.

### Gherkin and acceptance journeys

Use a small number of Gherkin scenarios for behavior a person or external caller can
recognize across a public or system seam. Keep them in domain language and free of
classes, tables, mocks, and implementation sequence.

Make a scenario executable only when the accepted package and harness support that
claim. Trace its steps to lower-level contract and integration proof rather than
copying every edge case into Gherkin. Pure-rule boundaries, corruption matrices, and
adapter permutations usually belong in focused tests instead.

## Check that tests earn their cost

A valuable test:

- was observed red for the intended reason;
- uses an independent oracle;
- fails under a plausible defect in the behavior;
- survives an internal refactor that preserves the contract; and
- adds confidence not already supplied more cheaply at another layer.

Use coverage to locate unexamined behavior, not as acceptance evidence. Apply mutation
testing selectively to critical pure rules and decision branches after their examples
are green. Apply deterministic fault injection to transaction and recovery paths. A
surviving meaningful mutation or fault exposes a weak oracle or missing case; strengthen
that proof before adding more tests elsewhere.

Delete or rewrite tests that merely restate types, duplicate another layer without new
risk coverage, snapshot unstable structure, or verify internal collaboration instead
of behavior.

## Build proof in milestones

For a logic-and-persistence slice, confidence usually grows in this order:

1. representative pure behavior;
2. invariant or boundary expansion;
3. public operation behavior;
4. shared adapter conformance;
5. real persistence, rollback, and restart;
6. operational diagnostics and redaction; and
7. integrated acceptance journey.

This is a risk-ordered ladder, not a mandatory checklist. Stop adding layers when the
work unit's accepted risks and affected reach are honestly proven. During whole-unit
validation, report each layer at its actual scope; focused green tests do not imply
durability, runtime, packaged, or external proof.
