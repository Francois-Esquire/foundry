# Writing the document

Write from understanding toward action. The reader should encounter each concept before
the document asks them to reason with it.

## Teaching sequence

A durable sequence is:

1. orient — what this is, why it exists, and who should read;
2. model — the minimum vocabulary and conceptual boundaries;
3. move — the important behavior or representative flow;
4. locate — owners, seams, entry points, and observations;
5. use or change — commands, calls, procedures, or extension guidance;
6. recover — failure, interruption, compatibility, and operational limits; and
7. verify — how readers know their use or change worked.

Change the sequence when the document form demands it, but preserve prerequisites: do
not present a command before its safety conditions, an API call before its lifecycle,
or a diagram before the reader knows what its nodes mean.

For conceptual and architecture guides, default to a tighter sequence: model,
ownership, successful trace, one primary adverse trace, reader action, then evidence
boundary. Introduce additional failure or recovery cases only when each reveals a
different contract. Exhaustiveness is not a substitute for selection.

## Explanatory choices

- Lead sections with the conclusion or reader action, then supply the evidence and
  mechanism needed to trust it.
- Use domain vocabulary consistently and define terms at first consequential use.
- Explain causal direction: what initiates behavior, what owns it, what changes, and
  what becomes observable.
- Prefer one representative end-to-end example over many isolated snippets.
- Pair happy-path examples with a failure or recovery example when misuse has material
  consequences.
- Use diagrams for relationships, sequence, hierarchy, or state that prose would force
  the reader to reconstruct. Keep labels identical to the prose and code vocabulary.
- Link concrete files and symbols as evidence or navigation, not as substitutes for an
  explanation.
- State exclusions and proof limits near the claims they qualify.

## Authority language

Use language that preserves modality:

- **Current:** “The router returns…” backed by inspected code or runtime evidence.
- **Accepted intent:** “The accepted architecture assigns…” linked to its authority.
- **Proposal:** “The plan proposes…” without implying it exists.
- **History:** “Before version X…” only when supported and relevant.
- **Inference:** “This suggests…” with the evidence and uncertainty.
- **Unknown:** “The inspected sources do not establish…” with the consequence.

Avoid “the system” when several layers disagree. Name the package, process, service,
database, UI, or governing document that owns the claim.

Copy authority states exactly before paraphrasing them. A detailed source marked
`draft`, `awaiting clarification`, `historical`, or `proposed` does not become accepted
intent. Likewise, a passing harness does not make behavior “production-proven.” Reserve
`accepted`, `current`, `production`, and `proves` for the authority and evidence that
earn those words.

## Examples and commands

Examples should teach a contract rather than merely compile. Include the smallest
context needed to understand inputs, output, state, errors, and cleanup. Never invent
an API for readability. Mark pseudocode and illustrative values clearly.

Commands should state the working directory or package context when it matters, the
expected evidence of success, and any destructive, credentialed, networked, or
environment-dependent effect. Prefer repository commands over improvised equivalents.

## Revision discipline

When refreshing documentation, preserve useful voice and reader landmarks. Remove
obsolete claims rather than layering corrections beneath them. Reconcile headings,
links, examples, and neighboring indexes after a conceptual change so the document has
one current truth rather than old and new explanations side by side.
