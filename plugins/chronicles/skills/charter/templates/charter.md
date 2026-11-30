<!-- Keep only useful sections. Remove every instruction. -->

# Charter: <product or initiative>

## Summary

<Explain the direction of the initiative, why the feature map has this shape, and how
the Orders together move the product toward its Destination.>

## Destination

<Describe the high-level condition this initiative aims to make true.>

## Product

[Product definition](product.md)

## Product map

<Show the product areas, nested features, and their Orders. This is the current product
structure; represent hierarchy here rather than through nested directories.>

```text
<Product>
├── <Product area>
│   ├── <Feature> -> <Order>
│   └── <Feature> -> <Order>
└── <Product area>
    └── <Feature> -> <Order>
```

## Roadmap

[Roadmap](roadmap.md)

## Order index

| Order                  | Vision                                   | North star     | Readiness            | Consumes                | Unlocks                  | Requirements                            |
| ---------------------- | ---------------------------------------- | -------------- | -------------------- | ----------------------- | ------------------------ | --------------------------------------- |
| [<Order>](#order-name) | [<subject>](vision-<subject>.md) or none | <One question> | <Discovery or Ready> | <Earlier Order or none> | <Next Order or question> | [Requirements](<order>/requirements.md) |

## Visions

- [<subject>](vision-<subject>.md). <Future state in one line.>

## Orders

<Only Orders without a Vision. An Order with a Vision is detailed there.>

### <Order name> <(Vn, when the subject has earlier Orders)>

**North star:** _<The single question this Order answers.>_

**Outcome**

<State the bounded outcome that should become true.>

**Use case**

<Describe who or what needs this outcome and why.>

**Place in the feature map**

`<Product area> -> <Feature>`

**Consumes**

- <Outcome of an earlier Order this one logically relies on, with the reason>

**Unlocks**

- <The question that becomes answerable once this Order is complete>

**Fixed constraints**

- <Constraint already established for this Order>

**Open decisions**

- <Unresolved decision that could materially change this Order>

**Requirements readiness**

`<Discovery or Ready>`

**Discovery**

- Question: <Consequential evidence question that must be answered>
- Findings: <Link each accepted finding when available>

**Requirements**

[<Order name> requirements](<order>/requirements.md)

## Major decisions

- <Accepted direction and the Destination or Orders it affects>

## Major unknowns

- <Unknown, why it matters, and what it affects>
