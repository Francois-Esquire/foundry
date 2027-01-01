---
name: modeling
description: >
  Build a technology-neutral domain model from requirements, prose, existing models,
  examples, code, tests, or observed behavior. Use when work needs domain language,
  concept classification, relationships, behavior, rules, events, aggregates, or
  context boundaries.
argument-hint: "[subject]"
---

# Modeling

Turn an idea or any useful evidence into the current domain understanding:

```text
Ontology -> domain-driven design filter -> behavioral deepening -> coherence review
```

The finished model presents the Thesis first, then Ontology and the Domain model. That
document order is not the reasoning order.

## Workflow

### 1. Read the evidence

Take requirements, prose, examples, existing models, code, tests, schemas, callers, or
observed behavior. Separate intended behavior from implemented behavior. Keep conflicts
visible.

Identify the domain being discussed and the questions the model must answer. Do not
force conclusions the evidence does not support.

### 2. Build the ontology

Read [ontology](references/ontology.md). Define the language, classify the concepts,
map their relationships, separate meanings that change by context, and prune until
another pass makes no change.

Use known behavior as evidence, not as authority. Do not shape the ontology around a
convenient workflow or let existing behavior preserve weak concepts.

A new concept or a reclassification is added complexity; before introducing one, weigh it
against reusing an existing concept, and keep it only when the domain — not convenience —
earns it.

### 3. Apply the domain-driven design filter

Read [strategic domain modeling](references/strategic-domain-modeling.md). Test the
ontology through ubiquitous language, subdomains, bounded contexts, ownership,
translation, and domain importance. Use a few concrete behaviors to reveal differences
in meaning and rules without deepening the behavioral model yet.

The filter may confirm the ontology, expose a contradiction, or show that the evidence
supports several interpretations. It does not automatically rewrite the ontology.
Keep uncertainty visible. Do not choose aggregates before behavior and invariants earn
them. Classify Core, Supporting, and Generic domains only when that distinction matters.

### 4. Deepen the behavior

Read [domain behavior](references/behavior-first-discovery.md). Start with concrete
examples. Model what participants do, which concept owns the behavior, which rules
apply, what changes, which domain Events occur, and what participants can observe.

- Put behavior on the Entity or Value Object that owns the rule.
- Use a domain service only when no single concept owns the operation.
- Name Capabilities and Events with domain language. Events state facts in past tense.
- Give every invariant an owner.
- Group concepts into an aggregate only when they must change together to protect an
  invariant. Keep the aggregate small.
- Keep different meanings in separate contexts. Record translations instead of forcing
  one shared model.
- Treat external schemas and technical models as foreign language.

Model refusals, alternate outcomes, state changes, timing, and recovery only when they
change a rule or observable result.

### 5. Review coherence

Check the ontology, DDD framing, and behavioral model together. Look for behavior that
depends on an undefined concept, boundaries that exist only for convenience, terms that
change meaning silently, and invariants with no defensible owner.

Do not let behavior reinforce a weak ontology. Do not treat ontology as immune to new
evidence. When the parts conflict, preserve the contradiction until the evidence
supports a change. Revisit only the affected reasoning, then apply the model rubric.

### 6. Form the thesis

Explain the domain, the model's central interpretation, the choices that shaped it,
credible alternatives, unresolved uncertainty, and the strongest critique of the
result. Give the reader the full rationale without narrating the work.

### 7. Shape `model.md`

Create or update `model.md` by default. Use [the model template](templates/model.md).
Use prose only for the Thesis, Ontology rationale, and Domain model rationale. Make
those three paragraphs complete and self-critical. Use tables, maps, and compact
records everywhere else. Use [domain diagram patterns](templates/domain-diagrams.md)
when a chart makes the model easier to read. Keep only the sections and diagrams the
domain earns, never fewer than the template marks required. Close with the Readiness
table: score every rubric row and explain each Weak row in one line.

## Structure

The Thesis explains the interpretation. Ontology defines the language. Domain model
uses that language to model behavior, rules, Events, aggregates, and context
relationships. The template owns the document shape; this file owns the workflow.

## Model rubric

Score each row `Pass`, `Weak`, or `Missing`. The model is ready only when every row
passes or the unresolved weakness is explicit in the model.

| Standard              | Passes when                                                                                    |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| Evidence              | Important claims distinguish what is known, observed, inferred, and uncertain.                 |
| Ontology              | Concepts have precise meanings, justified classifications, and necessary relationships.        |
| Pruning               | Aliases, duplicates, overloaded terms, and false Entities have been challenged.                |
| Language              | Each context uses one stable meaning for each term.                                            |
| Boundaries            | Contexts follow real differences in meaning, rules, ownership, or change.                      |
| Translation           | Every meaningful context crossing states what changes language and what remains true.          |
| Behavior              | Important attempts connect preconditions, rules, changes, Events, and observations.            |
| Ownership             | Every behavior and invariant has one defensible conceptual owner.                              |
| Alternatives          | Consequential refusals, competing attempts, and temporal conditions have defined outcomes.     |
| Aggregates            | Each aggregate exists to protect a named invariant and contains no unrelated concepts.         |
| Technology neutrality | The model does not depend on APIs, storage, queues, UI, services, or code structure.           |
| Coherence             | Ontology, contexts, behavior, and examples agree or expose the exact unresolved contradiction. |
| Economy               | Every concept, boundary, behavior, and rule earns its place in the model.                      |
