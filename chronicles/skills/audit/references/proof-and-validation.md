# Proof and validation

Use these tests when the subject is a completion claim, validation report, test suite,
quality gate, acceptance claim, or implemented result whose proof must be established.

## Decompose the claim

Translate “done,” “works,” “validated,” or “ready” into explicit observable criteria.
If the governing material does not say what proven means, that is the first finding.

Classify the required evidence:

- **Direct** — the behavior exercised in its owning harness.
- **Mechanical** — format, lint, typecheck, build, schema, or other static gates.
- **Reach** — affected consumers and integrations checked through recorded edges.
- **Logic** — each stated invariant, behavior, and edge case matched to code or test.
- **Rendered** — visual output inspected at the relevant states and dimensions.
- **Accessible** — keyboard, semantic, assistive-technology, contrast, motion, or other
  applicable access evidence.
- **Live or packaged** — the real runtime or delivered artifact exercised in its
  intended environment.

## Run and record

Run every criterion named for the audit. Record the exact command or procedure,
environment, exit or observed result, and evidence location. For logic validation,
walk the governing specification item by item and classify each as satisfied,
missing, diverged, or blocked.

For reach, walk written consumer edges and search for uncatalogued consumers. Run each
critical consumer's own checks. Never substitute a package's local green gate for a
consumer result.

## Verdict discipline

Report each evidence class separately before the overall verdict. A failed check is a
failure, not a caveat. An unavailable harness, inaccessible runtime, or unobserved
render is blocked, never passed. Do not repair the subject during validation; fixing
and proving are separate actions.
