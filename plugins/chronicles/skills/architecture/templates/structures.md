<!-- Copy beside architecture.md as structures.md. Always present. Keep only the sections the change table earns. -->

# Structures: <subject>

> **Status:** <draft | blocked | accepted>
> **Architecture:** [`architecture.md`](architecture.md)

<One sentence: the structural change. When nothing persisted or exchanged changes,
say so and omit everything below the change table.>

## Change table

| Table or type   | Existing/new      | Change                               | Why                                             |
| --------------- | ----------------- | ------------------------------------ | ----------------------------------------------- |
| <table or type> | <existing or new> | <extend, create, replace, or remove> | <behavior or invariant that forces this change> |

## Tables

<Name the schema idiom and the conventions the declarations follow: how JSON,
timestamps, enums, identity, and defaults are represented. Point at the existing
code that establishes the convention.>

```ts
<Complete table declarations in the workspace's schema idiom: columns, enums,
defaults, foreign keys, checks, and indexes. Existing tables appear only when a
column, constraint, or index changes, with the change visible.>
```

<State every rule the schema cannot express and where it is enforced: triggers,
application checks, or invariants a consumer must keep. Name the columns each index
serves and the read that earns it.>

## Data structures

<State how row types derive from the tables, how JSON columns are typed, and how
resolved types extend a row with the rows it references.>

### <Type>

```ts
<Type declaration as consumers see it. Include the resolved form when one exists.
Show the inferred row shape in the field table when derivation hides it.>
```

| field   | meaning                                                                           |
| ------- | --------------------------------------------------------------------------------- |
| <field> | <one meaning: identity, lifecycle, allowed values, nullability, and who moves it> |

<Repeat per type. Order by dependency: a type before the types that reference it.>

## Use cases

<Group by consumer or role. Each use case names the reads and writes it performs
against the declared shapes, the transaction or fence that protects it, and what it
never touches.>

### <Consumer>

<One line: what this consumer cares about in these shapes.>

**<Use case>.** <Reads and writes in order, the rows and columns involved, the
transaction boundary, and any fence or idempotency key.>

**<Use case>.** <...>

## Open shape questions

- <A shape decision that awaits an upstream answer, the table or type it blocks, and the decision required. Omit when none remain.>
