# Provenance and impact

Use these tests when claims must be traced across artifacts or when a changed truth
may invalidate downstream work.

## Provenance ledger

For every consequential element in scope, record:

- its current location and claim;
- its origin: authoritative source, observation, inference, or decision;
- transformations or refinements between origin and current form; and
- downstream consumers or representations.

Follow citations, names, identifiers, interfaces, generated outputs, and semantic
dependencies. When a missing citation can be reconstructed, label the link inferred.
When it cannot, report the element as unprovenanced rather than inventing an origin.

## Contradiction test

Compare the same concept across its representations. Identify changed meaning,
cardinality, ownership, direction, lifecycle, constraints, and acceptance conditions.
Do not resolve a contradiction without a supplied authority or fixed point.

## Impact map

Start from the changed element and walk outward through models, decisions, interfaces,
specifications, plans, code, tests, renders, operational material, and experiences as
applicable. Record for every reached item:

- why it depends on the changed truth;
- whether it remains valid, is invalidated, is blocked, or is uncertain;
- what kind of correction would be required; and
- its dependency order relative to other corrections.

Audit and Suggest map the blast radius without amending the affected work or choosing
which side wins. Correct may propagate an explicitly authorized fixed point through
this map in dependency order, recording every amendment and leaving independent
acceptance to Re-audit.
