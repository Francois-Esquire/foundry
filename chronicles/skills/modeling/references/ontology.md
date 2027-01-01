# Ontology

Ontology defines the domain's language before the model explains its behavior.

It answers four questions:

```text
What is this called?
What does it mean?
What kind of concept is it?
How does it relate to the other concepts?
```

## Concept kinds

Do not default to Entity. Classify each concept by what matters in the domain.

- **Entity.** Identity distinguishes one instance from another and remains meaningful
  when its attributes change.
- **Value Object.** Its attributes define it. Equal values are interchangeable. Prefer
  this when identity does not matter.
- **Type.** A criterion classifies something as a kind.
- **Role.** An Entity or Type plays a part in a specific context.
- **Property.** A value describes another concept and has no separate meaning.
- **Relation.** A named connection gives two concepts meaning together.
- **Capability.** A participant can perform a domain action.
- **Event.** A past-tense fact records something the domain cares about.
- **State.** A condition changes allowed behavior or interpretation.
- **Rule.** A condition limits valid meaning or behavior.
- **Invariant.** A rule must hold through every valid change.
- **Representation.** A screen, record, message, schema, or document expresses a domain
  concept but is not the concept itself.

Participant is not another identity kind. An Entity, Role, policy, timer, or external
system participates in behavior.

## Method

### 1. Collect candidate language

Read the requirements, examples, code, tests, and existing models. Pull terms from
nouns, verbs, rules, events, states, and relationships.

Treat source names as evidence. A class, table, endpoint, component, or document heading
does not earn a place in the ontology by existing.

### 2. Classify each concept

Ask the narrowest useful question:

```text
Does identity matter across change?          Entity
Is it defined only by its values?            Value Object
Does it classify another concept?            Type
Is it a part played in context?              Role
Does it only describe another concept?       Property
Does it connect concepts?                    Relation
Can a participant do it?                     Capability
Did it happen?                               Event
Does it change allowed behavior?             State
Does it limit valid meaning or behavior?     Rule or Invariant
Does it only express another concept?        Representation
```

For each Entity, state what makes it the same thing and what distinguishes two
instances. If neither answer matters, reclassify it.

For each Value Object, state the values that define equality. Do not invent identity
for measurements, amounts, ranges, addresses, labels, or other interchangeable values.

### 3. Define the language

Give each term one meaning within a language boundary. Use the words domain experts use
when they are precise. Rename vague technical terms such as `Manager`, `Processor`,
`Record`, or `Data`.

The same word may have different meanings in different parts of the domain. Keep those
definitions separate. Do not force one global meaning.

### 4. Connect the concepts

Use named relationships:

```text
[Provider: Entity] --plays--> [Applicant: Role]
[Applicant: Role] --submits--> [Application: Entity]
[Application: Entity] --targets exactly one--> [JobPost: Entity]
```

Use behavior as a check, not as the main result of this pass:

```text
[Applicant: Role] --performs--> [SubmitApplication: Capability]
[SubmitApplication: Capability] --produces--> [ApplicationSubmitted: Event]
```

If a behavior needs an unnamed concept, add and classify it. If a named concept never
affects meaning, behavior, a rule, or a relationship, remove it.

### 5. Prune

Repeat this pass while the model changes:

- Merge aliases and duplicate meanings.
- Split overloaded terms.
- Promote hidden concepts.
- Demote false Entities to Value Objects, Roles, Properties, Relations, Capabilities,
  Events, or States.
- Remove UI and implementation terms.
- Remove concepts that explain nothing.

Record only consequential decisions. Stop when another pass produces no change.

### 6. Check the ontology

Look for:

- Entities without meaningful identity.
- Values modeled as Entities.
- Roles mistaken for people or organizations.
- Capabilities, Events, and States used interchangeably.
- Generic relationships such as `has` hiding a domain verb.
- One term carrying conflicting meanings.
- Two terms carrying the same meaning.
- Technical representations treated as domain concepts.
- Rules with no owner or affected concept.

Keep unresolved interpretations visible. Mark important conclusions as `Explicit`,
`Observed`, `Implied`, or `Hypothesized`.
