---
title: Marbles Sandboxes
description: Run commands and agent sessions in isolated containers with Marbles sandbox, configuring mounts, seed files, lifetime, and checks.
sidebar:
  label: Sandboxes
date: 2026-12-04
lastModified: 2027-01-01
---

`sandbox` runs commands and agent sessions inside an isolated container, backed
by [Sandbox](https://github.com/Francois-Esquire/foundry/blob/main/packages/sandbox/README.md)
and the optional `microsandbox` peer runtime.

## Declare a sandbox

Choose between mounting a workspace (`image` form) or booting from inline seed
files (`files` form, with no host mount):

```ts
import { run, sandbox, step } from "@foundry.sh/marbles";

export const box = sandbox({
  image: "docker.io/oven/bun:1-slim",
  mount: ".",            // "." (active cwd/worktree), "none", or a declared workspace
  access: "read-write",  // "read-write" (default), "read-only", or "copy-on-write"
  executable: true,      // required to execute binaries from a mounted workspace
  workdir: "/workspace",
  network: "none",       // network access defaults to disabled
  resources: { cpus: 2, memoryBytes: 1024 * 1024 * 1024 },
});

export const scratch = sandbox({
  files: { "check.py": "print('ok')" }, // copied under /workspace, no host mount
});

export const bunVersion = step("sandbox-version").do(async () => {
  const result = await run.exec(["bun", "--version"], { sandbox: box });
  return result.stdout.trim();
});
```

- `image` is optional and defaults to `@foundry/sandbox`'s default image.
- `mount: "."` mounts the step's active working directory (including its
  current Git worktree) at `/workspace` (`access` defaults to `"read-write"`,
  and also supports `"read-only"` and `"copy-on-write"`). `mount: myWorkspace`
  mounts a declared `workspace(...)`. Untrusted host paths are rejected.
- `access: "copy-on-write"` stages a host-side shallow copy for one container
  lifetime so the sandbox can edit freely without touching the host workspace.
  Call `await box.diff(opts?)` before the container closes to inspect
  `added`, `modified`, and `deleted` paths and `extract()` changed files back
  out.
- Host authentication and data directories are never mounted automatically.

## Lifetime, sharing, and persistent sandboxes

- **Lazy boot.** Declaring `sandbox(...)` never starts a container. Its first
  operation (`run.exec`, `box.exec`, `box.filesystem`, `agent.session(..., { sandbox })`)
  boots it.
- **Shared within a workflow.** When configured via
  `workflow().config({ sandbox: box })`, every step in that workflow shares one
  running container, reached with
  [`sandbox.current`](#the-current-sandbox).
- **Cross-run reuse.** Call `box.persistent(opts?)` when you want a warm
  container reused across runs instead of recreated per run. Persistent
  sandboxes cannot bind-mount an ephemeral per-run worktree or use
  `access: "copy-on-write"`.
- **Static helpers.** `await sandbox.start(spec)` boots a container explicitly
  and `await sandbox.open(id)` reconnects to an existing one.

## The current sandbox

`sandbox.current` is the sandbox configured for the code that reads it: the
step's own when the step configures one, otherwise the one it inherits from
its workflow or run. It is a plain property, not a call, and it is `null` when
no sandbox is configured, under `sandbox: false`, and outside a run. Reading
it starts nothing; the container starts on the first operation you call, and
each operation returns a promise.

```ts
const box = sandbox.current;
if (box) {
  const startedBefore = box.status === "running";
  await box.exec(["ls"]);
  const containerId = box.id;
}
```

- **Fields.** The handle carries the definition's fields (`image`, `mount`,
  `access`, `files` and the rest), plus `status` and `id`, read fresh each
  time. `status` is `"configured"` before the container starts, `"starting"`
  while it boots, and `"running"` once it is up. `id` is `null` until then,
  and after that it is the container's id, not the definition's.
- **Operations.** `exec`, `filesystem`, `commands`, `ports`, `processes`,
  `services`, `shell`, `volumes`, and `diff`. Like a `SandboxInstance`, it
  names its filesystem facet `filesystem`, and `files` is the seed map. It
  has no `close`: the run owns that container and closes it.
- **Per run attempt.** After a suspended run resumes, and at the start of each
  run that uses a persistent sandbox, `id` and `status` are `null` and
  `"configured"` again until the first operation, even when that operation
  reconnects to a container that is already warm.
- **Explicit handles.** A sandbox you start with `sandbox.start(...)` or reach
  with `sandbox.open(...)` is never the current sandbox; keep the handle those
  calls return.

## Operations and exit checking

A declared `SandboxInstance` (`const box = sandbox(...)`) exposes
`exec(cmd, opts?)`, `filesystem` (`readFile`, `writeFile`, `copyIn`,
`copyOut`, etc.), `commands`, `processes`, `services`, `ports`, `shell`,
`volumes`, `diff(opts?)` (on `access: "copy-on-write"` sandboxes),
`persistent(opts?)`, and `close()`.

A started or opened `SandboxHandle` (returned by `await sandbox.start(...)`
or `await sandbox.open(...)`) exposes the same operations plus its `id`,
except its filesystem facet is named `files` instead of `filesystem`
(`SandboxInstance` uses `filesystem` so it does not collide with the `files`
seed map in `sandbox({ files })`). Both `box.exec(...)` and
`handle.exec(...)` delegate to `commands.exec(...)`.

- `box.exec(...)` and `handle.exec(...)` resolve to `{ exitCode, stdout, stderr }`
  without throwing on a nonzero exit code.
- `run.exec(argv, { sandbox: box })` checks the exit code and fails the step
  unless `{ throwOnError: false }`.

`sandbox` is also observable via `observe(sandbox, ...)` for lifecycle events
(`sandbox.created`, `sandbox.started`, `sandbox.stopped`, `sandbox.failed`,
`sandbox.destroyed`).

Next: [Tasks](/marbles/core/tasks).
