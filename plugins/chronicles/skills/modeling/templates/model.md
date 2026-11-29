<!-- Required: header, Thesis, Ontology with Concepts and Relationships, Domain model with Behavior, Rules and invariants, Domain events, Readiness. Omit other sections only when the domain does not earn them. Remove every instruction. -->

# Model: <subject>

> **Status:** <draft | blocked | accepted>
> **Governing input:** <accepted requirements.md and evidence>

## Thesis

<One complete paragraph: define the domain and central interpretation; explain the evidence, assumptions, and consequential choices behind the model; name credible alternatives and why they fit less well; state uncertainty; end with the strongest critique of the model. Explain the rationale, not the work performed.>

## Ontology

<One complete paragraph: explain how the language was organized around the top-level Entities; why concepts were classified, separated, merged, renamed, or left shared; how relationships and context boundaries shaped those choices; and where the ontology may still be wrong.>

### Concepts

#### <Top-level Entity>

| Kind         | Concept | Definition                   | Relationship to entity             | Evidence                                       |
| ------------ | ------- | ---------------------------- | ---------------------------------- | ---------------------------------------------- |
| Entity       | <name>  | <identity and continuity>    | anchor                             | <Explicit / Observed / Implied / Hypothesized> |
| Role         | <name>  | <contextual participation>   | <played by / acts on / belongs to> | <evidence>                                     |
| Value Object | <name>  | <descriptive value>          | <defines / qualifies / measures>   | <evidence>                                     |
| Property     | <name>  | <descriptive characteristic> | <describes>                        | <evidence>                                     |
| Capability   | <name>  | <possible domain action>     | <performed by / performed on>      | <evidence>                                     |
| State        | <name>  | <meaningful condition>       | <state of>                         | <evidence>                                     |
| Event        | <name>  | <domain fact>                | <changes / records>                | <evidence>                                     |
| Rule         | <name>  | <constraint or invariant>    | <governs>                          | <evidence>                                     |

#### Shared concepts

| Kind   | Concept | Definition        | Used by                | Evidence   |
| ------ | ------- | ----------------- | ---------------------- | ---------- |
| <kind> | <name>  | <precise meaning> | <entities or contexts> | <evidence> |

### Relationships

```text
[<Concept>: <Kind>] --<domain verb>--> [<Concept>: <Kind>]
[<Concept>: <Kind>] --<cardinality + domain verb>--> [<Concept>: <Kind>]
```

### Language boundaries

| Term   | Context   | Local meaning | Translation                      |
| ------ | --------- | ------------- | -------------------------------- |
| <term> | <context> | <meaning>     | <relationship to other meanings> |

### Pruning decisions

| Source | Decision                                             | Result   | Reason          |
| ------ | ---------------------------------------------------- | -------- | --------------- |
| <term> | <merge / split / promote / demote / remove / rename> | <result> | <domain reason> |

### Open questions

- <unresolved meaning, identity, classification, or relationship>

## Domain model

<One complete paragraph: explain how the system was modeled from the ontology; why behavior, rules, and ownership sit where they do; how flows, Events, aggregates, and contexts connect; which alternatives were rejected; and where the behavioral model is weakest or incomplete.>

### Behavior

#### <Capability>

```text
participant: <Entity, Role, policy, timer, or external system>
owner: <concept that owns the behavior>
target: <concept>
requires: <preconditions>
does: <domain change>
produces: <Event, result, or refusal>
leaves true: <postconditions and invariants>
observed by: <participant and observation>
```

### Flows

```text
[<Participant>] --<Capability>--> [<Target>]
  ├─ <condition> --> [<Event>] --> [<result>]
  └─ <condition> --> [<refusal or alternate Event>] --> [<result>]
```

### Rules and invariants

```text
<Rule or Invariant>
  owned by: <Entity, Value Object, aggregate, or domain service>
  applies during: <Capabilities or changes>
  example: <valid case>
  counterexample: <refused case>
```

### Aggregates

```text
<Aggregate>
  root: <Entity>
  includes: <concepts needed to protect the invariant>
  protects: <Invariant>
  references: <related concepts outside the aggregate>
```

### Domain events

```text
[<PastTenseEvent>] --causes--> [<domain reaction>]
[<PastTenseEvent>] --observed by--> [<participant>]
```

### Context map

```text
[<Context>] --<supplies | consumes | translates | shares>--> [<Context>]
translation: <same idea expressed differently, if needed>
```

### Examples

1. <example using existing concepts, behavior, and rules>
2. <counterexample the model refuses>

### Open behavioral questions

- <unresolved behavior, rule, event, state change, or ownership question>

## Readiness

| Standard     | Score          | Why                                     |
| ------------ | -------------- | --------------------------------------- |
| <rubric row> | <Pass or Weak> | <one line; required for every Weak row> |
