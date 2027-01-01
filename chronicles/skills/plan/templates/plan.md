<!-- Required: header with Workspace baseline, Guiding question, Outcome, Steps, Guardrails, Completion, What this unlocks next. Omit other sections only when the Plan does not earn them. Remove every instruction. -->

# Plan: <subject>

> **Status:** <draft | blocked | ready | in progress | complete>
> **Governing Specs:** <specification.md and named Specs>
> **Workspace baseline:** <repository, revision, or inspected environment>

**Guiding question:** _<The upstream framing question verbatim, or the delivery question derived from the accepted bounded outcome.>_

## Outcome

<Describe what the completed implementation achieves: what this plan introduces.>

This plan moves the system from:

```text
<current capability>
→
<capability when the Plan is complete>
```

## Consumes

- <Accepted upstream outcome or prerequisite this Plan relies on, or none>

## Delivery strategy

<Explain the execution shape, planning grain, and ordering decisions. Focus on the
workspace delta, dependencies, migration, risk, reversibility, and proof.>

## Workspace delta

| Current | Required change | Target            | Governing Spec |
| ------- | --------------- | ----------------- | -------------- |
| <State> | <Delta>         | <Specified state> | <Spec>         |

## Steps

Each Step answers one question and unlocks the next.

1. [Step 01: <name>](step-01-<name>.md). _<Guiding question.>_ <Outcome.>
2. [Step 02: <name>](step-02-<name>.md). _<Guiding question.>_ <Outcome and useful
   dependency rationale.>

## Guardrails

<Accepted principles and invariants from upstream architecture, specification, or
governing inputs that hold across every Step. Restate; do not invent.>

```text
<principle>
<principle>
```

## Cross-step obligations

- <Compatibility, migration, shared contract, rollout, or proof obligation>

## Risks and blockers

- <Material execution risk or upstream conflict and its consequence>

## Completion

<State what must be implemented, validated, reviewed, and accepted for the whole Plan
to be complete.>

## What this unlocks next

```text
Now we know:
  <new capability this plan establishes>

We still do not know:
  <a later question, or none>
```

<Name later accepted work when it exists. Do not create follow-on work by implication.>
