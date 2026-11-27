# Audit strategies

Choose strategies for the audit question, not for the document's name. Combine them
when their evidence overlaps, but keep each strategy's completion condition visible.

## Adversarial attack

Build the strongest honest case that the work fails. Target the awkward case, the
misuse a hurried person will make, the assumption nobody wrote down, and the path
that succeeds only when everything arrives in the expected order.

Ground every challenge in a scenario, call site, state transition, source statement,
or observed behavior. “This feels wrong” is a lead, not a finding.

**Complete when:** the highest-risk scenarios have either produced evidenced
findings or survived a documented attack.

## Usage attack

Exercise the subject as its real consumer. Write or inspect representative calls,
walk the interface, execute the workflow, or follow the instructions without filling
gaps from author knowledge. Ask what the consumer must know that the subject should
have carried.

Push hardest at composition: one API into another, one module across a seam, one
screen into the next, or one task handing work to another.

**Complete when:** every critical use and cross-boundary composition in scope has a
walked path and an observed result.

## Omission attack

Start from the governing source, inventory its consequential elements, and demand a
corresponding representation in the subject. Do not start from the subject; doing so
inherits the compression that may have dropped the missing element.

Look for requirements with no design, design elements with no planned work, states
with no transition, interface obligations with no operation, failure modes with no
test, and interactive elements with no exercised path.

**Complete when:** every in-scope source element is covered, explicitly excluded, or
reported missing, including the joints between covered elements.

## Seam attack

Inspect both owners and the connection between them. Test direction, contract,
translation, identity, lifecycle, failure propagation, ordering, retries, cleanup,
and who restores invariants when the connection partially succeeds.

Local correctness on both sides does not prove the seam. Demand composition evidence.

**Complete when:** each in-scope seam has an owner, intelligible semantics, and a
tested success and failure path appropriate to the subject.

## Cold execution

Approach the work without its author's conversational context. Attempt to use the
interface, follow the plan, implement the assignment, reproduce the finding, or
operate the runbook using only the supplied entry point and the materials it names.

Record every place where success depends on guessing, rediscovery, tribal knowledge,
or an unstated decision.

**Complete when:** the intended consumer can reach the promised outcome without
inventing consequential information, or every blocking gap is identified.

## Scenario and lifecycle walk

Choose representative actors and trace complete lifecycles: creation, identity,
transition, interruption, resumption, failure, cancellation, cleanup, retention, and
retirement where applicable. Vary permissions, timing, dependency health, and input
quality when they can change the result.

**Complete when:** every governing lifecycle transition and material exceptional path
in scope has been reconciled across the relevant artifacts or observed system.

## Provenance trace

Walk a consequential element backward until it reaches an authoritative source,
direct observation, explicit inference, or decision. Mark reconstructed links as
inferred. An element whose origin cannot be reconstructed is unprovenanced, even if it
looks sensible.

Walk forward when checking coverage: determine where each governing element appears
and where its meaning changes.

**Complete when:** every consequential element in scope has a classified origin and
its important transformations are accounted for.

## Impact walk

Given a changed truth, identify the fixed point before tracing consequences. Walk
outward through citations, consumers, contracts, generated artifacts, tests, plans,
and dependent experiences. Include uncited semantic dependencies discovered during
the walk; the missing lineage is itself a finding.

Do not choose which conflicting side wins and do not perform the corrections as part
of the impact audit.

**Complete when:** every reachable dependency in the declared boundary is accounted
for as unaffected, invalidated, blocked, or uncertain, in dependency order.

## Proof matching

Decompose the claimed result into explicit criteria and pair each with evidence at
the same scope. A unit test cannot prove a packaged runtime, a screenshot cannot
prove keyboard behavior, and a successful build cannot prove business logic.

Run every named check. Record the command or procedure, environment, result, and
evidence. Treat inaccessible or unrun checks as blocked, never green.

**Complete when:** every criterion is proven, failed, ruled inapplicable with reason,
or explicitly blocked.

## Regression re-attack

Retain prior finding identifiers, reproduce the original failure or counterexample,
and then inspect the nearby behavior the correction could have disturbed. Classify
each prior finding before searching for newly introduced failures.

**Complete when:** every prior finding has an evidenced disposition and every changed
neighbor in the regression boundary has been re-exercised.
