---
status: accepted
date: 2026-12-10
---

# Run usage attribution, snapshot caching, and local access gating

`@foundry/usage` stays strictly stateless: it queries provider account limits and reads client history on demand, keeps nothing, and never limits, blocks, or decides anything (see `packages/usage/docs/adr/0001-usage-keeps-nothing.md`). Marbles owns the four host-side responsibilities that sit above that seam:

1. **Durable run attribution (`UsageFact`)**: Marbles records per-turn token and charge facts attributed to runs, definitions, paths, sessions, and workspaces in its own durable store (`apps/marbles/src/lib/usage/`). Client-wide history in `@foundry/usage` covers work outside Foundry and has no concept of Marbles runs.
2. **Short-lived UI snapshot caching**: Marbles holds an in-memory TTL cache with in-flight deduplication (`apps/marbles/src/workspace/provider-usage.ts`) so the dashboard and CLI do not re-query provider endpoints on every render. This keeps `@foundry/usage` free of caching while giving the host responsive reads.
3. **Explicit `usageAccess` gating**: Querying provider accounts reads local CLI credentials and on-disk transcript history. Marbles governs that access with an explicit `usageAccess` setting (`apps/marbles/src/cli/settings.ts`, enforced in `apps/marbles/src/workspace/provider-usage.ts`). Disabling `usageAccess` skips all provider usage queries—producing zero credential or history reads—clears any cached snapshots, and returns an unsupported report without throwing.
4. **No merging of live turn-stream rate-limit events**: Transient throttling or rate-limit events emitted during live agent turns are never merged into account usage snapshots. Account limits come exclusively from on-demand `@foundry/usage` queries.

## Considered Options

- **Persist account snapshots or run attribution inside `@foundry/usage`**: Rejected. Violates `packages/usage/docs/adr/0001-usage-keeps-nothing.md`, couples a portable Tool/Engine package to Marbles run identity, and creates a second, staler truth beside the provider.
- **Merge live turn-stream rate-limit headers/events into cached account snapshots**: Rejected. Turn-stream signals are noisy, scoped to a single request, and require merge rules and jitter handling across drivers, sessions, and the host cache.
- **Always read local CLI credentials and history when providers are configured**: Rejected. Users running Marbles in shared, regulated, or offline environments need a single explicit switch to prevent local credential and transcript inspection without removing their provider configuration.

## Consequences

- `@foundry/usage` stays 100% stateless and reusable across CLI, desktop, browser, and serverless hosts.
- Marbles can answer both "what did this run cost?" (from durable `UsageFact` records) and "what headroom does this account have right now?" (from cached `@foundry/usage` snapshots) without conflating the two models.
- Toggling `usageAccess` off takes effect on the next provider usage read without restarting the daemon, and list prices from the static model catalog remain available even when local account access is disabled.
