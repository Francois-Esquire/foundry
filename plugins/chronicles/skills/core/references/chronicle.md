# Chronicle rules

Apply these when creating or updating an effort's `chronicles.md`.

## What it owns

`chronicles.md` owns continuity, not phase substance:

- the current effort snapshot and active phase;
- what each phase was asked to establish;
- the concise outcome, scope, and relevant future direction established by each phase;
- major decisions that changed direction across phases, linked to their owning record;
- actual verification, testing, review, or observed evidence at its honest proof scope;
- issues whose consequence crosses phase boundaries; and
- the current handoff, including what is fixed, what the next phase is asked to decide,
  blockers, and evidence limits.

The Chronicle is a compact control surface, not a second narrative of the work. Prefer
short paragraphs for the current situation and bullets for decisions, blockers,
evidence, and handoff items that readers need to scan.

## Authority

The subject artifacts remain authoritative for their own contents. `requirements.md`
owns intent and constraints for its bounded subject; `charter.md` owns initiative
direction and Orders when Charter was needed; `model.md` owns the domain ontology and
behavioral expectations; `architecture.md` owns the code architecture and technical
solution and `structures.md` owns its tables, types, and use cases;
`specification.md` owns the contract index and its numbered Specs; `plan.md`
plus Step files own Planning. The Chronicle summarizes and links them; it does not
amend them by paraphrase. When the summary and an owning artifact disagree, preserve
the discrepancy and correct the owning capability or phase before refreshing the
Chronicle.

When an accepted upstream artifact changes so that a downstream artifact no longer
governs, the downstream artifact is rewritten by its owning phase under the new input.
It is not marked superseded and left in place. The Chronicle records the pivot as a
milestone and the affected phases in the handoff.

`research.md` and `prototype.md` preserve discovery evidence. They inform the artifact
that owns the interrupted decision but do not amend it by implication.

## When it changes

At phase intake, Core reads `chronicles.md`, assembles a semantic input corpus, and gives
the phase only its mandate and relevant sources. At completion, Core receives the
phase's own artifacts and reported issues, then updates the current snapshot, decisions,
proof limits, issues, and next handoff.

Bounded subphases update the current snapshot when they materially change cross-phase
understanding; they do not earn a milestone merely because another document was edited.
During Implementation, the current snapshot may identify the active Step and review
gate, but established outcomes and evidence remain limited to externally accepted work.
Record accepted Step outcomes that materially change current state or proof posture,
and each accepted Step's unlock (now known, still unknown) as the next handoff's
opening condition; not every Task, command, commit, or routine review exchange.

Supporting skills do not update `chronicles.md` merely because they researched,
prototyped, rendered, audited, or documented something. The owning phase records an
accepted cross-phase consequence. Audit or Documentation may update it only during an
explicitly authorized correction whose fixed point changes the Chronicle itself.

## Curation

- edit the current snapshot in place;
- add one short milestone only for a meaningful phase transition, changed understanding,
  accepted direction, or proof event;
- link detailed decisions, evidence, and artifacts instead of duplicating them;
- record only observed proof as evidence; required evidence remains in Specification
  and planned checks remain in Planning;
- exclude raw transcripts, command logs, complete test output, per-file activity,
  routine local decisions, and local open questions already visible in their owning
  artifact;
- exclude skill versions, cache locations, tool or agent activity, document rewrite or
  rendering history, and commentary about how a phase artifact was produced;
- never create a milestone for onboarding an effort, adopting a template, rewriting an
  artifact, or changing a skill unless that event also changed accepted subject matter;
  and
- do not inventory work that was not performed. Record an evidence limit only when it
  constrains a current readiness or proof claim.

Apply a subject-matter test to every entry: would this still matter if a different tool,
skill, or author had produced the artifacts? If not, remove it. Link to the owning phase
artifact instead of paraphrasing its requirements, architecture, specification, or plan.
