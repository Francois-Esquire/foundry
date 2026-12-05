---
title: Schedules
description: Schedule Marbles steps, workflows, or inline callbacks on recurring intervals and local calendar slots with overlap guarantees.
---

`schedule` triggers work on a clock, either on an interval (`.every(...)`) or
at a local calendar slot (`.at(...)`).

## Schedule a step or workflow

Pass a named step, workflow, or childless locked node with literal input, then
export the schedule:

```ts
import { feed, schedule, step } from "@foundry.sh/marbles";

export const heartbeat = step("heartbeat").do(() => {
  feed.log("Marbles is running");
  return { alive: true };
});

export const everyHalfMinute = schedule(heartbeat).every("30s");
```

With input, pass a childless locked node:

```ts
export const stagingDeploy = schedule(
  deploy({}, { env: "staging" })
).every("30m");
```

A locked tree with children cannot be passed directly to `schedule(...)`. Wrap
it in an exported `workflow("name", tree)` first.

## Calendar slots and intervals

- **Intervals (`.every(interval)`)**: positive integer followed by `s`, `m`,
  `h`, or `d` (for example `"30s"`, `"15m"`, `"6h"`, `"1d"`).
- **Calendar slots (`.at(slot)`)**: `{ hour, minute?, weekday? }` evaluated in
  the machine's local timezone. `minute` defaults to `0`, and `weekday` takes
  `"sun"` through `"sat"`, an array of weekdays, or may be omitted for daily:

```ts
export const weekdayMorning = schedule(release).at({
  hour: 9,
  minute: 30,
  weekday: ["mon", "tue", "wed", "thu", "fri"],
});
```

## Callback schedules

For lightweight scheduled logic that does not need a separate exported `step`,
pass a name (or callback directly) and attach `.do(fn)`:

```ts
import { durable, feed, schedule, workspace } from "@foundry.sh/marbles";

export const dailyCheck = schedule("daily-check")
  .at({ hour: 8 })
  .do(async () => {
    const count = await durable("count-files", async () => {
      const files = await workspace.current.files();
      return files.length;
    });
    feed.log("Workspace files:", count);
  });
```

Callback schedules run with full ambient [`run`](/marbles/core/runtime/execution),
[`feed`](/marbles/core/runtime/feed), and [`durable`](/marbles/core/runtime/durability)
support.

## Cadence and overlap guarantees

- Interval schedules measure their next due time from when the previous run
  **settles**, keep that due time across restarts, and do not backlog missed
  occurrences while the machine was asleep.
- A schedule whose run is still open (including suspended on `run.ask`) is not
  dispatched again until that run settles, and each due slot is dispatched by
  at most one engine generation.
- A manual launch (`marbles trigger <name-or-key>`) is never held back by the
  schedule's cadence lock.

## Agent-created schedules

Sandboxed agents can also create durable schedules through approved tools. They
retain ownership by agent and session, appear in the dashboard, and use
creation-time cadence. See
[Agent sessions](/marbles/reference/operations/agent-sessions#child-agents-and-automation).

Next: [Monitors](/marbles/core/triggers/monitors).
