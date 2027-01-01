---
title: Marbles Remote Execution
description: Prepare and run Marbles on a remote machine with local state and credentials, and understand the current single-host operational boundary.
sidebar:
  label: Remote execution
date: 2026-12-04
lastModified: 2027-01-01
---

Marbles can run on another machine as a CLI process with its own project,
dependencies, credentials, and persistent storage. The execution model is the
same as local operation. There is no built-in deploy command, hosted control
plane, remote dashboard connection, or distributed worker pool yet.

See the [roadmap](/marbles/reference/roadmap#later-hosted-collaboration-and-remote-operation)
for planned server-side and hosted capabilities.

## One remote host

Prepare the target host with:

1. Bun and `@foundry.sh/marbles` ([Setup](/marbles/get-started/installation)).
2. The project and `.foundry/marbles/` modules at a stable path.
3. The project's dependencies (`zod`, `ai`, and any tools your steps invoke).
4. Credentials authenticated on that host (a login on your laptop does not
   transfer).
5. Writable persistent storage for `$FOUNDRY_ROOT`.

From the project root on the remote host:

```sh
cd /srv/my-project
export FOUNDRY_ROOT=/srv/foundry
marbles list
marbles start
marbles trigger inventory
```

Use an attended SSH session with `marbles` to answer `run.ask` prompts in the
Feed, or run `marbles </dev/null` to stream status lines as plain text in a
foreground supervisor.

## What deployment must supply

Your host environment must keep the daemon alive, restart it on reboot, capture
logs, provision credentials, and update your project and Marbles package.
Edited modules hot-reload automatically; a broken edit leaves the previous
engine generation running until a valid edit saves.

Process supervision and [workflow durability](/marbles/concepts/durability)
solve different problems. Restarting the daemon brings triggers and suspended
or queued runs back, but it does not resume a step killed mid-body. A scheduler
re-triggering `marbles trigger <name>` starts a new run, so make external
effects idempotent.

State is keyed by canonical workspace path. Moving the project directory
changes its workspace ID even under the same `FOUNDRY_ROOT`. Preserve the whole
`$FOUNDRY_ROOT` directory (`marbles/marbles.db`, `workspaces/<id>/`, and
`artifacts/`) when backing up or migrating, and stop the daemon with
`marbles stop` before moving files.

Process locks hold local PIDs and coordinate processes on one machine only. Do
not share one writable `$FOUNDRY_ROOT` across multiple hosts.

## Limits to plan around

- Suspended and queued runs survive restarts; steps killed mid-body are marked
  `interrupted`.
- Ephemeral containers lose history unless `$FOUNDRY_ROOT` is mounted on a
  persistent volume.
- Sandbox containers, mounts, and network allowlists must be supported by the
  target host runtime.
- External schedulers calling `marbles trigger <name>` or
  `marbles trigger <name> --async --key <k>` should target workflows that do
  not require interactive `run.ask` prompts.

See [State](/marbles/reference/operations/state) for exact file paths and
recovery rules.
