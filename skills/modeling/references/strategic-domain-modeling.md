# Strategic domain modeling

Apply this filter after the ontology and before deep behavioral modeling. Its job is to
prevent one universal model from flattening real differences in meaning, truth, rules,
or behavior.

Use a few concrete behaviors to test the conceptual divisions. Do not deepen every flow
or choose aggregates here. The filter may support the ontology or expose uncertainty;
it does not automatically correct it.

Do not infer boundaries from repositories, services, schemas, teams, or screens. Those
may supply evidence, but a domain boundary requires a difference in language, rules,
ownership, or change.

## Ubiquitous language

Within one context, use one term for one meaning. Carry that language through concepts,
behavior, examples, rules, and Events.

- Split a term when its identity, rules, or meaning changes by context.
- Treat naming difficulty as evidence that several concepts were fused.
- Mark coined language as uncertain until domain evidence accepts it.
- Reject technical names that conceal a domain distinction.
- Allow the same word in different contexts when each local meaning is precise.

A glossary is insufficient. Language becomes ubiquitous only when the rest of the
model behaves according to it.

## Subdomains and bounded contexts

Keep the problem and its models distinct:

| Concept         | Meaning                                                             |
| --------------- | ------------------------------------------------------------------- |
| Subdomain       | A coherent part of the domain problem and its capabilities.         |
| Bounded context | The boundary within which one language and model remain consistent. |

One subdomain may need several contexts. One context may support closely related
subdomains. Do not force a one-to-one map.

Evidence for a context boundary includes:

- the same term has different identity or rules;
- different authorities own truth;
- concepts change for different reasons;
- one region needs detail that another must ignore;
- invariants hold locally but not across the proposed whole; or
- translation is required before a fact makes sense to another region.

A boundary is weak when its only evidence is organizational or technical structure.

## Context map

Map only contexts that exchange domain meaning. Name what crosses each border, whose
language defines it, and what translation protects the receiving model.

```text
[Upstream context] --supplies <domain fact>--> [Downstream context]
                                            translation: <foreign meaning -> local meaning>
```

Use the relationship that matches the actual dependency:

| Relationship            | Meaning                                                                        |
| ----------------------- | ------------------------------------------------------------------------------ |
| Partnership             | Both contexts coordinate change because neither can proceed independently.     |
| Upstream and downstream | One context defines facts or policy consumed by another.                       |
| Conformist              | The downstream deliberately accepts the upstream language without translation. |
| Translation boundary    | The receiving context converts foreign concepts into its own language.         |
| Shared kernel           | Both contexts jointly own a small, explicit set of concepts.                   |
| Separate ways           | The contexts deliberately share no model or integration.                       |

An unnamed relationship hides coupling. A shared kernel with no explicit contents is
an accidental universal model.

## Domain distillation

Modeling depth should follow domain value, not conceptual novelty.

| Classification | Test                                                                         | Modeling posture                                          |
| -------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------- |
| Core           | Distinctive judgment or capability creates the domain's advantage.           | Refine deeply; protect its language and rules.            |
| Supporting     | Necessary domain-specific work enables the core but does not distinguish it. | Model enough to make its obligations and borders precise. |
| Generic        | A well-understood concern contributes no distinctive domain knowledge.       | Keep the contract clear; avoid inventing a deep interior. |

For each proposed Core Domain, state:

```text
value: <distinctive result>
judgment: <knowledge or decision this domain uniquely owns>
loss if generic: <what the domain could no longer do well>
```

If the loss cannot be stated, the region is probably supporting or generic. Revisit the
classification when the domain changes.
