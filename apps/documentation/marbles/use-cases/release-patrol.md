---
title: Release patrol
description: Poll upstream releases with an HTTP monitor, route changelog assessment across agents by remaining usage quota, and file upgrade tasks.
date: 2026-11-24
lastModified: 2027-01-01
---

Someone on the team reads the Bun changelog every few weeks, usually after
something broke. This patrol reads it for you. An HTTP monitor polls the latest
release. When the tag changes, an agent reads the notes against your repository
and files a task if anything needs updating.

It uses three pieces: an HTTP `monitor`, a deferred `agent` routed by `usage`,
and the `tasks` backlog. It needs an authenticated Claude Code or Codex CLI.

## The module

Save this as `.foundry/marbles/release-patrol.ts`:

<include>/_shared/marbles/use-cases/release-patrol.ts</include>

## How the pieces work

- **Quota-aware routing.** `agent("release-patrol", fn)` builds its definition
  when each session opens, checks Claude's weekly headroom with
  `usage.share("claude-code")`, and switches to Codex below 20%. See
  [Models & usage](/marbles/core/agents/models-and-usage).
- **Noise filtering.** GitHub's release JSON can change without a new tag, so
  the handler compares `tag_name` with the previous body and returns early when
  unchanged.
- **Durable follow-up.** Creating a task keeps the upgrade visible in
  `marbles tasks list --tag upgrade` and ready for any observer.

## Run it

```sh
marbles trigger bun-release
marbles tasks list --tag upgrade
```

The first poll has no baseline, so it assesses the current release once. Run
`marbles start` to keep it polling in the background.

## Make it yours

- **Post a weekday digest.** Export a callback schedule for 9am on weekdays
  (local time):

```ts
import { feed, run, schedule, tasks } from "@foundry.sh/marbles";

export const morningDigest = schedule("patrol-morning")
  .at({ hour: 9, weekday: ["mon", "tue", "wed", "thu", "fri"] })
  .do(async () => {
    const tagged = await tasks.list({
      tags: { any: ["upgrade", "needs-owner"] },
    });
    const waiting = tagged.items.filter((task) => task.settledAt === null);
    const failed = (await run.list({ status: "failed" })).slice(-5);
    const lines = [
      ...waiting.map((task) => `- Waiting: ${task.title} (${task.id})`),
      ...failed.map((item) => `- Failed: ${item.name} (${item.id})`),
    ];
    await feed.post({
      caption: lines.join("\n") || "Nothing needs you.",
      title: "Release patrol",
    });
    return { failed: failed.length, waiting: waiting.length };
  });
```

- **Watch your own dependencies.** Export one monitor per upstream with its own
  `.name()`.
- **Hand upgrades to the factory.** Tag tasks `factory` instead of `upgrade` so
  the [Software Factory](/marbles/use-cases/software-factory) builds, verifies,
  and asks for approval.
- **Page someone on failures.** Export `observe(run, handler, { types: ["run.failed"] })`
  to notify your chat tool when a run fails.
