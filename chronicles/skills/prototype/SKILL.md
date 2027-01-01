---
name: prototype
description: >
  Reduce a bounded uncertainty by constructing and exercising the cheapest tangible
  thing that can test it. Use for interaction mockups, clickable UI, visual concepts,
  technical spikes, proof-of-concept integrations, fake-data demos, workflow
  simulations, storyboards, animatics, media, or physical mockups created for learning
  before commitment. Produce prototype.md when a durable record is useful. Do not treat
  prototype choices or results as accepted requirements, design, architecture, contracts,
  or production implementation.
argument-hint: "[subject] [hypothesis]"
---

# Prototype

Discover through construction.

A prototype makes an uncertainty tangible enough to test. It optimizes for learning,
not completeness, polish, reuse, or production readiness.

## Governing question

> What uncertainty are we testing, what is the cheapest convincing thing we can make,
> and what happened when we exercised it?

## When a prototype is earned

Begin with a specific uncertainty or hypothesis. Prototype when construction can answer
the question more directly than more discussion or source research.

Useful subjects include:

- whether people understand a flow, state, action, or concept;
- whether an interaction or information structure works;
- whether a technical seam, dependency, protocol, or integration is feasible;
- whether a workflow survives failure and recovery;
- whether a visual, spatial, media, or physical idea communicates what it should.

Do not prototype merely because the work has a UI or because making something feels
productive. If the subject still contains several unrelated outcomes, construction will
hide that problem rather than resolve it.

## Artifact

Create or update `prototype.md` from [the Prototype template](templates/prototype.md)
when the learning must persist. Link the constructed artifact from that record.

The construction may be a single file such as `prototype.html`, an adjacent directory
for a technical spike, or media in `assets/`. Create only what the experiment needs.
When the caller requests analysis-only or temporary exploration, work without a durable
artifact and report the learning directly.

Keep experimental code isolated from production paths unless the caller explicitly
authorizes an in-place spike. Do not commit it or present it as implementation merely
because it runs.

## Frame the experiment

State:

```text
Question     The uncertainty being tested
Hypothesis   What is expected and why
Construction The minimum tangible test
Temporary    What is fake, assumed, omitted, or simplified
Observation  What evidence would support, weaken, or complicate the hypothesis
```

Use accepted inputs as constraints, not as material to rewrite. Label any new flow,
screen, data shape, dependency, or behavior as a prototype choice.

Choose the lowest fidelity that can answer the question. Read
[Visual and experience prototypes](references/visual-and-experience.md) for interaction,
visual, media, or spatial work. Read [Technical spikes](references/technical-spikes.md)
for code, protocol, dependency, or integration experiments.

## Construct and exercise

Build the minimum complete path needed for the test. Include failure, interruption,
permissions, recovery, or terminal behavior only when they affect the hypothesis.

Exercise the prototype instead of judging it from appearance or code alone. Observe what
happens, record the environment and inputs when they affect the result, and distinguish:

```text
Prototype assumption  Temporary choice made to enable the test
Observed result       What actually happened while exercising it
Interpretation        What the result suggests
Unresolved uncertainty What the prototype did not establish
```

Simulated behavior, fake data, generated images, and mocked integrations remain
prototype evidence. Label them. They do not prove production behavior or real-user
outcomes.

## Learn and stop

State whether the result supports, weakens, or reframes the hypothesis. Record what the
caller may now decide, what should change, and which uncertainty remains.

A prototype may expose a new factual question. Record it without expanding the current
experiment. Do not continue discovery after the owning decision has enough evidence.

Prototype is complete enough when the caller can answer:

```text
What uncertainty were we testing?
What did we make?
What was intentionally temporary?
What happened?
What did we learn?
What should change because of it?
What remains unresolved?
```

Prototype owns the experiment and its evidence. It does not accept product intent,
requirements, domain meaning, architecture, contracts, or production implementation.
