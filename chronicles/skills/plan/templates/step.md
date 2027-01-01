<!-- Copy beside plan.md as step-NN-name.md. Required: header, Guiding question, Purpose, Consumes, Introduces, Governing specifications, Tasks, Witness, Validation with representative cases, Review, Exit criteria, What this unlocks next. Omit other sections only when the Step does not earn them. Remove every instruction. -->

# Step <NN>: <name>

> **Status:** <pending | ready | in progress | review | accepted | blocked>
> **Plan:** [plan.md](plan.md)

**Guiding question:** _<The single question this Step answers.>_

## Purpose

<One or two short paragraphs: what becomes possible when this Step is accepted, and why
it comes now rather than later.>

This Step moves the system from:

```text
<current capability>
→
<capability after this Step>
```

## Consumes

<Facts, contracts, or results this Step relies on and must not recompute.>

```text
<accepted Step or artifact> — <what it supplies>
<accepted Step or artifact> — <what it supplies>
```

## Introduces

<What this Step owns that did not exist before. Keep the layers distinct: what it
establishes, what it builds on that, and what it concludes from it.>

```text
<new fact, mechanism, or contract>
→ <what is built on it>
→ <what is concluded from it, if this Step reaches that far>
```

## Governing specifications

- [<Spec>](<path>). <Obligation this Step realizes.>

## Workspace

- **Current:** <Relevant existing state>
- **Change:** <Modules, files, data, consumers, or other work surfaces affected>
- **Target:** <Specified state this Step leaves behind>

## Tasks

### Task 1: <name>

- **Change:** <What changes and why>
- **Where:** <Exact or evidence-qualified workspace location>
- **Governing Spec:** <Reference>
- **Result:** <What this Task leaves behind>
- **Direct check:** <Focused implementation feedback>

### Task 2: <name>

- **Change:** <What changes and why>
- **Where:** <Workspace location>
- **Governing Spec:** <Reference>
- **Result:** <What this Task leaves behind>
- **Direct check:** <Focused implementation feedback>

## Witness

<A concrete example of what the system can say, show, or produce once this Step is
accepted, taken from or traceable to the governing Spec. Evidence visible, not a
summary score.>

```text
<example statement, output, or report>
```

## Out of scope

Do not introduce:

- <capability owned by a later Step>
- <capability owned by later accepted work>

Keep later Steps later.

## Guardrails

<Accepted principles and invariants from upstream architecture, specification, or
governing inputs that this Step could break. Restate; do not invent.>

```text
<principle>
<principle>
```

## Validation

- <Integrated proof of the Step outcome>
- **Representative cases:** <the shapes this must hold against, not one happy path>

Report surprising results rather than tuning them away.

## Review

- <What an independent reviewer should inspect or pressure-test>

## Exit criteria

This Step is accepted when:

- <core capability works>
- <representative cases validate it>
- <edge cases are understood>
- <output, API, or report surface exists>
- <tests cover the behavior>
- <performance remains acceptable>
- <no later-Step capability leaked into scope>

## What this unlocks next

```text
Now we know:
  <new fact>

We still do not know:
  <next question>
```

Therefore: <guiding question of the next Step, or later accepted work when it exists>.

## Open execution issues

- <Unresolved blocker owned by Planning or Implementation, distinct from the unknowns above>
