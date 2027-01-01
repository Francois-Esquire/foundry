# Understanding the subject

Build a documentary map before deciding how to narrate the code. The map is working
understanding, not an additional deliverable.

## Evidence and authority

Classify each claim by its actual basis (supplied decision, directly observed code or
runtime, inference, proposal, or unresolved conflict). Do not rank whole sources
globally; ask what question a source can answer and where its authority ends:

- code, tests, configuration, and observed runtime can establish current behavior at
  the scope actually inspected;
- accepted requirements and decisions can establish intended outcomes and constraints;
- accepted architecture can establish intended concepts, ownership, seams, and architecture;
- comments, names, tickets, old documents, and plans are evidence whose authority must
  be established rather than assumed; and
- disagreement between sources remains visible until its owner resolves it.

Keep current behavior, accepted intent, proposal, history, and inference separate. A
document becomes misleading when polished prose blends those modalities into one
timeless description.

## Behavior

Use behavior-first discovery as an investigative lens, not as an instruction to create a
separate model artifact. Start from concrete examples, trace what participants attempt
and observe, and notice which rules, state changes, and events actually govern outcomes.

For each reader-relevant behavior, trace:

```text
trigger → preconditions → owner/entry → effects → observations → consumers
```

Walk at least one awkward path when the subject can fail, refuse, interrupt, retry,
recover, reconcile, or compensate. Name the moment each consumer needs an answer.
Behavior that cannot be traced is either outside the document's boundary or an explicit
unknown; it is not an invitation to fill the gap with a plausible story.

## Workspace archaeology

Inspect only the code, tests, configuration, and callers that change or explain the
subject's responsibility boundaries, technical ownership, or current architecture. Treat
this as an investigative lens; do not redesign the subject.

For each load-bearing concept, locate:

- vocabulary origin — where the important term acquires meaning;
- data origin — where identity or durable truth is created;
- control origin — where change is admitted or decided;
- flow — transformations, persistence, transport, projection, and adaptation;
- sinks and consumers — where behavior becomes observable or relied upon; and
- proof surfaces — tests, harnesses, runtime observations, and known blind spots.

Follow compensating mechanisms and compatibility paths because they often explain why
the obvious entry point is not the whole system. Existing structure proves existence,
not fitness or intent.

## Architecture

When the reader must understand system shape, map multi-module topology, state, seams,
and dependency direction without redesigning the target.

Document observed or accepted:

- responsibility and lifecycle owners;
- module and context boundaries;
- public entries and required observations;
- data, control, event, and dependency direction;
- runtime, deployment, persistence, and external-system edges;
- identity and consistency relationships; and
- failure, partial-success, retry, reconciliation, deletion, and retention behavior.

If the documented architecture is accidental or disputed, label it. Do not convert a
serving representation, database row, transport payload, or UI state into the domain
model merely because it is concrete.

## Documentary map completion

The map is complete when the subject's purpose, vocabulary, important behaviors,
owners, seams, consumers, constraints, and proof limits are accounted for; one expected
and one relevant awkward scenario can be traced; and every consequential statement has
an honest evidence class.
