# Code architecture

Use this when the design spans multiple modules, runtimes, data owners, or external
systems. Code architecture connects local module choices into one coherent system.

## Shape the topology

Map the parts that own behavior and the seams between them:

```text
[Entry] -> [Coordinator] -> [Decision owner] -> [Effect owner]
                |                                     |
                +---------- observation <------------+
```

For each connection, name:

- the dependency direction;
- the contract owner;
- the information crossing the seam;
- synchronous, asynchronous, or computed behavior;
- failure propagation and recovery; and
- any runtime or deployment boundary.

Connection direction and dependency direction may differ. An inbound call can cross an
interface owned by the receiving module while its adapter depends inward on that
interface.

## Protect sources of truth

Give each durable fact, identity, and invariant one authoritative owner. Treat a new
one-to-one identifier, store, revision, or clock as a suspected shadow until distinct
lifecycle, consistency, or failure behavior proves it necessary.

When state crosses owners, specify:

| Concern         | Architectural question                                                |
| --------------- | --------------------------------------------------------------------- |
| Identity        | How are identities created, mapped, and retired?                      |
| Consistency     | What must be atomic, ordered, or eventually reconciled?               |
| Partial failure | Who detects incomplete work and what remains true?                    |
| Retry           | Is the operation safe to repeat, and who decides?                     |
| Observation     | How does required state become visible without duplicating authority? |

Prefer deriving views from canonical state until observed constraints earn a separate
projection, cache, index, or replicated representation.

## Choose seam shape deliberately

- **Publish** a contract from the concept owner when serving participants can conform.
- **Reshape** a controllable side when a cleaner boundary can emerge directly.
- **Translate** at an immovable external or legacy edge.
- **Imprint** one representation onto another only when its owner should govern both.

Do not let database schemas, wire formats, UI state, or vendor models become the domain
model by convenience. Where meanings differ, translate explicitly.

## Inspect architectural cycles

Distinguish useful behavioral loops from structural dependency cycles.

```text
useful loop: trigger -> decide -> observe -> trigger
code cycle:   module A -> module B -> module A
```

A behavioral loop can be intentional. A code dependency cycle usually signals mixed
ownership, a missing concept, or an interface placed on the wrong side. Break it by
clarifying ownership and dependency inversion, not by introducing a generic mediator.

## Cover cross-cutting concerns only when earned

For security, observability, performance, deployment, compatibility, or operations,
name the enforcement point and failure owner. Avoid sections whose only content is a
generic best practice. A cross-cutting mechanism belongs in the design only when it
changes ownership, interfaces, topology, or risk.
