---
title: Marbles Monitors
description: Poll workspace file globs or HTTP endpoints with Marbles monitor, detect content changes, and trigger workflow runs or backlog tasks.
sidebar:
  label: Monitors
date: 2026-12-04
lastModified: 2027-01-01
---

`monitor` polls either a file glob (relative to the workspace root) or an HTTP
URL. Whenever the observed content changes, it launches the step or workflow
given to `.do(target)`, or calls the handler given to `.do(handler)`.

## File monitors

Pass any path glob (anything not starting with `http://` or `https://`):

```ts
import { feed, monitor } from "@foundry.sh/marbles";

export const instructionsWatch = monitor("**/{AGENTS,CLAUDE}.md")
  .name("instructions")
  .every("30s")
  .do(({ files }) => {
    if (files) {
      feed.log("Changed instructions:", files.modified);
    }
  });
```

- File monitors poll on a cadence (default `"1m"`); they do not subscribe to OS
  filesystem watchers.
- The first poll reports existing matches as `added`. Later polls report
  `added`, `modified`, and `removed` paths with checksums relative to the
  workspace root.
- When a monitor's handler throws, Marbles retries it three times by default
  (configurable with `.retries(count)`). Only after retries are exhausted is a
  handler failure recorded on the monitor's state; the monitor keeps polling
  with the failure visible in status and the dashboard, and the handler gets a
  fresh set of retries on the next change.
- Digests identify changes without storing full previous copies of every file.

## HTTP monitors

Pass a URL starting with `http://` or `https://`:

```ts
import { feed, monitor } from "@foundry.sh/marbles";

export const bunReleases = monitor(
  "https://api.github.com/repos/oven-sh/bun/releases/latest"
)
  .name("bun-releases")
  .every("6h")
  .do(({ change, response }) => {
    if (change.kind === "http") {
      feed.log("Status:", response?.status, change.current);
    }
  });
```

- The first response counts as a change. Subsequent polls compare the response
  hash with the last handled observation.
- `.request(init)` supplies static `RequestInit` options or a function evaluated
  on every poll (useful for reading fresh tokens from the environment). Request
  options are excluded from the monitor key and stored observation.
- Redirects are followed to the final response, and `304` counts as no change
  (not a failure). Network errors or any HTTP status outside 2xx and 3xx fail
  the poll. By default the handler still runs with the response on a bad
  status; call `.strict()` (HTTP sources only) to skip the handler on any bad
  status.
- Failures in the poll, handler, or launch stage are recorded on the monitor's
  state (`stage`, `error`, `since`, and consecutive count) and surfaced in the
  dashboard trigger row and MCP workspace view. Poll failures clear on the next
  good poll, while a handler failure stays visible until a later change's
  handler succeeds.
- Responses containing volatile timestamps may hash differently on every poll;
  filter to meaningful fields (such as a release tag) in your handler, as
  [Release patrol](/marbles/use-cases/release-patrol) does.

## Launch work from a change

A monitor launches work the way a [schedule](/marbles/core/triggers/schedules)
does. Pass `.do(...)` a named step, a named workflow, or
`target.with({ ...input })`, and it is launched on every detected change:

```ts
import { monitor, step, workspace } from "@foundry.sh/marbles";

export const inventory = step("markdown-inventory").do(async () => ({
  files: (await workspace.files()).filter((f) =>
    f.path.endsWith(".md")
  ).length,
}));

export const docsWatch = monitor("**/*.md")
  .name("docs-watch")
  .every("1m")
  .do(inventory);
```

Input is given as values, as in `.do(deploy.with({ env: "staging" }))`. A
function passed to `.with(...)` is rejected. The launch is persisted until its
start succeeds. A crash between starting and acknowledging can redeliver it, so
keep external effects idempotent. A launched run that fails later is not
relaunched for the same observation.

When the launch depends on the change, pass a handler and launch from it with
`run.enqueue(...)`:

```ts
import { monitor, run, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const audit = step("audit")
  .input(z.object({ paths: z.array(z.string()) }))
  .do(({ paths }) => paths.length);

export const sourceWatch = monitor("src/**/*.ts")
  .name("source")
  .do(async ({ files }) => {
    const paths = files?.modified.map((file) => file.path) ?? [];
    if (paths.length > 0) {
      await run.enqueue(audit, { paths });
    }
  });
```

A handler's return value launches nothing. Returning or awaiting a step or
workflow in a handler is an error that names the fix: pass it to `.do(...)`
directly, or call `run.enqueue(...)`. A handler that is retried gets back the
runs it already enqueued. A handler that launches with `run.enqueue(...)` may
launch again if the process dies before the poll is saved. When a duplicate
would matter, pass `run.enqueue(...)` a `{ key }` that names the change, such as
a file checksum or a release tag, because one key is one run for as long as
that run is kept. Use `.do(target)` when no logic is needed. Do not await an enqueued run's `result` in a handler, because
the poll holds its place in the pool while it waits. Use `run.invoke(...)` to
run something inline and wait for it.

## Feed the backlog instead

When a change should wait on dependencies, carry structured metadata, or appear
in the workspace backlog, create a task and let an
[observer](/marbles/core/triggers/observers) dispatch it:

```ts
import { monitor, tasks } from "@foundry.sh/marbles";

export const instructionsWatch = monitor("**/{AGENTS,CLAUDE}.md")
  .name("instructions")
  .do(async ({ files }) => {
    await tasks.create({
      description: JSON.stringify(files),
      tags: ["docs-drift"],
      title: "Repository instructions changed",
    });
  });
```

## Naming a monitor

By default, a monitor's key is a slug of its source plus a short digest (such
as `src-ts-ab12cd`). Call `.name("one-word")` anywhere before `.do(...)` to set
a readable CLI key for `marbles list` and `marbles trigger <name>`:

- Names must be a single non-blank word with no whitespace.
- Schedules and monitors share one key space; colliding keys fail at load.

Next: [Observers](/marbles/core/triggers/observers).
