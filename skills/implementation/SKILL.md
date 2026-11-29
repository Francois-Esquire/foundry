---
name: implementation
description: >
  Implement an accepted work unit within its supplied delivery context. Use when the
  intended outcome, boundaries, tasks, governing decisions, and proof obligations are
  accepted and the next move is building them. Reorient from the accepted work unit,
  governing sources, and current workspace before execution;
  execute its tasks as one coherent unit; validate the result and commit when authorized;
  and prepare it for independent review. Not for planning, redesign, reviewing, or
  accepting your own work, dispatching agents, or orchestrating implementation.
argument-hint: "[work-unit]"
---

# Implementation

Turn one accepted work unit into the intended result. Its tasks make the work
navigable, while validation, commit, review, and acceptance protect the complete
outcome.

## Authority and inputs

Work from the complete corpus supplied by the caller. It must establish:

- the assigned outcome, boundaries, tasks, and opening conditions;
- intended behavior and obligations;
- domain meaning and invariants;
- technical ownership, modules, interfaces, connections, and dependency direction;
- acceptance criteria and proof obligations;
- relevant ordering and coordination constraints; and
- the workspace in which the result must be realized.

These sources cooperate; the workspace does not overrule accepted direction, and the
work unit does not authorize redesign. When they disagree in a way that changes the intended
outcome, seam, owner, interface, connection, dependency, or acceptance bar, stop
the affected work and report the conflict to the caller.

## Execution scope

Implement only the assigned work unit. Broader execution requires explicit caller
authorization. Do not dispatch implementers or reviewers, review or accept your own
work, mutate orchestration records, or infer permission to advance into another unit.

## Work unit method

### 1. Reorient

Use this cycle for the assigned work unit:

1. **Reorient** — treat the accepted prior result as the new current state. Retain
   its durable outcome, not its temporary tactics or assumptions.
2. **Read the work unit** — recover the question it answers, its complete outcome,
   boundaries, tasks, opening conditions, what it consumes, what it must not
   introduce, and the guardrails it could break.
3. **Reread the delivery context** — recover this work unit's role, dependencies,
   connections carried forward, and what its acceptance unlocks.
4. **Reread the design** — reload the exact requirements, design artifacts,
   decisions, interfaces, and invariants named by the work unit. Do not implement from
   memory of the previous work unit.
5. **Refresh the workspace** — inspect its current status, the surfaces this work unit
   touches, their neighbors and consumers, available proof, and changes left by the
   accepted prior work unit or other actors.

Confirm that the work unit remains ready and executable as written. A missing governing
artifact, unmet dependency, stale workspace claim, or contradiction is evidence to
route, not a blank to fill with implementation judgment.

### 2. Implement the tasks

Own the complete work unit and work its tasks in numeric order by default. A task is a
focused result inside the work unit, not a separate assignment, commit, or acceptance
unit. Honor the dependencies and convergence recorded by explicit task topology,
but do not infer fan-out from lettering or apparent independence, dispatch its
lanes, or take work assigned externally to another owner.

Build within the work unit's outcome and boundaries:

- Trace every change to a task and its governing requirement or design source.
- Preserve the designed owner, placement, interface participants, direction,
  semantics, connection rules, and dependencies even when the current workspace
  makes another shape more convenient.
- Use local conventions and canonical helpers without inheriting legacy placement
  as architectural authority.
- Keep early production-ready slices production-ready and expand only through the
  points established by design.
- Avoid speculative abstractions, unrelated cleanup, broad reformatting, and fixes
  outside the work unit. Report adjacent findings instead.
- Keep later work later: capability the work unit names as out of scope stays out,
  even when it is cheap to add now.
- Clean up only the imports, variables, functions, assets, or other orphans created
  by this work unit's changes.

When a task includes deterministic rules, persistence, concurrency, retries,
failure recovery, or operational diagnostics, read
[Testing implementation behavior](references/testing.md) before implementing it.
Select only the tactics earned by the behavior and its risks.

Implement in vertical behavior slices rather than writing all tests or all production
code first:

1. Confirm the governing sources agree on one observable behavior. Route a
   contradiction before encoding it in a test.
2. Name the public seam, independent oracle, and lowest faithful proof layer.
3. Write the smallest test that fails for the intended reason and observe that failure.
4. Add only enough production behavior to pass it.
5. Refactor while the focused tests remain green, then take the next behavior.

Tests protect behavior rather than implementation structure. Use internal inspection
only when the accepted obligation concerns physical structure, persistence ownership,
or another fact that a public result cannot reveal.

Refine task order or internal detail only when current evidence requires it and the
work unit outcome, boundaries, governing design, validation, and acceptance remain
unchanged. Anything larger is a planning or design issue.

### 3. Validate the complete work unit

Run direct checks as tasks are implemented, then run the work unit's integrated
validation against the complete result. Exercise the affected consumers and
delivery surfaces named by the work unit. Keep focused, static, broad, visual, live,
packaged, physical, and external evidence distinct when those differences matter.

After the tasks are complete, read
[Validating and auditing a work unit](references/validation.md). Run its pre-handoff
hygiene before committing, and supply its linked code-quality reference in the
independent review request. Hygiene is the implementer's responsibility; the code audit
and acceptance remain external.

Validate against the representative cases the work unit names, not one happy path.
Record the commands or procedures, actual results, failures, and unavailable proof.
Report surprising results rather than tuning them away; a surprise is evidence for the
caller, not noise to suppress. Do not convert a missing harness, inaccessible
environment, or failing unrelated gate into a claim that the work unit passed. Fix failures within the work unit; route failures
that change its scope or governing design.

### 4. Commit the work unit

Commit a validated work unit when authorized by the caller and repository rules. A
bounded commit gives independent review a stable implementation boundary; when commits
are not authorized or the repository gates history changes on explicit approval, leave
the verified changes clean in the working tree and report the exact paths and diff for
review.

Before committing:

- inspect the working tree and distinguish this work unit's changes from concurrent or
  unrelated work;
- stage only the coherent paths owned by the work unit;
- inspect the staged names and diff, and run the repository's staged checks;
- use a concise semantic message derived from the work unit's outcome; and
- leave unrelated changes untouched.

Report the resulting commit identifier. If review findings require implementation
changes, keep them inside the current work unit, revalidate them, and create an
additional work-unit-scoped commit (when committing is authorized) rather than folding in
unrelated history. When commits are not authorized or the environment cannot create one,
report the reason and provide the same bounded diff and evidence for review.

### 5. Hand off for independent review

Report:

- the work unit outcome and tasks completed or deliberately refined;
- the files, assets, systems, or production surfaces changed;
- direct, integrated, and affected-reach validation with actual results and limits;
- the commit or an explicit reason no commit was created;
- design-fidelity evidence for placement, interfaces, connections, and dependency
  direction; and
- findings, discrepancies, unresolved risks, and the exact functional and clean-code
  evidence the reviewer needs; and
- what the work now establishes and what it leaves unknown, so the caller can carry
  the unlock forward.

Do not perform the independent review or declare the work unit accepted. Resolve any
externally supplied findings within the same work unit, repeat affected validation, and
request re-audit.

## Completion and escalation

A successful implementation report means the assigned work unit was implemented,
validated, committed if authorized, and prepared for review. It does not mean the
work unit was independently reviewed or accepted.

Classify defects by what must change:

- **Implementation issue** — fix it inside the current work unit and revalidate.
- **Work-definition defect** — the unit is incomplete, falsely ordered, wrongly
  bounded, or lacks executable validation.
- **Technical-direction defect** — implementation would require a different concept,
  owner, module, interface, connection, dependency, or behavior.
- **Intent defect** — the intended outcome or obligation is missing, contradictory,
  or undecidable.
- **Environment or authority block** — record the unavailable access, tool,
  decision, review, or acceptance and stop at the affected gate.

Report non-implementation defects to the caller. Do not invoke another capability or
change the governing corpus.
