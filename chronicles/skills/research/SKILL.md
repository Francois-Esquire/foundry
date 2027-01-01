---
name: research
description: >
  Answer a bounded factual or empirical question with trustworthy evidence. Use when
  the caller directly asks for research, comparison, standards review, market or user
  evidence, domain or policy investigation, technical feasibility, current-system
  understanding, or evaluation of alternatives. When routed implicitly, use only for
  consequential uncertainty that supplied material and accessible code cannot answer.
  Produce research.md without making product, modeling, architecture, or implementation
  decisions.
argument-hint: "[subject] [question]"
---

# Research

Investigate one consequential question and report what the evidence supports.

Research discovers through evidence. It may interpret findings and recommend a course
when useful, but it does not turn that recommendation into an accepted decision or
requirement.

## Governing question

> What do we need to learn, what could the answer change, and what does the available
> evidence support?

## When research is earned

Proceed when the caller directly requests research or supplies a bounded research
question. When Research is considered implicitly, the assignment should establish that:

- the question is factual or can be tested;
- supplied evidence and accessible code do not answer it;
- the answer could materially change the work; and
- investigation can produce useful evidence.

Do not invoke Research implicitly merely because the subject is novel, complex,
unfamiliar, visual, or important. Inspect relevant supplied material and code before
seeking external answers. A direct research assignment may focus on current-system
behavior or combine code with other evidence when durable synthesis is useful.

If authority must choose between valid directions, explain what the evidence suggests
and leave the decision with that authority.

## Artifact

Create or update `research.md` from [the Research template](templates/research.md). Use
the caller's destination when supplied. When analysis only is requested, return the
findings directly without creating the file.

Create an adjacent `assets/` directory only when durable screenshots, generated
explorations, diagrams, recordings, datasets, or other media materially support the
findings. Link every used asset from `research.md`. Label synthetic or proposed material
clearly; it is not observed evidence.

## Investigate

Start with the question and its consequence. Narrow an open-ended topic into the
smallest questions that could change the owned decision.

Record known context and hypotheses only when they sharpen the investigation. Treat a
hypothesis as something to challenge, not a position to defend.

Choose sources and methods that can answer those questions. Prefer primary sources,
official standards, current documentation, direct observation, and reproducible tests.
Use credible secondary sources when they add market, historical, or comparative context.
For changing facts, verify current sources and record dates when they matter.

Compare sources at the claim level. A source may be authoritative about one fact and
weak about another. Preserve conflicts, missing evidence, inaccessible material, and
limits in what was tested.

Keep notes proportional. Research needs recoverable evidence, not a browsing diary.

## Synthesize

Reason with these distinctions:

```text
Observed      Directly witnessed or measured
Sourced       Established by a recoverable source
Inferred      Supported interpretation across evidence
Hypothesized  Claim still being tested
Recommended   Proposed course based on stated criteria
Unknown       Unsupported, inaccessible, or conflicting
```

Expose the distinctions where confusing them would change meaning or authority. Do not
label every sentence.

Do not turn prevalence into correctness, current practice into intent, or a promising
idea into a requirement. Avoid unsupported confidence scores. Explain uncertainty in
plain language and name the missing evidence.

When research compares options, use criteria tied to the question. Show material
tradeoffs. A recommendation is appropriate when the evidence and criteria support one,
but label it as a recommendation and state what remains for the caller to decide.

## Stop

Stop when the evidence can answer the bounded question at the confidence the decision
needs, or when further progress requires inaccessible evidence, tangible construction,
or an authority-owned choice. Report an inconclusive result honestly.

Before finalizing, check that:

- the question and consequence are clear;
- each consequential finding is traceable to evidence;
- current code is not mistaken for an industry rule or desired behavior;
- source claims, synthesis, proposals, and decisions remain distinct;
- limits and conflicts are visible; and
- the artifact informs later reasoning without writing requirements or choosing the
  product, domain model, architecture, or implementation.

Research is complete enough when the caller can answer:

```text
What did we need to learn?
What evidence did we find?
What does it suggest?
How strong and limited is that conclusion?
What decisions can now be made?
What remains unknown?
```
