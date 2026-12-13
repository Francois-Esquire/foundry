---
title: Run controls
description: Run commands, invoke or enqueue definitions, stream output, inspect history, and read active run metadata with run.
---

`run` is the ambient handle for the current execution and for querying the
workspace's run history.

## Active run metadata

Inside any step, callback schedule, or helper function called by one:

| Member | Outside a run | Inside a run |
| --- | --- | --- |
| `run.active` | `false` | `true` |
| `run.id` | `null` | Current run ID (`rn-…`) |
| `run.path` | `null` | Step path segments (e.g. `["release", "review"]`) |
| `run.signal` | `null` | `AbortSignal` that aborts when the step is cancelled, paused, or times out |
| `run.cwd` | `null` | Active working directory (tracks worktrees automatically) |
| `run.workspace` | `null` | Active `WorkspaceHandle` |
| `run.worktree` | `null` | Active `WorkspaceWorktree` when inside a worktree |
| `await run.sandbox()` | `null` | Shared `SandboxHandle` for this run (lazily started) |
| `run.session` | `null` | Active agent `SessionRef`, when running inside a session frame |
| `run.sessions` | Empty collection | Live tracked sessions (`.list()`, `.get(id)`, `.byAgent(...)`, `.active()`) |
| `run.stats` | Zeroed stats | Live token, turn, cost, agent, and session totals |

Pass `run.signal` to raw `fetch` or external SDK calls so cancellation stops
them cleanly alongside Marbles-managed operations.

## Running commands (`run.exec`)

`run.exec(argv, options?)` executes an argument array with streamed output,
working-directory tracking, and cancellation:

```ts
import { run } from "@foundry.sh/marbles";

const result = await run.exec(["bun", "run", "test"], {
  cwd: "packages/core",
  environment: { CI: "1" },
  throwOnError: false,
});
```

- `argv` is an array of strings and is never parsed by a shell.
- Returns `{ exitCode, stdout, stderr }`. Nonzero exits throw `CommandError`
  unless `throwOnError: false`.
- **Automatic sandbox drilling.** If the run has an active sandbox configured
  via `defineConfig` or `workflow().config({ sandbox })`, `run.exec` runs
  inside that sandbox automatically. Pass `{ sandbox: false }` to run on the
  host, or `{ sandbox: otherBox }` to target a specific sandbox.

## Invoking and enqueueing (`run.invoke`, `run.enqueue`)

Start steps or workflows by definition reference or by registered name:

```ts
// Run inline and await the result (durable child frame when inside a run)
const summary = await run.invoke(review, { target: "packages" });
const named = await run.invoke<string>("review", { target: "packages" });

// Enqueue as an independent top-level run with optional deduplication key
const { id, result } = await run.enqueue(
  deploy,
  { env: "staging" },
  { key: `deploy:${commit}` }
);
```

See [Run, enqueue, or lock](/marbles/core/workflows#run-enqueue-or-lock) for
when to lock, invoke, or enqueue.

## Streaming and aborting (`run.stream`, `run.abort`)

- `run.stream.write(chunk)` writes text directly to the active run stream
  (visible in `marbles watch` and the dashboard).
- `run.stream.pipe(source)` pipes an async iterable or stream into the run
  stream.
- `run.abort(reason?)` aborts the active run cooperatively.

Outside a run, `run.stream.*` and `run.abort()` are safe no-ops.

## Inspecting run history (`run.get`, `run.list`)

Read past and active runs from inside steps, observers, or monitor handlers:

```ts
import { run } from "@foundry.sh/marbles";

const current = await run.get(runId);
const failed = await run.list({ name: "check-task", status: "failed" });
```

`run.get(id)` returns a `RunView | null`. `run.list({ name?, status? })`
returns matching runs oldest-first (`status` accepts one status or an array).

| Field | Holds |
| --- | --- |
| `id`, `name`, `kind` | Run ID, definition name, and `"workflow"` or `"task"`. |
| `status` | `queued`, `running`, `suspended`, `complete`, `failed`, `cancelled`, or `interrupted`. |
| `input`, `output`, `error` | Launch input, result once `complete`, or error message otherwise. |
| `queuedAt`, `startedAt`, `endedAt` | ISO timestamps. |

Note that `run` is also observable via [`observe(run, ...)`](/marbles/core/triggers/observers).

Next: [Approvals & questions](/marbles/core/runtime/approvals).
