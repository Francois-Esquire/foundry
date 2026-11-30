---
name: audit
description: Independent adversarial review of existing work or claimed proof, in Audit, Suggest, Correct, or Re-audit passes.
argument-hint: "[subject] [audit|suggest|correct|re-audit]"
---

# Audit

Audit is a router into distinct review crafts. It does not flatten every subject
into a scorecard. Select the strategies that expose the likely failure and the
testing guide that understands the thing under review, then carry that method to a
real verdict.

## Establish the audit brief

Before investigating, identify:

1. **Subject** — exactly what is being reviewed.
2. **Question** — the claim, risk, or decision the review must settle.
3. **Authority** — what the subject is accountable to.
4. **Evidence boundary** — what can actually be read, run, rendered, or observed.
5. **Pass** — Audit, Suggest, Correct, or Re-audit.

If the question is broad, name the audit coverage you will attempt. If authority is
missing or contradictory, surface that before judging the subject; do not quietly
choose what wins.

## Use entry points as maps

Start from the caller's canonical entry point when one exists. A requirements document,
architecture document, delivery document, work-unit document, module specification, manifest, or runbook may
index the materials needed for an audit. Its filename does not define the method and
its presence does not make it authoritative by default.

Follow the entry point into the actual sources, models, interfaces, decisions,
implementation, and evidence implicated by the audit question. Do not audit only the
summary when its claims depend on indexed material.

## Route on two axes

### Choose the strategies

Read [Audit strategies](references/strategies.md). Select the smallest combination
that can answer the question. Strategies cross subjects: an omission attack may test
a requirements package, a plan, an API, or a live experience; a seam attack may test
architecture, code, or a user journey.

State the selected strategies before executing them. Do not invoke every strategy to
make the audit appear comprehensive.

### Choose the subject tests

Load only the guides required by the subject:

- [Intent and requirements](references/intent-and-requirements.md) — source fidelity,
  ambiguity, scope, success, and requirement quality
- [Models and architecture](references/models-and-architecture.md) — ontology,
  behavior, ownership, dependency, lifecycle, and architectural coherence
- [Surfaces and usage](references/surfaces-and-usage.md) — APIs, interfaces,
  components, protocols, and cross-boundary use
- [Plans and omissions](references/plans-and-omissions.md) — coverage, execution
  grain, sequencing, cold executability, and proof design
- [Code and implementation](references/code-and-implementation.md) — scoped diffs,
  correctness, maintainability, integration reach, and authorized hardening
- [Proof and validation](references/proof-and-validation.md) — direct, mechanical,
  reach, logic, visual, and runtime claims
- [Provenance and impact](references/provenance-and-impact.md) — lineage,
  contradictions, changed truths, and blast radius
- [Experience design](references/experience-design.md) — intended journeys,
  information architecture, states, interaction, and accessibility
- [Live experience](references/live-experience.md) — observed flows, field evidence,
  coverage, reproduction, and repeat studies

The strategy determines how to investigate. The subject guide determines what must
be understood and which tests produce credible evidence. Use both; one does not
substitute for the other.

## Execute the audit

Work from primary evidence. Read from authority toward the subject when searching for
omissions, and from the subject outward when tracing consequences or consumers. At
seams, inspect both sides and the composition between them.

Every selected strategy must reach its completion condition. Every selected
subject-specific test must be run, explicitly ruled inapplicable, or reported
blocked. Sampling may support exploration but cannot satisfy an exhaustive claim.

A concern becomes a finding only when it has:

- a stable identifier;
- an exact subject and location when available;
- the authority, invariant, expectation, or claim at issue;
- observed evidence or a reproducible counterexample;
- the consequence; and
- corrective direction that preserves the boundary between review and authorship.

Rank findings by consequence. Keep findings distinct from questions, accepted risks,
blocked tests, and observations. A blocked test is never a pass.

## Compose the review cycle

Audit has four explicit passes. Read [Suggestions and corrections](references/suggestions-and-corrections.md)
before Suggest or Correct.

- **Audit** is the default. Investigate, judge, and write `audit.md` when a durable
  record is requested. It is findings-only and never changes the subject.
- **Suggest** starts from identified findings and writes `suggestions.md`. It explores
  possible remedies and tradeoffs without selecting authority or changing the subject.
- **Correct** requires explicit authorization, accepted finding or suggestion IDs, a
  fixed point, and a bounded target. It applies the authorized amendments and writes
  `corrections.md` as the correction record.
- **Re-audit** independently attacks the corrected work, retains finding identities,
  and records their dispositions in the next audit report.

Do not drift from one pass into another. A request to audit is not permission to
suggest remedies; a suggestion is not an accepted amendment; authorization to
correct one finding is not permission to improve adjacent work.

Audit and Suggest do not change the subject. Correct changes only the explicitly
authorized target.

## Independence and review cycles

Use fresh eyes for an audit that will support acceptance. The auditor must not grade
work it authored. A self-check may help preparation, but it must be labeled as such
and cannot stand in for independent review.

On Re-audit, retain prior finding identifiers and disposition each as **resolved**,
**partially resolved**, **unresolved**, **accepted**, or **superseded**. Re-run the
original test and inspect the nearby regression surface. New evidence may earn new
findings; revision alone does not earn acceptance.

The caller owns the cycle, pass count, acceptance decision, and any assignment of
reviewers. This skill does not orchestrate them.

## Report

Report the audit brief, strategies used, tests performed, coverage limits, findings,
blocked work, and verdict. A clean verdict names what was actually examined and the
evidence that survived attack; it never implies that unexamined territory passed.

Return the report directly unless a durable artifact is requested. The default
durable filenames are `audit.md`, `suggestions.md`, and `corrections.md` for their
respective passes; honor caller-supplied names. Link every later record back through
stable finding and suggestion identifiers. The skill prescribes no directory and
produces no HTML.
