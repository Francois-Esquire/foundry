# Domain diagram patterns

Use the smallest diagram that makes one relationship, behavior, or boundary easier to
read. Label every concept with its kind. Connect concepts with domain verbs. Remove
unused fields and never add technical mechanisms.

## Concepts and relationships

```text
[<Concept>: <Kind>] --<domain verb>--> [<Concept>: <Kind>]
[<Concept>: <Kind>] --<cardinality + domain verb>--> [<Concept>: <Kind>]
```

```text
                         ┌─ <verb> ─→ [<Concept>: <Kind>]
[<Entity>: Entity] ──────┤
                         └─ <verb> ─→ [<Concept>: <Kind>]
```

## Capability

```text
[<Capability>: Capability]
  participant: [<Concept>: <Kind>]
  owner: [<Concept>: <Kind>]
  target: [<Concept>: <Kind>]
  requires: <preconditions>
  governed by: [<Rule>: Rule]
  changes: <domain change>
  produces: [<Event>: Event] | <refusal>
  leaves true: [<Invariant>: Rule]
  observed by: [<Concept>: <Kind>] as <observation>
```

## Behavior flow

```text
[<Participant>: <Kind>] --<Capability>--> [<Target>: <Kind>]
  ├─ <accepted condition> --> [<Change>] --> [<Event>: Event]
  │                                           └─ <reaction> --> [<Outcome>]
  └─ <refused condition>  --> [<Reason>] -----> [<Observation>]
```

## Domain change

```text
[<Before condition>] --<Capability> / <Event>--> [<After condition>]
```

Use named States only when the condition changes valid behavior or interpretation.

## Aggregate

```text
[<Aggregate>]
  root: [<Entity>: Entity]
  contains: [<Concept>: <Kind>], [<Concept>: <Kind>]
  protects: [<Invariant>: Rule]
  references: [<External concept>: <Kind>]
```

## Context crossing

```text
[<Upstream context>] --supplies <domain fact>--> [<Downstream context>]
                                            translation: <foreign meaning -> local meaning>
```
