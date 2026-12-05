# `@foundry/authorization`

Unified authorization control plane for Foundry: an authority DAG of `Grant`s, a decidable `Scope` lattice (`covers` / `narrows`), `Restriction` guardrails, persisted `InvocationClaim` consumption, and unforgeable revocable `Permit` handles.

`@foundry/authorization` knows nothing about agents, modules, workflows, or how protected work executes. Hosts and domain runtimes consume it rather than maintaining separate authorization stores.

See [`CONTEXT.md`](CONTEXT.md) for the domain glossary and [ADR-0002](../../docs/adr/0002-unified-authorization-control-plane.md) for the architectural decision.

## Entry points

| Subpath | Runtime | Role |
| --- | --- | --- |
| `@foundry/authorization` | Web-standard | `Authorization`, `Permit`, `withPermit`, `covers`, `narrows`, `matchesPrincipal`, ID helpers (`grantId`, `restrictionId`), error hierarchy, and types. |
| `@foundry/authorization/store` | Web-standard | `AuthorizationStore` port interface and query contracts. |
| `@foundry/authorization/store/memory` | Web-standard | `MemoryAuthorizationStore` for in-memory execution and tests. |
| `@foundry/authorization/store/sqlite` | Drizzle/SQLite | `SqliteAuthorizationStore` with `Turns` reentrancy protection and transaction host-durability detection. |
| `@foundry/authorization/store/tables` | Drizzle/SQLite | Shared Drizzle table definitions (`authorization_grants`, `authorization_restrictions`, `authorization_claims`, etc.). |
| `@foundry/authorization/testing` | Test helpers | Reusable conformance helpers and fixtures for store and host tests. |

## Core concepts

- **Decidable `Scope` lattice**: a `Scope` pairs an exact `action`, a target matcher (`any`, `exact`, `prefix`, `in`), algebraic `ConstraintBound` predicates (`eq`, `in`, `range`, `prefix`, `domainSuffix`, `commandPrefix`), and an optional `constraintsDigest`. `covers()` evaluates fail-closed in `"allow"` mode and conservatively in `"restrictive"` mode; `narrows()` checks `child ⊑ parent` for delegation and approval tightening.
- **`Grant` DAG & `Restriction` guardrails**: root host grants, pending approval requests, multi-approver quorums, session grants, one-shot grants, and delegated sub-grants are all `Grant` nodes linked by `parentIds`. `Restriction` records (`deny`, `require-direct-grant`) apply globally or under an ancestor grant.
- **Live revocable `Permit`s**: `authorize()` or `withPermit()` validates the request, persists an `InvocationClaim` keyed by `invocationId` (preventing double-claims across retries or concurrent processes), and returns a `Permit` carrying a `receipt` (`grantPath`) and an `AbortSignal` that aborts immediately if any grant in the path is revoked or a matching `deny` restriction is committed.
- **Host transaction binding**: `Authorization.within(store, effects)` binds a host-owned transaction view (`durability: "host"`) to the parent `Authorization` event hub via `@foundry/core/storage` `CommitEffects`, so rolled-back transactions emit nothing while committed revocations abort active permits.

## Usage

```ts
import { Authorization, withPermit } from "@foundry/authorization";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";

const authorization = new Authorization({
  store: new MemoryAuthorizationStore(),
});

await authorization.grant({
  holder: { kind: "exact", principal: { id: "reviewer", kind: "agent" } },
  requestedBy: { id: "host", kind: "system" },
  scope: {
    action: "tool.exec",
    target: { kind: "prefix", value: "git " },
  },
});

const result = await withPermit(
  authorization,
  {
    action: "tool.exec",
    principal: { id: "reviewer", kind: "agent" },
    target: "git status",
  },
  "inv-1",
  async (permit) => {
    // Pass permit.signal to abortable work
    return { aborted: permit.signal.aborted, grantPath: permit.receipt.grantPath };
  }
);
```

## Development

Run from the repository root:

```sh
bun run --cwd packages/authorization test
bun run --cwd packages/authorization typecheck
bun run --cwd packages/authorization build
```
