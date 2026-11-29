# Composable system

A shape for one hub that owns many instances whose variants are open. Callers
hold the hub; every variant self-describes into it; what the hub returns is
typed by what was composed.

```text
hub = new System(shared).extend(source(), other(), capability())
hub.add(ref)   -> Instance & Floor(ref) & Capabilities
hub.open(id)   -> Instance & Capabilities
```

## When it applies

All three must hold. Two of three is a union or a plain module.

| Condition                                                                                 | Signal in the corpus                                                       |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| One hub owns lifecycle (create, open, cache, close) and callers only ever hold the hub    | Instances are looked up by id; two callers must share one live instance    |
| Variants are open and orthogonal; a new one should land as one file plus one registration | Sources × capabilities; a second host or a second kind is already in view  |
| Callers need to know what they got without checking                                       | Code branches on a kind flag, `instanceof`, or an `xOf(instance)` accessor |

Do not apply it to a data model, a single-implementation module, a closed
two-member enum, or any hub whose "extension" would declare nothing beyond a
name. There it is ceremony.

## Rules

1. **The hub is the origin.** Inception, discovery, and lifecycle are hub
   operations. A free function that takes the hub as an argument is the hub
   leaking; move it onto the hub or into the extension.
2. **The core knows no kinds.** The root instance owns identity and shared
   invariants only. Where bytes, records, or connections come from is a layer.
3. **Extensions self-describe.** Each declares what it claims (which stored
   record, which ref shape), how it turns a ref into a registration, and what
   it adds to an instance. Registration order is composition order.
4. **Types follow composition.** `extend` accumulates the extensions' declared
   types; `add`, `open`, and `list` return exactly what those layers add. A
   capability applied per instance is optional on the type; one applied always
   is not. No accessor functions, no casts at call sites.
5. **Manual composition stays possible.** The layers compose without the hub
   for tests and one-offs.

## Design order

1. Write the call site first: construction, one `extend`, one `add`, one
   `open`, and the capability use. Five lines, as a config author would type
   them. This is the specification the modules must satisfy.
2. Check it: one noun held by the caller; adding a variant touches its own
   file plus one `extend` argument; each return type says what the caller
   already knows.
3. Only then choose modules. Language or compiler constraints are absorbed
   inside the extension mechanism and never change the call site.

Record the call site in `architecture.md` as the representative interface
usage. Record each extension's claim, ref, and contribution in the ownership
table, one row per extension.
