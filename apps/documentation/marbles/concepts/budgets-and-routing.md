---
title: Marbles Budgets & Routing
description: Route workflows across models and subscriptions by quota, time windows, and reported spend while keeping costs visible automatically.
sidebar:
  label: Budgets and routing
date: 2026-12-04
lastModified: 2027-01-01
---

Once automations run in the background, token economics stops being an
afterthought. A poorly routed watcher can burn through your weekly Claude
subscription by Tuesday afternoon, or pay flagship rates to classify three-line
issue titles.

Marbles treats quota, reported spend, and live token totals as ordinary data
you can read in TypeScript and inspect in the dashboard.

## Match model tier to the job with `extend()`

Start simple: keep one agent definition and route lighter steps (triage,
summaries, docs checks) to a faster or cheaper model with `extend()`:

```ts
import { agent, step } from "@foundry.sh/marbles";

export const reviewer = agent({
  name: "reviewer",
  prompt: "Review the diff without editing files.",
});

export const quickCheck = step("quick-check").do(async () => {
  const light = reviewer.extend({ model: "claude-code/sonnet" });
  return (await light.generate("Check README.md for broken commands.")).text;
});
```

Because `extend()` preserves the agent's ID, approved tool grants carry over
between models.

## Spill over between providers automatically

If you pay for more than one coding CLI (for example Claude Code and Codex),
use a deferred `agent(name, fn)` to read live headroom whenever a session
opens and fail over across vendors. Cross-provider routing is meant for
switching between separate vendors you subscribe to — never rotate multiple
subscription accounts of the same vendor to circumvent plan limits. You are
responsible for following each provider's terms of service.

```ts
import { agent, models, usage } from "@foundry.sh/marbles";

export const smartReviewer = agent("smart-reviewer", async ({ provider }) => {
  if (provider) {
    return { prompt: "Review the diff without editing files.", provider };
  }
  const claudeLeft = await usage.share("claude-code", "weekly");
  const chosen =
    claudeLeft !== undefined &&
    claudeLeft < 0.2 &&
    models.available({ provider: "codex" })
      ? "codex"
      : "claude-code";
  return {
    prompt: "Review the diff without editing files.",
    provider: chosen,
  };
});
```

`usage.share("claude-code", "weekly")` queries your signed-in Claude Code
account (registered under its configured provider ID; check names with
`usage.list()`) without spending tokens and returns remaining headroom from `0`
to `1`. When headroom drops below 20% and Codex is configured
(`models.available({ provider: "codex" })`), new sessions spill over to Codex
automatically.

You can also check reset windows with `await usage.query("claude-code")`
(`hourly?.resetsIn`, `weekly?.resetsIn`, `exhausted`) and schedule heavy sweeps
for off-peak slots such as `schedule(audit).at({ weekday: "sun", hour: 20 })`.

## Check remaining budget before starting work

For API-billed providers or shared company accounts, register a spend reader
with a USD cap and check remaining balance before launching expensive work:

```ts
import { bail, step, usage } from "@foundry.sh/marbles";

export const budgetGuard = step("budget-guard").do(async () => {
  const token = process.env.BILLING_API_TOKEN;
  if (!usage.has("team-cap")) {
    if (!token) {
      return { remaining: null };
    }
    usage.add({
      name: "team-cap",
      billing: {
        cap: 500,
        async readSpend(options) {
          const response = await fetch("https://billing.internal/ai-spend", {
            headers: { Authorization: `Bearer ${token}` },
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
  if (budget && budget.share < 0.1) {
    return bail({ reason: "monthly-budget-low", remaining: budget.remaining });
  }
  return { remaining: budget?.remaining ?? null };
});
```

This is a pre-flight check against reported spend, not a hard cross-run
spending reservation. Provider billing reports can lag behind live calls, and
`usage.budget(...)` returns `undefined` when a reading is unavailable. If your
policy should stop on an unknown reading, bail when `!budget` as well. Notice
that `usage.add` runs inside the step body rather than at module top level so
`marbles list` never touches credentials or mutates runtime state.

## Keep spend visible automatically

Marbles tracks usage automatically in two places:

- **In the dashboard.** Press `u` on the Dashboard view (`Shift+D`) to inspect
  per-workflow and per-agent spend, token counts, and invocation rankings.
  Press `Shift+U` to open Usage, then `Tab` through Cost drivers, Run spend,
  and Project mix to Provider accounts & limits for live subscription limits
  and model list prices.
  See [Dashboard / Economics & usage](/marbles/dashboard/economics).
- **Inside your workflows.** Read `workflow.stats` or `run.stats` from any step
  (`{ sessions, agents, turns, tokens, costUsd?, durationMs }`) and include the
  summary in your `feed.post` reports:

```ts
import { feed, step, workflow } from "@foundry.sh/marbles";

export const summarizeRun = step("summarize-run").do(async () => {
  const { turns, tokens, costUsd } = workflow.stats;
  await feed.post({
    caption: `Completed in ${turns} turns (${tokens.total} tokens${
      costUsd === undefined ? "" : `, $${costUsd.toFixed(2)}`
    }).`,
    title: "Nightly audit finished",
  });
});
```

See [Models and usage](/marbles/core/agents/models-and-usage) and
[Providers](/marbles/core/agents/providers) for full options.

Next: [Durability](/marbles/concepts/durability).
