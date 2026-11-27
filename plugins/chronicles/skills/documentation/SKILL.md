---
name: documentation
description: Evidence-led documentation of a bounded code slice or package, including READMEs, glossaries, architecture guides, behavior, lifecycle, use, and seams.
argument-hint: "[subject]"
---

# Documentation

Treat documentation as a **documentary**: understand the subject deeply enough to
explain why it exists, how it behaves, where it fits, and how a reader can use or change
it safely. Code is primary evidence for current behavior, not a ready-made narrative.
requirements, ontology, scope, domain modeling, and architecture material can explain accepted
intent and structure, but none may override observed code silently.

Documentation may serve a shipped codebase, a supplied body of work, or a standalone
writing request.

## Operating contract

Work within the caller's subject and mutation authority:

- **Create** when the caller requests a new document.
- **Refresh** when an existing document must be reconciled with current behavior or
  accepted intent.
- **Explain** in conversation when the caller asks for understanding but does not
  authorize a file change.

Use the requested output path and form. When neither is supplied, prefer an obvious
existing code-adjacent authority. If several locations could govern the same subject,
recommend one before writing unless the caller delegated placement. Do not scatter a
second explanation beside an adequate canonical document.

## 1. Establish the commission

Identify:

- the bounded subject and adjacent context needed to explain it;
- the readers, what they already know, and what they must be able to do afterward;
- the document's purpose and expected longevity;
- the requested output or existing authority;
- accepted requirements, architecture, decisions, contracts, or policies that govern intent;
  including their exact status, version, and implementation state;
  and
- whether the task authorizes creation, in-place revision, or explanation only.

When the subject is a package, identify whether the reader needs to consume it, change
it, or both. That distinction controls how much architecture and vocabulary belong
beside the use path.

Ask only when an unresolved answer would materially change the audience, truth source,
document form, or mutation target. The commission is established when the reader,
reader task, subject boundary, authority, and output disposition are known.

## 2. Investigate the subject

Read [understanding](references/understanding.md) and complete its documentary map.
Follow its context pointers into requirements, scope, domain modeling, and architecture guidance only
for the lenses they supply; do not run those workflows or create their artifacts.

Inspect the bounded slice and enough of its surroundings to account for:

- definitions and vocabulary origins;
- entry points, callers, consumers, and outward promises;
- representative data, control, event, and lifecycle flows;
- ownership and dependency direction;
- configuration, persistence, external systems, and runtime boundaries;
- expected, failure, interruption, retry, and recovery behavior;
- tests, examples, fixtures, scripts, and operational evidence; and
- existing documentation, accepted intent, historical residue, and contradictions.

Read authority labels literally. `Awaiting clarification`, `draft`, `proposed`,
`historical`, `verified with open issues`, and `accepted` are different states. Never
upgrade a source's authority because its contents are detailed or align with the code.

Search symbols and call paths rather than inferring the system from filenames. Expand
the investigation only when a discovered dependency changes the explanation materially.
This step is complete when every consequential claim the document needs has evidence or
is marked as inference, intent, proposal, history, or unknown.

## 3. Build the explanation model

Before drafting, be able to answer:

1. Why does this subject exist, and whom does it serve?
2. What are its important concepts, identities, and vocabulary?
3. What happens in the expected path and at least one awkward path?
4. Where do data, control, and decisions originate and end?
5. What does this subject own, expose, consume, and deliberately exclude?

When vocabulary, identity, relationships, responsibility boundaries, behavior,
lifecycle, state, events, invariants, failure, or recovery remain hard to explain,
build a small internal model. Use it to improve the explanation without creating a
separate model artifact.

Documentation may publish the supported parts of that understanding as glossary or
conceptual content. It does not turn an inferred or disputed concept into accepted
domain language. Route unresolved identity, rule, or boundary decisions to their owner.

6. What must a reader preserve when using or changing it?
7. Which claims describe current behavior, accepted intent, historical explanation,
   proposed direction, or unresolved uncertainty?
8. What status does each governing source declare, and is its described state
   implemented, test-observed, live-observed, or still aspirational?

Do not manufacture a cleaner architecture in prose than the code and governing sources
support. When the current system and accepted intent disagree, explain the discrepancy
at the altitude useful to the reader and route the underlying defect to its owner.

The explanation model is complete when one representative scenario can be traced from
entry through effects and observation, the important terms and owners are unambiguous,
and the document's teaching sequence is apparent without mirroring the repository tree.

## 4. Select the document form

Read [document types](references/document-types.md) and choose the smallest form that
serves the commission. Preserve an adequate existing structure unless changing it makes
the reader's task materially clearer. Combine forms only when one document genuinely
serves several related reader tasks; otherwise link distinct authorities.

For a package, read [package documentation](references/package-documentation.md). A
full package audit defaults to a linked `README.md`, `GLOSSARY.md`, and
`ARCHITECTURE.md`. A focused documentation request still changes only the form it
needs. Do not create empty companion files for a package that lacks meaningful domain
language or architecture; report why without adding a warning to the README.

The form is selected when every planned section helps the declared reader accomplish
the declared task and no section exists merely because a template usually contains it.

## 5. Write the document

Read [writing](references/writing.md). Lead from the reader's orientation into the
system's meaning, behavior, and use. Include code, commands, tables, diagrams, and
examples only where they reduce the reader's effort or make a consequential relationship
testable.

For a conceptual or architecture guide, prefer the compact spine **model -> ownership ->
successful trace -> one primary adverse trace -> reader action -> evidence boundary**.
Add secondary failure, cancellation, recovery, or command detail only when it teaches a
distinct boundary needed by the declared reader task.

Keep facts at their honest authority. Prefer concrete paths and representative calls
over broad claims, but do not turn the document into a file inventory. Link deeper
authorities rather than duplicating them. Match the repository's voice and terminology
unless those terms are themselves the subject of a documented conflict.

For package work, investigate broadly enough to account for the package, then publish
selectively. A thorough inspection does not require exhaustive documentation. Keep the
three package authorities distinct: the README orients and teaches use, the glossary
defines local language and collisions, and the architecture guide explains the model,
ownership, flows, adverse behavior, and safe change.

The draft is complete when a cold reader can explain the subject, follow its important
behavior, locate the owning surfaces, perform the intended task, and recognize the
limits of what the document establishes.

## 6. Validate the documentation

Read [validation](references/validation.md) and run the checks earned by the document.
At minimum:

- recheck every consequential behavioral and architectural claim against its source;
- preserve every governing source's declared status and distinguish current
  implementation, proposed or historical design, test-harness evidence, executed-test
  evidence, and live or packaged proof;
- execute documented commands or examples when safe and proportionate;
- validate local links, paths, symbols, and document formatting;
- compare the finished document with its declared reader task; and
- state unavailable runtime, environment, production, visual, accessibility, or other
  proof instead of converting planned validation into evidence.

Validation is complete when claims and examples are either proven at their stated scope
or visibly qualified, document mechanics pass, and no contradiction with another
current authority remains hidden.

Before completion, audit every use of `accepted`, `current`, `production`, `proves`, and
equivalent authority-bearing language. Confirm that the source status and evidence level
earn the word at the point where it appears; a closing caveat does not repair an
overclaim earlier in the document.

## 7. Integrate and report

Update nearby indexes or navigation only when the new or changed document would
otherwise be undiscoverable. When the work exposes a material source defect, report it
to the caller without changing that source.

Report:

- the document created or changed and the reader task it now serves;
- the code and governing sources used to understand the subject;
- material contradictions, unknowns, or decisions surfaced;
- validation performed and its proof limits; and
- any source owner or maintainer that must act next.

The assignment is complete when the requested documentation is integrated at one clear
authority, the report distinguishes written claims from observed proof, and no required
follow-up is concealed as polished prose.

## Boundaries

Documentation explains and teaches. It does not silently establish requirements,
redesign architecture, specify unaccepted behavior, plan delivery, implement code, or
perform independent Audit. If trustworthy documentation requires one of those actions,
identify the missing authority and stop or narrow the affected claim rather than
inventing it.

A glossary documents supported language; Modeling owns unresolved domain decisions. An
architecture guide documents implemented or accepted shape; Architecture owns a new or
changed technical solution.
