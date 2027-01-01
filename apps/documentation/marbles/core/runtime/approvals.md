---
title: Marbles Approvals & Questions
description: Pause a Marbles run durably with run.ask.approval and run.ask.question, park state on disk, and wait for human input in the Feed.
sidebar:
  label: Approvals & questions
date: 2026-12-04
lastModified: 2027-01-01
---

`run.ask` lets any step pause execution, park its state on disk, and wait for a
person to respond in the dashboard Feed.

## Approvals (`run.ask.approval`)

Ask a yes/no decision with optional markdown context and a note from the
reviewer:

```ts
import { run, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const approveRelease = step("approve-release")
  .input(z.object({ summary: z.string() }))
  .do(async ({ summary }) => {
    const decision = await run.ask.approval({
      title: "Publish this release?",
      body: summary,
    });
    return decision; // { approved: boolean; note?: string }
  });
```

An approval suspends the **entire run** until someone approves or rejects it in
the dashboard.

## Questions (`run.ask.question`)

Ask for a choice or free-form text answer:

```ts
const region = await run.ask.question({
  title: "Which region should receive the canary?",
  choices: ["us-east", "eu-west"],
});
```

`run.ask.question(...)` returns the answered `string`. Unlike an approval, a
question suspends only its own step while parallel siblings continue running.

## Suspension, replay, and step boundaries

While waiting, the run's status is `suspended`:

- It releases its concurrency pool slot until answered.
- It survives quitting the TUI, `marbles stop`, crashes, and module hot reloads.
  The next engine generation adopts it automatically.
- Only the dashboard answers prompts. `marbles trigger` leaves the run
  suspended until answered in `marbles`.

When the answer arrives, Marbles **replays** the step body from the top and
returns the recorded answer at the same `run.ask.*` call.

**Best practice:** put `run.ask.approval` at the start of its own step, with
the analysis in a preceding child step and the side effect (such as pushing a
branch or deploying) in a following step or after the final `run.ask`. That
guarantees nothing expensive or non-repeatable runs twice during replay. See
[Durability](/marbles/concepts/durability#replay-is-different-from-retry).

Next: [Durable & bail](/marbles/core/runtime/durability).
