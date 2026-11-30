# Suggestions and corrections

Use this guide only after an Audit pass has established evidenced findings.

## Suggest

`suggestions.md` explores remedies without treating them as decisions. For each
suggestion, record:

- a stable suggestion identifier and the finding IDs it addresses;
- the proposed remedy and the mechanism by which it resolves the finding;
- affected responsibilities, interfaces, artifacts, code, tests, or experiences;
- tradeoffs, risks, alternatives, and likely blast radius;
- decisions or authority required before it may proceed; and
- the evidence that would demonstrate success.

Offer multiple remedies only when they represent meaningfully different choices.
Do not pad the document with cosmetic alternatives. A suggestion remains
non-authoritative even when it is strongly recommended.

## Enter Correct

Correct begins only when the caller identifies what is authorized to change and what
remains fixed. Resolve:

- the accepted finding or suggestion IDs;
- the fixed point that wins when representations disagree;
- the exact correction boundary;
- the affected materials and dependency order; and
- the proof and independent Re-audit required afterward.

If the fixed point is missing, the proposed remedy contradicts accepted authority,
or the blast radius exceeds the authorization, stop with the blocking decision. Do
not choose what wins.

## Apply the correction

Walk affected material in dependency order. Preserve the governing intent and amend
only what the accepted correction invalidated.

For local code hardening, changes may simplify, deduplicate against canonical
helpers, tighten types or boundaries, and remove dead or tangled code while
preserving accepted behavior, ownership, interfaces, and architecture.

For cross-artifact amendments, update each dependent representation so it agrees
with the fixed point. Preserve superseded decisions and meaningful history rather
than editing away the fact that the correction occurred. Do not use correction as a
hidden redesign or requirements rewrite.

Run the correction's direct proof and the affected reach checks. A blocked check
remains blocked in the record.

## Record `corrections.md`

Record:

- authorization, fixed point, and accepted IDs;
- the impact map and correction boundary;
- each applied change with before and after pointers;
- what was left unchanged deliberately;
- validation performed and its evidence;
- unresolved, blocked, or escalated consequences; and
- the exact Re-audit scope.

`corrections.md` records applied work; it is not a speculative correction plan. The
agent that performed Correct cannot independently accept its own changes.
