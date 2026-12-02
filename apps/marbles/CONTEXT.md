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

## Observer orbits

**Orbit**:
A registered workspace positioned in a containment hierarchy defined by
workspace root directories. A workspace's **outer orbit** is the nearest
registered workspace whose root is a strict ancestor directory of its own root;
a workspace with no registered ancestor has no outer orbit. Path containment is
case-sensitive on POSIX roots and case-insensitive on Windows drive and UNC
roots (normalizing separators and ignoring trailing separators) while preserving
each workspace's original stored root. Workspaces nested beneath a workspace's
root are its **inner orbits**.

**Origin workspace**:
The workspace where a change fact was originally committed. For a local fact it
is the workspace delivering the fact; for a propagated fact it remains the
workspace where the fact first committed, even after multi-hop propagation.

**Propagation**:
The explicit forwarding of a change fact one orbit outward by an observer.
Propagation appends the same domain fact to the nearest outer orbit's change log
with its origin envelope preserved only when that outer orbit has a live
opted-in listener for the source (seen within the target log's retention
window, stopping at the nearest outer orbit rather than skipping levels) and
while the fact is still retained in the propagating workspace's own log
(rejecting with an error if that row has been compacted or delivery has
stopped). It remains idempotent per origin fact even after the outer row is
compacted—reclaiming deduplication keys only once the origin workspace compacts
past the fact and no other workspace retains a copy (keys from an origin
workspace that never compacts again are not reclaimed)—prunes expired target
rows in bounded steps under the target log's retention policy on each append,
and delivers the fact only to outer observers that opt in.
