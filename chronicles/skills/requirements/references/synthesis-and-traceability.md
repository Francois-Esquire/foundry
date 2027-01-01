# Synthesis and review

Use this review to preserve trust without turning the requirements into an audit
database.

## Preserve meaning

Synthesize repeated evidence into a coherent account, but keep distinctions that affect
meaning. A current observation is not necessarily desired behavior. A proposal is not a
requirement merely because it is concrete. An inference is useful only while its basis
and uncertainty remain visible.

Prefer the source's concrete nouns. An author-created umbrella such as `content`,
`resource`, `material`, or `payload` may improve a sentence, but it does not establish a
new domain identity, lifecycle, owner, persistence boundary, or schema.

When sources conflict, explain the disagreement in the part of the narrative it affects.
Name the consequence and the person, policy, evidence, or decision needed to resolve it.
Once resolved, rewrite the governing prose so the reader does not encounter an obsolete
question beside its answer. Preserve earlier evidence through a note or source link when
the history still matters.

## Keep provenance proportional

Most requirements need understandable attribution, not a traceability matrix. Cite a
source inline or in a compact source note when that is enough to recover the claim.

Use stable identifiers or item-level source mapping when at least one of these is true:

- many downstream checks must refer to the same exact obligation;
- several sources conflict or combine to establish it;
- contractual, regulatory, safety, security, or audit consequences require precision;
- the package is large enough that prose references would become ambiguous; or
- the caller explicitly requests formal traceability.

When formal traceability is earned, put the detail in a focused appendix or supporting
document unless it materially improves the main reading experience.

## Read it as a document

After checking accuracy, read the draft from top to bottom as its intended audience.
Revise when:

- administrative metadata delays the statement of the need;
- the same requirement is fragmented across several classifications;
- tables contain paragraphs or require horizontal decoding;
- IDs and status labels are more prominent than the meaning;
- background evidence overwhelms the accepted direction;
- every discipline has been turned into a separate mini-specification;
- future possibilities visually compete with current needs; or
- process, provenance, or handoff narration appears where the reader expects subject
  requirements.

A concise document may still describe a complex problem. Concision comes from synthesis,
not from dropping exceptions, conflicts, or obligations.

## Check semantic clarity

Before finalizing the requirements, look for:

- one term carrying several meanings;
- several terms hiding one concept;
- roles, states, events, or properties presented as independent things;
- capabilities whose actors, targets, preconditions, or effects remain unclear;
- lifecycle statements that imply incompatible transitions or identities;
- missing relations, constraints, or invariants needed to explain required behavior;
  and
- implementation names that have quietly become requirement concepts.

Route each real finding back into the natural-language requirement it affects. Preserve
an unresolved interpretation as blocked or open according to its consequence. Do not
copy an internal concept inventory, taxonomy, evidence statuses, or graph notation into
`requirements.md` merely because the analysis used them.

## Completion check

The requirements are ready when a cold reader can answer:

1. Why does this matter?
2. Who or what needs something different?
3. What must become possible or remain true?
4. Which obligations, constraints, and intentional limits are fixed, proposed, or
   uncertain?
5. What would recognizable success look like?
6. Which unresolved matters block authority, and which can safely remain open?

Then ask one final question: would conceptual modeling have to invent who acts, what
outcome is required, which behavior is mandatory, what completion means, which limits
are fixed, or how success is recognized? If so, resolve the gap or mark it `Blocked`.
Do not add machinery merely to make the package look more complete.
