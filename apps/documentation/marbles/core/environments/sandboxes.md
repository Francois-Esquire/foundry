---
title: Sandboxes
description: Run commands and agent sessions inside isolated containers with Marbles sandbox, configuring mounts, seed files, lifetime, and exit checks.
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
  lifetime so the guest can edit freely without touching the host workspace.
  Call `await box.diff(opts?)` before the container closes to inspect
  `added`, `modified`, and `deleted` paths and `extract()` changed files back
  out.
- Host authentication and state directories are never mounted automatically.

## Lifetime, sharing, and persistent sandboxes

- **Lazy boot.** Declaring `sandbox(...)` never starts a container. Its first
  operation (`run.exec`, `box.exec`, `box.filesystem`, `agent.session(..., { sandbox })`)
  boots it.
- **Shared within a workflow.** When configured via
  `workflow().config({ sandbox: box })`, every step in that workflow shares one
  running container accessed via `await run.sandbox()` or `await workflow.sandbox()`.
- **Cross-run reuse.** Call `box.persistent(opts?)` when you want a warm
  container reused across runs instead of recreated per run. Persistent
  sandboxes cannot bind-mount an ephemeral per-run worktree or use
  `access: "copy-on-write"`.
- **Static helpers.** `await sandbox.start(spec)` boots a container explicitly
  and `await sandbox.open(id)` reconnects to an existing one.

## Operations and exit checking

A declared `SandboxInstance` (`const box = sandbox(...)`) exposes
`exec(cmd, opts?)`, `filesystem` (`readFile`, `writeFile`, `copyIn`,
`copyOut`, etc.), `commands`, `processes`, `services`, `ports`, `shell`,
`volumes`, `diff(opts?)` (on `access: "copy-on-write"` sandboxes),
`persistent(opts?)`, and `close()`.

A started or opened `SandboxHandle` (returned by `await sandbox.start(...)`,
`await sandbox.open(...)`, `await run.sandbox()`, or `await workflow.sandbox()`)
exposes the same operations, except its filesystem facet is named `files`
instead of `filesystem` (`SandboxInstance` uses `filesystem` so it does not
collide with the `files` seed map in `sandbox({ files })`). Both
`box.exec(...)` and `handle.exec(...)` delegate to `commands.exec(...)`.

- `box.exec(...)` and `handle.exec(...)` resolve to `{ exitCode, stdout, stderr }`
  without throwing on a nonzero exit code.
- `run.exec(argv, { sandbox: box })` checks the exit code and fails the step
  unless `{ throwOnError: false }`.

`sandbox` is also observable via `observe(sandbox, ...)` for lifecycle events
(`sandbox.created`, `sandbox.started`, `sandbox.stopped`, `sandbox.failed`,
`sandbox.destroyed`).

Next: [Tasks](/marbles/core/tasks).
