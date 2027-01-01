---
name: plan
description: >
  Turn accepted specifications and the actual workspace into an executable delivery
  plan. Use when implementation needs coherent Steps, concrete Tasks, real dependency
  ordering, and clear validation, review, and acceptance gates. Produce plan.md and
  adjacent step-NN-name.md files. Not for deciding product behavior, domain meaning,
  architecture, public contracts, or acceptance semantics, and not for implementation.
argument-hint: "[subject]"
---

# Planning

Answer one question:

> Given the accepted specifications and the actual workspace, how should we execute the
> change safely, coherently, and in a reviewable order?

Planning decomposes execution, not intention. It assumes product, domain, behavior,
architecture, contracts, and acceptance meaning are settled upstream. If they are not,
report the conflict instead of inventing a solution.

## Artifacts

Create one flat Planning package:

```text
plan.md
step-01-<name>.md
step-02-<name>.md
```

`plan.md` is the concise route through the work. It grounds the bounded outcome,
its guardrails, and what delivery may unlock next. Each Step file
gives one implementer the context needed to implement, validate, and submit that Step as
one reviewable result, framed by the Step's own guiding question.

Use [the Plan template](templates/plan.md) and [the Step template](templates/step.md).
Remove any section the Plan or Step does not earn. Do not create separate Task files,
topology documents, gap registers, or other planning artifacts unless the caller asks
for a different package.

## Inputs and authority

Start from `specification.md`, its named supporting Specs, the accepted architecture,
and the actual workspace. Read other upstream material only when needed to understand a
reference or expose a conflict.

The named Specs are the natural planning inputs. They define obligations and target
behavior. Architecture fixes ownership, placement, seams, and dependency direction.
Workspace evidence shows the current state and the work required to reach the target.

When the governing input supplies a framing question, carry it verbatim into the Plan.
Otherwise derive the Plan's guiding question from the accepted bounded outcome without
changing that outcome or inventing product direction.

Planning does not recreate those decisions or force their document structure onto
execution:

```text
Outcome != Spec
Spec != Step
Step != Task
```

One Spec may require several Steps. Several Specs may converge in one Step when they are
best implemented and proven together. Shape execution from the workspace delta,
dependencies, risk, reversibility, migration, compatibility, proof, and review burden.

Guardrails are inherited, not authored. A Plan's Guardrails restate the accepted
principles and invariants from upstream architecture, specification, or governing inputs
that every Step must preserve; a Step's Guardrails are the subset that Step could break.
Planning never adds a principle upstream did not establish.

When accepted inputs conflict or omit a decision that changes implementation, name the
conflict, show its consequence, and stop the affected path. Do not choose a convenient
workspace-local design.

## Workflow

### 1. Read the specified target

Identify the accepted obligations, target states, failure behavior, compatibility,
migration, acceptance, and proof requirements. Keep links or concise references. Do not
copy the Specification package into the Plan.

### 2. Ground it in the workspace

Read [workspace grounding](references/workspace-grounding.md). Inspect only enough to
find the relevant current state, change locations, consumers, migrations, compatibility
paths, execution dependencies, integration points, and available checks.

This is not another Architecture pass. When workspace reality contradicts the accepted
architecture or contract, report the contradiction.

### 3. Build the implementation delta

For each accepted Spec, map:

```text
current state -> required change -> specified target state
```

Typical deltas include:

```text
existing module -> extend
missing binding -> add
existing consumer -> migrate
obsolete path -> remove
schema or data -> migrate
compatibility behavior -> preserve
proof surface -> add or update
```

Keep this map concise. Its purpose is to expose the real work before grouping it.

### 4. Shape the Steps

Read [Steps](references/steps.md). Give each Step one guiding question that it answers.
Group deltas by that question, not by document headings or generic layers. A Step should
leave the workspace valid, meaningfully advance the change, and support one integrated
validation, review, and acceptance decision.

Sequence Steps so each one's "now we know" feeds the next, then check that order against
real execution dependencies: migrations, contracts, consumers, compatibility,
reversibility, integration risk, uncertainty, and when proof becomes available. Upstream
logical dependencies do not automatically determine execution order.

For each Step record what it consumes from earlier Steps, what it introduces, and what
it must not introduce. Use fewer, richer Steps. If an intermediate result answers its
own question and deserves its own gate, make it a Step. Otherwise keep it inside the
current Step.

### 5. Write the Tasks

Read [Tasks](references/tasks.md). Each Task should state what changes, where it changes,
which Spec governs it, what result it leaves behind, and how the implementer can check
it directly.

Tasks should be concrete enough to execute without prescribing line-by-line code. Do
not manufacture microtasks, split tests from the behavior they prove, or use Tasks to
redraw architecture boundaries.

### 6. Define the Step gate

Keep four ideas separate and short:

- **Witness:** one concrete example of what the Step should be able to say or produce,
  traceable to the governing Spec; evidence visible, not a summary score;
- **Validation:** what proves the integrated Step outcome works, and the representative
  cases it must hold against rather than one happy path;
- **Review:** what an independent reviewer should inspect or pressure-test, including
  scope that leaked from a later Step;
- **Exit criteria:** the checklist that must be true before later work may rely on the
  result.

Close the Step with what it unlocks: now we know, still do not know, therefore the next
Step's guiding question. Planning records future proof obligations. It does not claim that
evidence already exists, and it instructs the implementer to report surprising results
rather than tune them away.

### 7. Read the package as an implementer

Check that an implementer can answer:

```text
What question does this Step answer?
What changes?
Where does it change?
What must happen first, and what does it consume?
What may happen together?
Which Spec governs the work?
What must not be introduced here?
How is the Step validated, and against which cases?
What should review focus on?
What makes the Step accepted?
What does it unlock next?
```

Remove repeated upstream explanation, ceremonial sections, and planning narration.
Repair missing execution detail. Return upstream conflicts to their owner.

## Parallel Tasks

Default to sequential Steps and simple Task ordering. Describe Task-level parallelism
only when it materially improves execution.

When it does, record the opening conditions, independent lanes, ownership, direct checks,
convergence point, and integration responsibility inside the affected Step. Every lane
must converge before Step validation and acceptance. Do not turn the Plan into an agent
dispatch protocol.

## Boundary

Planning identifies the implementation delta, execution grouping, sequence, and proof
route. It does not change domain meaning, behavior, ownership, module boundaries,
dependency direction, interface semantics, public contracts, or acceptance meaning. It
plans the work but does not perform or claim it.
