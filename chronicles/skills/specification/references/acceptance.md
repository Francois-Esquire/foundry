# Acceptance and proof

Use this guide after material behaviors have accepted surfaces. Acceptance states how a
caller or observer can distinguish a conforming implementation through the public
contract. Intended evidence is not observed evidence.

The governing question is: what observable result or prohibited result would clearly
show whether each obligation was satisfied, and what evidence layer can prove it without
claiming more than it observes?

## Acceptance criteria

Each material criterion should name:

- the relevant actor, role, system, state, or precondition;
- the triggering action or event;
- the observable outcome and prohibited outcome;
- important failure, interruption, recovery, boundary, and temporal cases;
- the evidence that can distinguish success from failure; and
- material setup or constraints.

Prefer criteria that can fail clearly. “Works correctly,” “is performant,” or “has good
UX” does not define an observable bar.

## Gherkin

Use Given/When/Then when examples are the clearest way to specify stateful behavior,
roles, event sequences, business rules, or externally visible outcomes:

```gherkin
Scenario: Resume after an interrupted upload
  Given an upload has persisted two confirmed chunks
  And the client no longer has an active connection
  When the same actor resumes the upload
  Then transfer continues after the last confirmed chunk
  And no confirmed chunk is uploaded again
```

Keep scenarios implementation-neutral and observable. Use scenario outlines only when
the examples expose a meaningful rule. Do not encode private methods, package layout, or
test-runner mechanics in feature language, and do not force prose qualities or broad
system properties into awkward Given/When/Then syntax.

## Evidence principles

Choose the smallest credible observation that exercises the same contract used by its
real participant. Add broader evidence only when integration or human experience is
part of the contract.

- Test semantic rules at the public interface.
- Exercise real seams when their integration is the obligation.
- Use rendered, assistive-technology, device, provider, or live observation when
  automation cannot prove the visible quality.
- State required fixtures or controlled conditions only when they make the criterion
  reproducible.

Do not substitute a type check for behavior, a mock for an integration, or automation
for a human-observable quality it cannot inspect.

## Evidence state

Specification records evidence needed, not evidence observed. Never turn the existence
of a scenario, mock, fixture, or intended check into an acceptance claim.
