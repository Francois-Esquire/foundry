# Validating and auditing a work unit

Use this reference after a work unit's tasks are implemented. It separates three gates:

1. the implementer proves behavior and performs bounded hygiene;
2. a fresh reviewer audits correctness, design fidelity, and code quality; and
3. external acceptance closes the work unit only after findings are resolved.

Passing tests is necessary evidence, not evidence that the code is clean. A clean diff
is not evidence that behavior works. Preserve both gates.

## Run pre-handoff hygiene

Inspect the complete work unit diff and its affected reach before committing or handing off:

- confirm every changed path belongs to the work unit and unrelated work remains untouched;
- remove dead code, imports, flags, branches, fixtures, suppressions, debug output, and
  temporary compatibility created by the work unit;
- inspect changed public exports, dependencies, generated files, migrations, schemas,
  configuration, and lockfile changes for necessity and ownership;
- run focused behavior tests, affected integration or contract tests, and the work unit's
  integrated validation;
- run the owning packages' configured type, lint, format, build, and other static
  checks, then the required broad repository gates; and
- inspect warnings, skipped tests, truncated output, unavailable environments, and
  unrelated failures instead of summarizing them as green.

Use repository-owned commands and harnesses. Do not substitute a convenient raw tool
invocation when package configuration changes discovery, setup, or environment.

Fix every work-unit-caused failure and every in-scope failure that blocks the accepted
outcome. Report a pre-existing or unrelated failure with evidence and impact; do not
silently widen the work unit into general cleanup or claim the broad gate passed.

## Prepare an independent code audit

The implementer may inspect and improve its work during hygiene, but that is not the
independent audit. Give a fresh reviewer the stable commit or bounded diff, the work unit
and governing design, the test and validation evidence, and known limits.

The reviewer must read [Auditing code quality](code-quality.md) and apply it to the
changed code in context: owner, callers, consumers, neighboring abstractions, tests,
and failure paths. A diff-only style scan is insufficient. Read
[Testing implementation behavior](testing.md) as well when a suspected smell concerns
weak proof, mocking, persistence, concurrency, or instrumentation semantics.

## Report actionable findings

Every finding identifies:

- severity and whether it blocks acceptance;
- exact code location and observed evidence;
- the principle or accepted contract being violated;
- the maintenance, correctness, or operational consequence; and
- the smallest fitting correction.

Do not report personal style preferences as defects. Do not demand a refactor without
showing the concrete smell and its consequence. Record strengths only when they help
explain why a suspicious pattern is acceptable.

Distinguish:

- **In-scope finding** — caused by or necessary to the work unit; resolve it inside the
  work unit;
- **adjacent blocker** — pre-existing but prevents the accepted outcome; route it through
  the work unit or upstream owner with explicit scope; and
- **unrelated debt** — record separately without making it an acceptance finding.

## Resolve, revalidate, and re-audit

For each external finding, the implementer records one disposition: fix, reject with
evidence, or report it to the caller. Do not close a finding merely because a test is
green.

When fixing a finding:

1. keep the correction inside the current work unit;
2. add or strengthen behavioral proof when the finding exposed a defect or weak oracle;
3. rerun the focused checks that demonstrate the correction;
4. rerun every integrated, static, broad, generated, migration, visual, live, or
   packaged check invalidated by the change;
5. update the evidence honestly and create an additional scoped commit when commits are
   authorized; and
6. return the correction for independent re-audit.

The work unit remains in `review` until a fresh reviewer confirms that blocking findings
are resolved and supplies an acceptance recommendation or decision through the governing
process. Do not begin the next work unit with unresolved acceptance-blocking code smells,
failing required gates, or stale evidence.

Clean-code principles do not authorize redesign. If the fitting correction changes a
concept, owner, interface, dependency, behavior, work-unit boundary, or acceptance bar,
report it to the caller without changing the governing decision.
