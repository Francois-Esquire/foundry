# Domain behavior

Deepen the domain in motion after its concepts and conceptual boundaries are clear
enough to support behavior. Behavior pressures those choices through action, refusal,
change, and consequence. Pressure is evidence, not an automatic correction.

Do not begin with a catalog of verbs. Begin with consequential examples. A behavior
belongs in the model when it changes domain meaning, threatens a rule, produces a fact
the domain cares about, or gives a participant something meaningful to observe.

## Behavioral grammar

Use these elements only when evidence earns them:

| Element       | Question                                             |
| ------------- | ---------------------------------------------------- |
| Participant   | Who or what initiates, decides, reacts, or observes? |
| Capability    | What can the participant attempt?                    |
| Target        | What concept receives or owns the change?            |
| Preconditions | What must already be true?                           |
| Rule          | What permits, constrains, or refuses the attempt?    |
| Change        | What becomes meaningfully different?                 |
| Event         | What domain fact occurred?                           |
| Observation   | Who can know what, and when?                         |

State matters only when it changes available behavior, interpretation, or a rule. Time
matters only when delay, order, expiry, or repetition changes the outcome.

## Discovery loop

### 1. Walk concrete examples

Choose examples that force the model to make a decision. Include an expected outcome
and the most consequential refusal or alternate outcome. Avoid exhaustive scenario
lists.

```text
[Participant] --attempts Capability--> [Target]
  requires: <preconditions>
  governed by: <rules>
  changes: <domain change>
  produces: <Event or refusal>
  observed by: <participant at meaningful moment>
```

### 2. Trace causality

Connect causes to consequences. Do not treat a sequence of screens, requests, jobs, or
database writes as domain behavior.

```text
[Trigger] -> [Capability] -> [Decision]
                              | accepted -> [Change] -> [Event] -> [Reaction]
                              | refused  -> [Reason] -> [Observation]
```

A reaction may reveal another capability, rule, participant, or context. Keep tracing
only while the consequence remains meaningful to the domain.

### 3. Assign ownership

Place behavior on the concept that owns the rule being protected. Use a domain service
only when the operation expresses a domain rule but no single Entity or Value Object
owns it. An actor who initiates behavior does not automatically own it.

For each rule, identify the behavior that could violate it. A rule with no pressure may
be a definition rather than an invariant. An invariant with no owner is unfinished.

### 4. Challenge the model

Test only conditions that could change meaning or responsibility:

- refusal and invalid attempts;
- repetition and competing attempts;
- ordering, deadlines, and expiry;
- interruption and partial progress;
- recovery and irreversible outcomes; and
- differences between intended and observed behavior.

Do not invent distributed-systems failure, retry policy, or technical recovery. Record
the domain consequence and who may act next.

### 5. Expose contradictions

Do not bend behavior around weak concepts or revise concepts merely to simplify a flow.
Record a contradiction when an example exposes:

- an action with no owner;
- a participant represented as a permanent identity when it is only a Role;
- one term carrying different rules in different contexts;
- a supposed Entity whose identity never matters;
- an Event treated as an Entity; or
- a rule that requires a missing Value Object, relation, or boundary.

Resolve a contradiction only when the evidence supports the change. Then repeat the
affected examples. Stop when the same concepts, relationships, contexts, behaviors, and
rules explain every accepted example without invention.
