---
status: accepted
date: 2026-12-10
---

# Run usage attribution, snapshot holds, and local access gating

`@foundry/usage` stays strictly stateless: it queries provider account limits and reads client history on demand, keeps nothing, and never limits, blocks, or decides anything (see `packages/usage/docs/adr/0001-usage-keeps-nothing.md`). Marbles owns the four host-side responsibilities that sit above that seam:

1. **Durable run attribution (`UsageFact`)**: Marbles records per-turn token and charge facts attributed to runs, definitions, paths, sessions, and workspaces in its own durable store (`apps/marbles/src/lib/usage/`). Client-wide history in `@foundry/usage` covers work outside Foundry and has no concept of Marbles runs.
2. **Short-lived UI snapshot holds**: Marbles holds the most recent provider usage report in memory for a short TTL with in-flight deduplication (`apps/marbles/src/workspace/provider-usage.ts`) so the dashboard and CLI do not re-query provider endpoints on every render. This keeps `@foundry/usage` free of storage while giving the host responsive reads.
3. **Explicit `usageAccess` gating**: Querying provider accounts reads local CLI credentials and on-disk transcript history. Marbles governs that access with an explicit `usageAccess` setting (`apps/marbles/src/cli/settings.ts`), enforced at both the host's shared `Usage` seam (`apps/marbles/src/create.ts`, covering authoring `usage.query`/`budget`/`share`) and the provider usage reader (`apps/marbles/src/workspace/provider-usage.ts`). Disabling `usageAccess`—or failing to read/validate the settings file—fails closed, skips all provider usage queries with zero credential or history reads, aborts and clears any in-flight or held snapshots, and returns an unsupported report without throwing.
4. **No merging of live turn-stream throttling events**: Transient throttling signals emitted during live agent turns are never merged into account usage snapshots. Account limits come exclusively from on-demand `@foundry/usage` queries.

## Considered Options

- **Persist account snapshots or run attribution inside `@foundry/usage`**: Rejected. Violates `packages/usage/docs/adr/0001-usage-keeps-nothing.md`, couples a portable Tool/Engine package to Marbles run identity, and creates a second, staler truth beside the provider.
- **Merge live turn-stream throttling headers/events into held account snapshots**: Rejected. Turn-stream signals are noisy, scoped to a single request, and require merge rules and jitter handling across drivers, sessions, and the host.
- **Always read local CLI credentials and history when providers are configured**: Rejected. Users running Marbles in shared, regulated, or offline environments need a single explicit switch to prevent local credential and transcript inspection without removing their provider configuration.

## Consequences

- `@foundry/usage`'s portable `.` root stays 100% stateless and Web-standard across CLI, desktop, browser, and serverless hosts, while Node/Bun provider adapters remain opt-in under `./providers/*`.
- Marbles can answer both "what did this run cost?" (from durable `UsageFact` records) and "what headroom does this account have right now?" (from `@foundry/usage` snapshots) without conflating the two models.
- Toggling `usageAccess` off takes effect immediately on both dashboard and authoring usage reads without restarting the daemon, and list prices from the static model catalog remain available even when local account access is disabled.
