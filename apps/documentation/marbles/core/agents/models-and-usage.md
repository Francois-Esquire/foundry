---
title: Marbles Models & Usage
description: Check model availability with models and read subscription headroom or dollar budgets with usage to route agents dynamically.
sidebar:
  label: Models & usage
date: 2026-12-04
lastModified: 2027-01-01
---

`models` checks what the workspace's configured providers can serve right now.
`usage` reads remaining subscription allowance and dollar budgets so your
automations can switch routes before hitting a limit.

## Check model availability (`models`)

`models.available(selection)` synchronously checks the active engine's model
catalog before routing a turn:

```ts
import { agent, models, step } from "@foundry.sh/marbles";

export const reviewer = agent({ prompt: "Review README.md for clarity." });

export const review = step("review").do(async () => {
  const preferred = "codex/gpt-5.6-sol";
  const selected = models.available(preferred)
    ? reviewer.extend({ model: preferred })
    : reviewer;
  return (await selected.generate("What should change?")).text;
});
```

- Accepts bare model IDs, provider-qualified IDs (`"claude-code/sonnet"`,
  `"codex/sol"`), or explicit `{ provider, model }` objects.
- Uses local catalog state without sending a request. Call it inside steps or
  deferred `agent(() => ...)` functions (returns `false` before the engine is
  bound).

## Query subscription usage (`usage`)

Marbles automatically registers signed-in Claude Code and Codex logins at
startup under their configured provider IDs (by default `"claude-code"` and
`"codex"`):

```ts
import { usage } from "@foundry.sh/marbles";

const claude = await usage.query("claude-code");
claude.weekly?.usedPercent;       // e.g. 53
claude.weekly?.headroom.share;    // e.g. 0.47
claude.hourly?.resetsIn;          // ms until hourly window resets
claude.weekly?.exhausted;         // false
claude.consumption?.total;        // tokens used in window
```

- `usage.list()` lists registered account names; `usage.has(name)` checks one.
- `usage.query()` with no name returns snapshots for every account (accepts
  `{ since }` such as `"24h"` or `"7d"`).
- `await usage.share("claude-code", "weekly")` returns remaining headroom as a
  `0..1` fraction (supports `"hourly"`, `"weekly"`, `"monthly"`, `"custom"`;
  defaults to `"weekly"`). Returns `undefined` when unavailable and skips
  consumption history for faster reads.

## Track dollar budgets (`usage.add`, `usage.budget`)

Register a spend reader with a USD cap (or a custom `Account`), then query
remaining USD headroom with `usage.budget(name)`:

```ts
import { usage } from "@foundry.sh/marbles";

if (!usage.has("team-cap")) {
  usage.add({
    name: "team-cap",
    billing: {
      cap: 500,
      async readSpend(options) {
        const response = await fetch("https://billing.internal/ai-spend", {
          headers: { Authorization: `Bearer ${process.env.BILLING_API_TOKEN}` },
          signal: options?.signal,
        });
        if (!response.ok) return undefined;
        const data = (await response.json()) as {
          spent: number;
          startsAt: string;
          resetsAt: string;
        };
        return {
          spent: data.spent,
          startsAt: new Date(data.startsAt),
          resetsAt: new Date(data.resetsAt),
        };
      },
    },
  });
}

const budget = await usage.budget("team-cap");
// { spent, remaining, share, startsAt, resetsAt, reportedThrough? }
```

`readSpend` receives `{ signal }` (timed out automatically by the runtime) and
returns `{ spent, startsAt, resetsAt, reportedThrough? }` with `Date` bounds,
or `undefined` when spend data is unavailable. Pass a `Provider` object as
`provider` only if you want the account grouped under a custom provider
implementation.

## Route an agent by remaining allowance

Combine a deferred `agent(async (route) => ...)` with `usage.share(...)` so
the agent picks its own provider and matching skills each time a session opens:

```ts
import { agent, skills, step, usage } from "@foundry.sh/marbles";

export const reviewer = agent("reviewer", async ({ provider }) => {
  const remaining = provider ? undefined : await usage.share("claude-code");
  const chosen =
    provider ??
    (remaining !== undefined && remaining < 0.2 ? "codex" : "claude-code");
  return {
    prompt: "Review the changes in this working tree.",
    provider: chosen,
    skills: skills
      .load()
      .pick(chosen === "codex" ? "codex-review" : "claude-review"),
  };
});

export const review = step("review").do(
  async () => (await reviewer.generate("Review the uncommitted changes.")).text
);
```

Because `usage.query` queries each CLI once per call (taking a second or two
with zero token spend), read it once at the routing decision point rather than
inside a tight loop. Snapshots contain `Date` fields, so extract plain JSON
fields if returning usage data from a step.

Next: [Providers](/marbles/core/agents/providers).
