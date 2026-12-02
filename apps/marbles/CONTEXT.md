# Marbles

## Durable values

**Durable context**:
The owning context of a public Marbles definition's callback, including
step and workflow bodies, function-defined agents, monitor handlers, and
observers. Its identity is stable across retries, scheduled executions,
and engine generations; a particular run or schedule occurrence does not
define that identity.

**Durable call**:
A computation whose successful value is retained for reuse when the same
durable key is encountered in a later attempt or scheduled execution.

**Durable key**:
The identity of a durable call, determined by its owning context, optional
name, callback source, and dependency values. Equal dependency values give
the same key regardless of object identity; omitted dependencies and an
empty dependency array are equivalent.

**Durable value**:
The successful value retained under a durable key. Its lifetime can span
multiple runs and engine generations.

## Execution environment

**Run environment**:
The execution isolation provisioned for a run (workflow, standalone step, or
scheduled execution): its target workspace, optional ephemeral Git worktree,
and optional shared sandbox. It is drilled automatically into steps, agent
sessions, and commands within that run.

**Workflow workspace**:
The primary directory or repository a workflow operates on—the Marbles root by
default, or a declared workspace in multi-repository setups.

**Workflow worktree**:
An ephemeral Git worktree cut from the workflow workspace for a single run. It
survives suspensions and retries within that run and is removed on terminal
settlement according to its cleanup policy.

**Workflow sandbox**:
The single shared container provisioned for an active run attempt, mounting the
active checkout (the workflow worktree when present, otherwise the workflow
workspace) and shared across every step, agent session, and command in that
attempt. An ephemeral workflow sandbox is released when a run suspends and
re-provisioned against the preserved checkout on resume, whereas a persistent
sandbox reconnects to its live container.

**Persistent sandbox**:
A sandbox explicitly opted in to cross-run reuse via `.persistent()`. Unlike a
sandbox template (which creates a fresh container per run), a persistent
sandbox reconnects to a live warm container while it remains running or paused;
if stopped or removed, the next run provisions a fresh container. It cannot
bind-mount an ephemeral per-run worktree or use a `copy-on-write` mount.

**Copy-on-write mount**:
A non-destructive sandbox workspace mount (`access: "copy-on-write"`) that
stages a host-side shallow copy of the workspace for one container lifetime,
allowing full guest writes without modifying the host source and exposing a
changed-file diff before disposal.

**Session activity**:
The live execution state of an agent session (`idle`, `running`, `waiting`, or
`closed`), distinct from durable session lifecycle status (`active`,
`archived`, `error`).

## Monitors

**Monitor failure**:
The recorded failing state of a monitor: its last error message, the failure
stage (`poll`, `handler`, or `launch`), its consecutive failure count, and the
timestamp when the current failing streak began. An unresolved `poll` failure
survives downstream handler or launch failures and pending launch retries, and
clears only on the next successful poll; a standalone `launch` failure clears
quietly once the pending launch starts. `monitor.failed` is emitted once per
newly recorded failure of any stage, and `monitor.recovered` is emitted only
after a good poll clears a recorded failure.

**Monitor failure stage**:
The phase of a monitor tick where a failure occurred: `poll` when reading files
or fetching an HTTP source fails (including any non-2xx HTTP status other than
`304 Not Modified`), `handler` when the monitor callback throws or returns a
locked node that cannot be launched (such as a tree with children or an unnamed
definition), and `launch` when persisting the returned launch (such as non-JSON
input) or starting the target (or the monitor's own poll run) fails.

**Strict HTTP monitor**:
An HTTP monitor opted into strict mode, where any non-2xx status (other than
`304 Not Modified`) fails the poll and preserves the last observation without
invoking the handler or launching a target. By default, non-strict HTTP monitors
still record the `poll` failure and deliver the error response to the handler or
target when it changes.
