<!-- Copy beside specification.md as spec-NN-name.md. Required: header, Representative usage, Contract, Interface, Behavior, Acceptance. Omit other sections only when the contract does not earn them. Remove every instruction. -->

# Spec <NN>: <public contract>

> **Status:** <draft | blocked | accepted>
> **Specification:** [`specification.md`](specification.md)

<Explain the contract, why it needs a separate Spec, how accepted behavior and
architecture constrain it, and the key judgment that shaped it.>

## Representative usage

```text
<The caller's intent and result as the caller would express them, before any
operation table. No private coordination, storage, provider, or transport detail.>
```

## Contract

| Participant                                   | May rely on | Must provide or preserve                      |
| --------------------------------------------- | ----------- | --------------------------------------------- |
| <caller, owner, observer, or external system> | <guarantee> | <input, precondition, invariant, or response> |

## Interface

| Operation, message, or event | Input and preconditions              | Result or effect     | Refusal or error            |
| ---------------------------- | ------------------------------------ | -------------------- | --------------------------- |
| <name>                       | <semantic values and required state> | <observable outcome> | <named failure and meaning> |

## Behavior

```text
<caller>
  --<intent, call, message, or event>-->
<interface at accepted seam>
  -> <owner: behavior and state change>
  -> <result, event, refusal, or error>
```

<Add alternate traces only when they expose distinct contract behavior.>

## Contract rules

| Concern                                                                                                    | Rule                |
| ---------------------------------------------------------------------------------------------------------- | ------------------- |
| <identity, state, ordering, timing, repetition, concurrency, authority, compatibility, or visible quality> | <precise guarantee> |

## Protocol binding

<Omit unless an accepted protocol or compatibility obligation requires a concrete
binding. Define how the semantic contract maps to routes, methods, messages, fields,
statuses, acknowledgements, versions, or limits without choosing implementation tools.>

## Acceptance

| Situation                                                                  | Observable result  | Prohibited result   | Evidence needed                     |
| -------------------------------------------------------------------------- | ------------------ | ------------------- | ----------------------------------- |
| <success, refusal, failure, interruption, repetition, timing, or recovery> | <required outcome> | <forbidden outcome> | <proof through the public contract> |

## Unresolved contradictions

- <Missing or conflicting authority, the affected contract, and the decision required. Omit when none remain.>
