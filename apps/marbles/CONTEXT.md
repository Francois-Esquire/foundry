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

**Native activity**:
Background work started by an agent harness itself inside a sandbox session
(such as a subagent, background shell command, monitor, or native schedule),
mirrored with stable cross-turn identity, redacted details, and explicit stop
availability, distinct from workflow steps and from Marbles-managed triggers.
A resumed task reopens under the same identity only when a strictly newer
execution supersedes a known prior one (a finished task with no recorded
execution order is not reopened by a late frame), work later identified as
ambient ends its published activity and is suppressed thereafter, and absence
ends an activity only when the provider reports an authoritative population
snapshot; unconfirmed durable activities retain their last known active status
with stop unavailable after a restart.
