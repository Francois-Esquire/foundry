---
name: requirements
description: >
  Capture and resolve clear natural-language requirements from a bounded idea, brief,
  PRD, conversation, ticket, research, media, code, or mixed evidence. Use when the need,
  intended outcome, required behavior, fixed constraints, success, or consequential
  uncertainty must be understood before conceptual or technical design. Produce
  requirements.md by default and only supporting material the work genuinely needs.
argument-hint: "[subject] [analysis-only]"
---

# Requirements

Turn intention-carrying evidence into a clear account of what is needed and why.

Requirements has two responsibilities:

- **Capture** what the evidence establishes without strengthening its authority.
- **Resolve** the ambiguity that would otherwise force later reasoning to invent a
  consequential product decision.

Resolution means sufficient clarity, not exhaustive detail. Requirements establishes
intent and obligation, then stops before formal domain modeling or technical design.

Requirements should allow a reader to understand:

- the situation and why it matters;
- who or what is affected;
- the change being sought;
- which outcomes and behavior are required;
- which constraints or obligations are fixed;
- how success will be recognized; and
- which consequential questions remain unresolved.

The artifact contains the requirements, not an account of how Requirements work was
performed.

Treat any accepted outcome, intent, fixed constraints, and authority in the supplied
corpus as governing input. If the corpus contains several outcomes, preserve their
boundaries rather than silently combining them.

## Governing question

> What must be true for this intended outcome to be satisfied, and is that intent
> resolved enough for later reasoning to proceed faithfully?

When the governing input supplies a framing question, carry it verbatim into
`requirements.md`. Requirements makes that question testable: it states what must be
true when the outcome is satisfied without changing the question.

## Inputs and boundedness

Requirements begins from one bounded intended outcome or an upstream brief that defines
it.

When the source contains several ideas, determine whether they support one outcome or
represent independent product outcomes. Preserve related concerns together. If the
source needs product-level decomposition, expose that need instead of inventing a
feature hierarchy inside Requirements.

An upstream brief may supply a guiding question, outcome, intent, context, dependencies,
what it unlocks, fixed constraints, and open decisions. Treat these as evidence for the
bounded outcome, not as a mandatory document structure.

When a draft anchor `requirements.md` already exists for the subject, expand that file in
place. Keep its framing question and governing input, replace placeholder or carried-in
brief content with resolved requirements, and do not start a second file.

## Output

Create or update `requirements.md` by default. Use the caller's location when supplied;
otherwise place it at the natural root of the bounded effort. Refine the canonical file
instead of creating a competing requirements report.

Start from [the requirements template](templates/requirements.md), then adapt its
reading order to the subject. Remove headings that add no value and add earned headings
using the language of the work.

When the caller requests analysis only, return the requirements analysis directly. Do
not create `requirements.md`.

## Writing posture

Write for the people who will use the requirements, not for the process that produced
them.

- Lead with meaning and intended outcome.
- Use natural language.
- Preserve useful concrete terminology from the source.
- Prefer paragraphs for explanation and short lists for genuine sets.
- Use tables only when repeated structure materially improves clarity.
- Keep analysis proportional to the size and consequence of the work.
- State each important idea once in its natural home.

Narrative-first does not mean prose-only or essay-like. Stable identifiers, formal
modalities, and item-level traceability are optional tools for work whose scale,
regulation, contractual status, safety risk, or downstream verification earns them.

Do not manufacture taxonomies, schemas, lifecycles, actors, ownership models, or
abstractions merely to make the document appear complete.

## Evidence

Use all accessible evidence that could materially change the requirements. Sources may
include conversation, briefs, PRDs, tickets, research, policies, code, tests, diagrams,
screenshots, audio, video, existing requirements, and runtime evidence.

Reason internally about whether a claim is:

```text
Supplied
Observed
Inferred
Decided
Unresolved
```

Expose that distinction only where confusing the categories would materially change
authority or meaning.

```text
"Policy requires..."
"The current system..."
"This suggests..."
"It remains unclear..."
```

Do not stamp every sentence with a category. Make provenance prominent only where a
reader could otherwise mistake evidence, interpretation, proposal, and decision for one
another.

Read [source analysis](references/source-analysis.md) when sources conflict, differ in
authority, or include consequential repository evidence. Read
[media evidence](references/media-evidence.md) when images, audio, or video materially
inform the requirements. Inaccessible evidence remains explicitly uninspected.

Honor source exclusions literally. An excluded path or source is unavailable for
reading, searching, comparison, metadata inspection, or inference.

## Authority

Authority controls modality. Use required language only for accepted requirements,
applicable obligations, caller-fixed constraints, or authoritative decisions.

Do not promote old designs, working hypotheses, current implementation patterns,
unapproved PRDs, plausible recommendations, or observed behavior into requirements
merely because they exist.

A supplied technical, visual, operational, policy, or business direction may still be
a valid requirement or constraint. Preserve it in context and state whether it is
fixed, preferred, observed, proposed, or open.

Technical or implementation detail carried in the evidence is observed, not automatically
binding — and this will happen often. Challenge it in a healthy way: separate the outcome it
serves from the mechanism it names, and note whether a simpler existing capability meets the
same outcome. Preserve both the detail and the challenge. Do not silently promote it to a
fixed constraint, and do not reject it out of hand.

If missing authority prevents a coherent requirement, put the matter in a visible
`Blocked` section.

When a foundational assumption changes, recheck the constraints that depended on it,
including those in accepted artifacts. Separate the required outcome from the inherited
mechanism; trace consequential constraints to their actual authority. Broad approval or
repetition across documents does not establish a specific choice independently. Compare
the inherited mechanism with the simplest existing capability that could satisfy the
outcome, and resolve only choices whose consequences still need the caller's authority.

## Resolution and elicitation

A requirement is under-resolved when later conceptual modeling would have to decide any
of these on the caller's behalf:

- who or what may act or is affected;
- which outcome is required;
- which behavior is mandatory, optional, or prohibited;
- what stated alternatives mean;
- what constitutes completion or resolution;
- which constraints and exclusions are fixed; or
- how success is recognized.

Resolve only ambiguity with that consequence. Preserve terminology and behavioral
expectations in natural language without classifying the concepts or formalizing their
states and transitions.

Distinguish a missing product decision from missing evidence. Only authority can resolve
the former. For the latter, inspect the supplied corpus and accessible code first. If a
consequential factual or experiential question remains, state the question, why its
answer could change the requirements, and what evidence is needed. Do not fill the gap
with a plausible guess or turn Requirements into open-ended research.

When tangible construction would test an experiential or feasibility assumption more
directly, state the uncertainty, hypothesis, and observation needed. Do not build the
experiment inside Requirements or treat a prior prototype choice as accepted intent.

Resolve what accessible evidence already answers. Ask only about unresolved decisions
that would materially change:

- the need or intended outcome;
- who or what is affected;
- required behavior or capability;
- constraints or obligations;
- recognizable success; or
- intentional exclusions fixed by the caller.

Do not turn elicitation into a standard questionnaire or ask for information already
established. Ask one focused question at a time in an interactive run. Explain the
consequence when it is not obvious.

Read [resolution and elicitation](references/resolution.md) when sources conflict,
several consequential decisions remain unresolved, or the caller delegates judgment.

When uncertainty remains but the caller wants a draft, produce the useful requirements
and surface consequential uncertainty instead of withholding the entire artifact.

- **Blocked.** Missing authority or intent prevents a trustworthy requirement or would
  force later reasoning to invent a consequential product decision.
- **Open questions.** Meaningful uncertainty that can safely remain unresolved without
  distorting the next stage.

## Preserve interpretation boundaries

Requirements may preserve source language without deciding its formal conceptual
model.

```text
"Providers can counter an offered rate."
```

Requirements does not need to decide whether `Provider` is a Type or Role, whether
`Counteroffer` is an Entity or Event, or whether `Rate` is a Property or Entity.
Those classifications are outside this skill.

Likewise, Requirements may preserve an authority-fixed limit:

```text
"Contract creation is not part of this release."
```

Requirements captures intentional limits. Do not invent unspoken inclusions,
exclusions, externalities, dependencies, or shared ownership to complete a boundary.

Requirements may describe required behavior in natural language. Do not force a formal
behavioral model into `requirements.md`.

## Solution neutrality

Requirements captures what is needed without independently choosing the solution.

Do not introduce services, modules, APIs, schemas, storage, queues, components,
frameworks, dependency direction, implementation order, or technical topology unless
governing evidence has already fixed them as requirements.

A fixed implementation constraint remains a requirement because it constrains the
solution:

```text
"The existing public API must remain backward compatible."
```

The internal architecture that preserves compatibility remains outside this skill.

## Success

Describe success in terms recognizable to the intended reader. It may include required
outcomes, observable behavior, quality expectations, business results, policy
compliance, operational conditions, or user experience outcomes.

Do not invent metrics where none are justified. Do not confuse implementation
completion with requirement success.

## Timing and future direction

When timing matters, distinguish naturally between what is required now, expected
later, and only a possible future direction. Do not impose a universal horizon scheme
or make speculative future work appear equally authoritative with current requirements.

## Supporting material

`requirements.md` should normally be the complete Requirements output. Add supporting
material only when it has a distinct purpose and audience that would otherwise make the
main artifact harder to read.

Possible supporting material includes source indexes, trace matrices, decision records,
regulatory mappings, and contractual forms. Do not create them by default. Preserve
useful incoming sources rather than rewriting them merely for uniformity.

## Keep the artifact pure

Do not put process administration into `requirements.md`. Exclude unless materially
relevant to the subject:

- phase status or methodology commentary;
- skill behavior, tool activity, or authoring history;
- repository search history, commit history, cache state, or plugin versions;
- handoff instructions or downstream task lists;
- implementation inventories or proposed code organization; and
- planned verification work or unperformed test disclaimers.

Current-system or technical evidence belongs only when it explains or constrains a
requirement. Link deeper evidence instead of narrating the investigation.

## Review

Read [synthesis and review](references/synthesis-and-traceability.md) before finalizing
substantive work. Review the draft as its intended reader would:

- Is the need and intended outcome clear before the detail?
- Can important requirements be traced to evidence or an explicit decision?
- Did any claim become stronger than its authority?
- Are proposals, observations, and requirements distinguishable where it matters?
- Did useful source meaning disappear?
- Did Requirements accidentally choose a conceptual model, responsibility boundary,
  behavioral model, or technical realization?
- Would later conceptual modeling have to invent an actor, required outcome, behavioral
  obligation, fixed limit, completion meaning, or success condition?
- Are consequential contradictions, Blocked items, and Open questions visible?
- Can success be recognized?
- Is every section earning its reading cost?
- Is each important idea stated once?

Do not require exhaustive classification merely to declare the document complete.

## Completion test

Requirements is sufficient when it faithfully captures the governing intent and
resolves the consequential ambiguity that would otherwise force later conceptual
modeling to invent product meaning or behavior.

Its intended reader should be able to answer:

```text
Why are we doing this?
What outcome is needed?
Who or what is affected?
What must be true?
What behavior or capability is required?
What constraints are fixed?
How will success be recognized?
What remains genuinely unresolved?
```

Requirements owns intent and obligation. It does not own the formal ontology,
responsibility boundary, behavioral model, or implementation design.
