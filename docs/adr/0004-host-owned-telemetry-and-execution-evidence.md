---
status: accepted
date: 2026-12-16
---

# Host-Owned Telemetry, Analytics, and Execution Evidence

Foundry packages run across Node/Bun CLI hosts (`apps/marbles`), Electron (`apps/works`), browsers, and serverless runtimes. Treating observability as one "telemetry/analytics" concern pushes logging SDKs, global mutable state, and product-privacy policy into library **modules** while still missing host-level turns and durable history. Instead, we separate observability into four distinct concerns and keep persistence, projections, and outbound sinks strictly host-owned.

## 1. Four Distinct Concerns

| Concern | Owner | Role |
| --- | --- | --- |
| **Domain facts** | `packages/*` | Stateless values returned on results or emitted on normal **module** events (for example, `SessionStream.ending`, token usage, provider metadata, model route, status, and `DomainError.code`). |
| **Execution evidence** | Host durable layer | Durable, user-owned, redacted records persisted by the host (for example, Marbles `ExecutionObservation` / `RecordedUsageFact`, projected in Works as `AuditRun` / `CallRow`). |
| **Operational analytics** | Host read-side | Pure projections over durable execution evidence, queue, authorization, and task stores (spend, latency, autonomy, quality, and audit dashboards). |
| **Product telemetry and process diagnostics** | Host edge | Opt-in, consent-gated, disposable outbound **adapters** (product analytics, crash reporting, OpenTelemetry, wide-event logs) wired at the host composition root. |

## 2. Library Layer Rule (`packages/*`)

- Packages under `packages/*` must not import logging, telemetry, or product-analytics SDKs (`evlog`, OpenTelemetry SDK, PostHog, Sentry, or similar), nor AI SDK telemetry primitives (`Telemetry`, `TelemetryOptions`, `registerTelemetry` from `"ai"`).
- Packages must not hold global mutable observability state or singletons.
- Do not introduce a speculative `@foundry/telemetry` or `@foundry/analytics` package in `packages/*`.
- When a host metric requires an internal fact that cannot be observed from outside a **module** (such as per-call token usage, provider metadata, time-to-first-token, or terminal status), enrich the returned domain fact on the **module**'s **interface** (such as `SessionStream.ending`) instead of injecting a logger, telemetry sink, or `LanguageModelV4` middleware. Returning data preserves **depth**, keeps **interfaces** small and testable, and gives every host full **leverage** over how that fact is stored or emitted.

## 3. Host Ownership

Hosts (`apps/marbles`, `apps/works`, and external embedders) own the composition root and every observability concern above domain facts:

- **Capture**: Hosts capture durable, redacted execution evidence and usage facts from returned domain facts (such as `SessionStream.ending`) alongside their own run, authorization, queue, and task state, without injecting telemetry sinks or `LanguageModelV4` middleware into packages.
- **Project**: Operational metrics are derived by pure read-side projections over those durable stores rather than by scattering emit calls through package **implementations**.
- **Export**: Outbound telemetry and diagnostic **adapters** live exclusively at the host edge, stay opt-in and consent-gated, and project outbound events from already-redacted structural host records by default.

## 4. Known Deviations and Follow-Up

One pre-existing seam remains in the codebase and is tracked as an explicit exception rather than ignored:

- **`@foundry/workflows` checkpointed `telemetry` key**: `@foundry/workflows` still uses the persisted `telemetry` key name for its checkpointed execution logs (`telemetry.logs`, alongside ADR-0003's workflow note); its unused audit sink and metric counters have been removed, and renaming the persisted key is deferred to avoid breaking existing checkpoints.

## 5. Enforcement

`tests/package-tiers.test.ts` (run as part of `bun run test:boundaries` and `bun run validate`) enforces §2 with two checks:

- Forbidding logging, telemetry, and product-analytics SDK dependencies across `packages/*/package.json`.
- Forbidding AI SDK telemetry imports (`Telemetry`, `TelemetryOptions`, `registerTelemetry`) from `"ai"` in `packages/*/src` production source.

## Considered Options

- **Keep `evlog` or observability helpers inside `@foundry/models` (or `@foundry/core`)**: Rejected. It creates a shallow pass-through that leaks global mutable state and runtime dependencies across Web-standard **seams**, while still missing CLI harness turns that bypass the remote model provider **adapter**.
- **Add a shared `@foundry/telemetry` or `@foundry/analytics` abstraction package in `packages/*`**: Rejected. One **adapter** is a hypothetical **seam**, and no two cross-package **adapters** exist to justify it; introducing a shared package prematurely pulls host policy, consent, and privacy concerns back into libraries and erodes **locality**.

## Consequences

- Library **modules** under `packages/*` stay portable across Web-standard and Node/Bun runtimes, deterministic under test, and free of observability SDK dependencies.
- Hosts can add or revise operational metrics retroactively over durable execution evidence without re-instrumenting library **implementations**.
- Outbound telemetry sinks remain isolated to host edges, where consent, redaction, and **adapter** replacement stay local to each application.
