---
title: Docs drift watcher
description: Watch source files with a Marbles file monitor and run a structured agent check that publishes README and docs drift findings to the Feed.
date: 2026-11-24
lastModified: 2027-01-01
---

Code changes faster than the README. Every rename leaves a stale command in
`AGENTS.md` and a wrong flag in `docs/`. This watcher polls your source every
ten minutes. When files change, an agent compares them with your docs and lists
every untrue statement with a one-line fix. You get a Feed entry only when
something drifted.

It uses four pieces: a file `monitor`, an `agent` with structured output,
`artifact.write`, and `feed.post`. You need an authenticated agent CLI and `zod`.

## The module

Save this as `.foundry/marbles/docs-drift.ts`:

<include>/_shared/marbles/use-cases/docs-drift.ts</include>

The monitor handler collects the changed paths and queues `docs-drift` with
`run.enqueue(audit, { paths })`, so each audit is its own run. When nothing
matching changed, the handler queues nothing.

The agent replies with an object matching `drift`. Each finding lands in
the **Docs drift** artifact, and the readable summary goes to the
Feed.

## Run it

```sh
marbles list
marbles trigger source
```

`marbles list` shows `source`. `marbles trigger source` polls once: the first
poll treats every matching file as added and audits the whole tree, and later
polls see only changes since the last poll. Run `marbles start` to keep it
polling in the background.

## Make it yours

- **Watch instructions too.** Add a second monitor on `**/{AGENTS,CLAUDE}.md`
  to check whether instructions still match the code.
- **Queue fixes instead of reports.** Replace the `artifact.write` and `feed.post` calls with
  `tasks.create({ tags: ["factory"], ... })` so the
  [Software Factory](/marbles/use-cases/software-factory) fixes the drift.
- **Keep it cheap.** Route the auditor to a smaller model with
  `auditor.extend({ model })`, or by quota like
  [Release patrol](/marbles/use-cases/release-patrol).
