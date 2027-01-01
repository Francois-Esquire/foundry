---
title: Marbles Configuration
description: Use defineConfig in a Marbles workspace to set concurrency pools, providers, permission profiles, default environments, and discovery.
sidebar:
  label: Configuration
date: 2026-12-04
lastModified: 2027-01-01
---

`defineConfig` configures your Marbles workspace from
`.foundry/marbles/index.ts` and sets per-file routing overrides in sibling
modules.

Exports in this pillar: `defineConfig`.

## Workspace entry (`.foundry/marbles/index.ts`)

When `.foundry/marbles/index.ts` exists, Marbles loads it first and reads its
`export default defineConfig(...)` as the workspace-wide configuration:

```ts
// .foundry/marbles/index.ts
import { defineConfig } from "@foundry.sh/marbles";
import { gateway } from "@foundry.sh/marbles/providers/gateway";
import { vercel } from "@foundry.sh/marbles/providers/vercel";

export default defineConfig({
  pools: {
    default: 4,
    review: 2,
    deploy: { limit: 1 },
  },
  providers: [vercel, gateway],
  sandbox: true,
  worktree: { base: "HEAD", cleanup: "always", ifNotGit: "skip" },
  include: ["./workflows/**/*.ts", "daily.ts"],
  exclude: ["workflows/drafts/", "workflows/skip.ts"],
});
```

## Configuration options

| Field | Scope | Purpose |
| --- | --- | --- |
| `pools` | Workspace (`index.ts`) | Map of pool name to positive integer, `Infinity`, or `{ limit }`. Default engine pool is `default: 4`. |
| `pool` | Per-file | Routes steps and workflows declared in *this* module to a named pool declared in `pools`. |
| `providers` | Workspace (`index.ts`) | Opt-in provider plugins from `@foundry.sh/marbles/providers/*` or custom `defineProvider(...)`. |
| `profile` | Workspace (`index.ts`) | Default harness permission profile for agent sessions. |
| `sandbox` | Workspace (`index.ts`) | Default sandbox policy for runs (`true`, `false`, `SandboxSpec`, `SandboxInstance`, or `box.persistent()`). `false` acts as a kill-switch (for example in CI). |
| `worktree` | Workspace (`index.ts`) | Default Git worktree policy for runs (`boolean` or `{ base?, branch?, cleanup?, ifNotGit? }`). |
| `include` | Workspace (`index.ts` only) | Glob patterns relative to `.foundry/marbles/` selecting which sibling modules load. `index.ts` itself always loads (`include: []` loads only `index.ts`). |
| `exclude` | Workspace (`index.ts` only) | Glob patterns relative to `.foundry/marbles/` skipping matching siblings (a trailing `/` skips an entire directory). |

## Concurrency pools

Every run waits in its pool for a slot. Declare pools in `index.ts`, then route
any sibling module to a pool with its own default export:

```ts
// .foundry/marbles/review.ts
import { defineConfig } from "@foundry.sh/marbles";

export default defineConfig({ pool: "review" });
```

- To route one step or workflow rather than a whole module, set
  `.config({ pool: "review" })` on it. A module's `pool` takes precedence.
- Pool limits must be positive integers or `Infinity`.
- Suspended runs (`run.ask`) release their pool slot while waiting and reclaim
  one on resume.
- If a step awaits a separately enqueued run (`await run.enqueue(...).result`),
  place the child definition in a separate pool so waiting parents cannot
  starve their children.

## Opt-in providers

Marbles detects [built-in harnesses](/marbles/core/agents/providers#built-in-providers)
once you install their prerequisites. Register API gateways (`vercel`, `gateway`)
and custom plugins explicitly with `providers`.

```ts
import { defineConfig } from "@foundry.sh/marbles";
import { gateway } from "@foundry.sh/marbles/providers/gateway";
import { vercel } from "@foundry.sh/marbles/providers/vercel";

export default defineConfig({
  providers: [vercel, gateway],
});
```

Author custom providers with `defineProvider` from
`@foundry.sh/marbles/providers`. See [Providers](/marbles/core/agents/providers).

## Module discovery rules

- Files and directories with a leading underscore (`_helpers.ts`, `_shared/`)
  are excluded from automatic discovery while staying freely importable from
  other modules.
- Declaring `include` or `exclude` outside `.foundry/marbles/index.ts` fails at
  load time so filtering always has one source of truth.
- Verify everything loads cleanly without running any step bodies by running
  `marbles list`.

Next: explore real blueprints in [Use Cases](/marbles/use-cases) or look up
exact signatures in the [API Reference](/marbles/reference/api).
