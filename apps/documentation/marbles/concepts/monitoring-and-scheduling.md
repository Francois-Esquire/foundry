---
title: Monitoring and scheduling
description: Start work on a clock, or when files or an HTTP response change, and feed the outer loop.
---

A schedule starts work on a clock. A monitor polls files or an HTTP source
and runs its handler when it detects a change. Both feed the outer loop:
they can launch a definition directly or create a task for an observer to
pick up. They need the workspace hosted by the Marbles process. `marbles run`
runs one target or poll immediately and exits.

The CLI owns the polling and clock loops. A launched step or workflow runs
through [Workflows](https://github.com/Francois-Esquire/foundry/blob/main/packages/workflows/README.md),
with its own results and configured retry policies. Trigger continuity and
run [durability](/marbles/concepts/durability) are related: a later poll
or schedule tick creates a new run, while a retry is another attempt within
the current run.

## Schedules

This complete module logs a heartbeat every 30 seconds:

```ts
import { schedule, step } from "@foundry.sh/marbles";

const heartbeat = step("heartbeat").do(({ log }) => {
  log("Marbles is running");
  return { alive: true };
});

schedule(heartbeat).every("30s");
```

Open `marbles`: attaching the workspace starts the clock. Replace `.every("30s")`
with `.at({ weekday: "mon", hour: 9, minute: 30 })` for a Monday slot.
Calendar times use the machine's local timezone. Intervals are positive
integers followed by `s`, `m`, `h`, or `d`.

A schedule takes a named definition, or a childless locked definition
carrying input. For example, `schedule(count({}, { extension: ".ts" }))`
can target the `count-matching` step from [Steps and workflows](/marbles/concepts/steps-and-workflows#hand-a-result-to-the-next-step).
Finish the declaration with `.every(...)` or `.at(...)`.

Configured interval schedules count from when their run settles, keep
their next due time across restarts, and do not queue missed occurrences.
A schedule whose run is still open, suspended on a question included, is
not dispatched again until that run ends, and one due time is dispatched
by one engine only. A direct launch by definition name, or a `roll`, is
not held back by either.

## File monitors

Save this module to observe repository instructions:

```ts
import { monitor } from "@foundry.sh/marbles";

monitor("**/{AGENTS,CLAUDE}.md")
  .every("30s")
  .do(({ change, log }) => {
    if (change.kind === "files") log(change);
  });
```

Run `marbles list`, copy the monitor key, and run `marbles run <key>`, or
give the monitor a key yourself with [`.name()`](#name-a-monitor).
The first poll reports existing matches as added. Edit a matching file and
poll again to see a modification. The handler receives added, modified,
and removed paths with their checksums, relative to the workspace root.

File monitors poll; they do not subscribe to filesystem events. Their
default cadence is one minute. The stored observation advances only after
the handler resolves. A throwing handler sees the same change next time.

The scan uses [Workspaces](https://github.com/Francois-Esquire/foundry/blob/main/packages/workspaces/README.md)
for the project's file inventory. Digests identify changes; preserving
the observation does not keep a copy of every file's previous bytes.

## HTTP monitors

A source beginning with `http://` or `https://` uses HTTP polling. This
complete module observes Bun's public release metadata:

```ts
import { monitor } from "@foundry.sh/marbles";

monitor("https://api.github.com/repos/oven-sh/bun/releases/latest")
  .every("6h")
  .do(({ change, log }) => {
    if (change.kind === "http") log(change.status, change.current);
  });
```

The first response counts as a change. Later polls compare the body with
the last handled observation. Fields such as timestamps can change even
when nothing relevant changed; filter them in the handler, as the
[release patrol](/marbles/use-cases/release-patrol) does with the release tag.

`.request(init)` supplies request options or a function evaluated on every
poll. A function can read the current token from the environment. Request
options are not included in the monitor key or stored observation. A `304 Not
Modified` response is treated as no change, preserves the stored observation,
and is not a failure. Network errors fail the poll, preserve the last
observation, and record the failure on the monitor without calling the handler.
Any other non-2xx HTTP status also fails the poll and records the failure on the
monitor, and by default still delivers the change with its `status` and
`response` to the handler (for example, to trigger a repair workflow); if the
handler succeeds, the stored observation advances to that error response before
the poll fails—so an unchanged error response does not re-run the handler, and
the next `2xx` response is delivered as a change. Add `.strict()` to skip the
handler and preserve the last observation on non-2xx statuses. Dry execution
still performs monitor I/O.

## Monitor failures

Every monitor failure is recorded on the monitor itself rather than swallowed:
the failed stage (`poll`, `handler`, or `launch`), the last error message, the
consecutive failure count, and the timestamp since when it has been failing.
A poll or handler failure leaves the stored observation intact with two
exceptions: by default (unless `.strict()` is set), a non-2xx HTTP response
records its `poll` failure before the handler runs so any downstream handler or
launch failure cannot hide it, and when the handler succeeds the stored
observation advances to that error response before the poll fails (so an
unchanged error response does not re-run the handler, and the next `2xx`
response is a change); and when a completed handler returns a launch whose
input cannot be stored as JSON, the observation still advances so the handler
is not re-run for the same change, while the launch is recorded as a `launch`
failure. An unresolved `poll` failure survives downstream failures and pending
launch retries and clears only on the next good poll; a standalone `launch`
failure clears quietly without emitting `monitor.recovered` once the retried
pending launch starts.

Failing monitors surface in `marbles status`, the dashboard's Triggers panel
and inspector, and MCP `get` (`resource: "workspace"`). Monitors also emit
`monitor.failed` once per newly recorded failure of any stage (`poll`,
`handler`, or `launch`) and `monitor.recovered` only when a good poll clears a
recorded failure; subscribe with `observe(monitor, handler)` to alert or react
automatically. Every failed monitor poll (including a refused target launch) is
also a failed run, so it emits `run.failed` on the `run` observe source as well.

## Launch work from a change

This complete module launches a named step when Markdown files change:

```ts
import { monitor, step } from "@foundry.sh/marbles";

const inventory = step("markdown-inventory").do(async ({ workspaces }) => ({
  files: (await workspaces.current.files()).filter((file) =>
    file.path.endsWith(".md")
  ).length,
}));

monitor("**/*.md")
  .every("1m")
  .do(() => inventory({}));
```

The same form works with a workflow. Return a childless lock of a named
target, or return `undefined` to launch nothing. Returning the bare
definition does not launch it.

A pending launch is kept until a start succeeds. A crash between starting
and acknowledging it can cause redelivery, so make external effects
idempotent. A launched run that later fails is not automatically launched
again for the same observation.

## Feed the backlog instead

Launching directly suits work that needs nothing but the change. When the
change should wait its turn, depend on other work, or be visible as a piece
of work, create a task and let an observer dispatch it:

```ts
monitor("**/{AGENTS,CLAUDE}.md")
  .name("instructions")
  .do(async ({ files }) => {
    await tasks.create({
      description: JSON.stringify(files),
      tags: ["docs-drift"],
      title: "Repository instructions changed",
    });
  });
```

[The outer loop](/marbles/get-started/outer-loop) shows the dispatcher side.

## Name a monitor

A monitor's key defaults to a slug of its source plus a short digest,
such as `source-ab12cd`. `.name(key)` sets a key you can type:

```ts
monitor("src/**/*.ts").name("source").every("10m").do(handler);
```

`marbles list` prints it, and `marbles run source` polls once. `.name()`
can come anywhere in the chain before `.do()`. A key is one word: a blank
name or one with whitespace fails at load. Schedules and monitors share
one key space, so a taken key fails with `monitor "source": a schedule or
monitor of that name is already registered; give each its own name`.
`.name()` needs the current source checkout.

## Agent-created triggers

Sandbox agents can also create durable schedules and monitors through
approved tools. They retain ownership by agent and session and appear in
the dashboard. Their creation-time cadence differs from the completion-based
intervals above. Agent-created HTTP monitors follow the same non-2xx rules: by
default, a non-2xx response (other than `304 Not Modified`) records a `poll`
failure and still launches the target workflow when the response changes; set
`strict: true` on the HTTP source to fail the poll without launching the target.
See [managed automation](/marbles/reference/agent-sessions#child-agents-and-automation).

The [trigger reference](/marbles/reference/api#triggers) covers exact forms
and keys; [state](/marbles/reference/state#scheduling-and-overlap) covers
locks and persisted observations.

Next: [Workspaces, sandboxes, and artifacts](/marbles/concepts/workspaces-and-artifacts).
