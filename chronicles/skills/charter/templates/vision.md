<!-- Save at docs/chronicles/vision-<subject>.md. Remove every instruction and any section the Vision does not earn. -->

# Vision: <subject>

> **Status:** <forming | committed | fulfilled | superseded>
> **Product:** [product.md](product.md)
> **Charter:** [charter.md](charter.md)

## Future state

<One or two paragraphs. Describe the world once this subject is fully realized, as a
capability statement, not a feature list. Features are consequences; this is the
destination.>

**Core belief:** _<The one conviction that makes this subject worth pursuing.>_

## Explicit, implied, extrapolated

```text
Explicit
  <stated or clearly chosen by the caller>

Implied
  <follows logically from the explicit intent>

Extrapolated
  <becomes possible if earlier capabilities succeed>
```

## Invariants

<Principles that must stay true as this subject evolves. Downstream Guardrails inherit
from here.>

```text
<invariant>
<invariant>
```

## Map

<The committed tree of Orders for this subject, in the roadmap format: `─→` progression,
`─↳` branch, one status mark per line. An Order line carries its version and chronicle.
The lines beneath an Order are the items placed into it: what that Order must enable.
A `[?]` line without a chronicle is a possible Order not yet committed.>

```text
[→] V1 <Order name>                     → <order>/
│    ├─ <item this Order must enable>
│    └─ <item>
├─→ [ ] V2 <Order name>                 → <order>-v2/
│    └─ <item>
└─↳ [?] <possible Order>
     └─ <item>
```

## Orders

<One block per committed Order on the Map, in Map order.>

### V1 — <Order name>

**North star:** _<The single question this Order answers.>_

- **Requirements:** [<order>/requirements.md](<order>/requirements.md)
- **Readiness:** <Discovery | Ready>
- **Consumes:** <earlier Order or none>
- **Unlocks:** <the next question>
- **Serves:** <people from product.md, through which surface>
- **Outcome:** <what becomes true>
- **Use case:** <who needs it and why>
- **Fixed constraints:** <or none>
- **Open decisions:** <or none>
- **Discovery:** <question and findings, when readiness is Discovery>
- **Does not:** <tempting capability that belongs to a later Order>

### V2 — <Order name>

**North star:** _<...>_

- **Requirements:** [<order>-v2/requirements.md](<order>-v2/requirements.md)
- ...

## Unplaced

<Captured but not yet placed on the Map. A sharp entry states its question, its size
in version units, and what it waits on. A fog entry names an area that cannot be
phrased yet; do not slice it into Orders. Half a version folds into an existing Order
as an item, one version becomes an Order, two to three versions become that many.>

- <capability> — <½ version | 1 version | 2–3 versions> — waits on <dependency or decision>
- Fog: <area you can tell is coming but cannot yet phrase>

## Decision record

<Kept only for decisions that shaped the Map. Qualitative criteria; no scores.>

```text
Selected
  <Order>
Because
  <closes the current gap and unlocks the next question>

Left unplaced
  <capability>
Because
  <lacks evidence, dependency, or timing>
```

## Boundary

```text
This Vision ends when:
  <the future state holds>

Outside this Vision:
  <adjacent subject or product concern that belongs elsewhere>
```
