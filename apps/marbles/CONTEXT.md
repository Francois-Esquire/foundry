# Marbles

## Providers

**Provider plugin**:
A kind of provider Marbles knows how to configure, such as Claude Code.

**Provider instance**:
A named configuration of a provider plugin that agents can select. A machine
instance is available across workspaces. A workspace instance belongs to one
workspace. Two instances of the same plugin can use different accounts. Each
plugin can have a default instance per scope. Agents can select the plugin
by name or choose an instance by ID.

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
scheduled execution): its target workspace, optional **workflow worktree** or
**connected worktree**, and optional shared sandbox. It is drilled
automatically into steps, agent sessions, and commands within that run.

**Workflow workspace**:
The primary directory or repository a workflow operates on—the Marbles root by
default, or a declared workspace in multi-repository setups.

**Active checkout**:
The working tree a **run environment** operates in—its **workflow worktree** or
**connected worktree** when present, otherwise its **workflow workspace**.

**Workflow worktree**:
A Git worktree provisioned and owned by a run from the **workflow workspace**.
It survives suspensions and retries within that run and is removed on terminal
settlement according to its cleanup policy.

**Connected worktree**:
An existing, externally managed Git worktree bound into a **run environment**
as its **active checkout**. Like a **workflow worktree**, it aligns the run's
workspace, commands, agent sessions, and sandbox and survives suspensions and
retries; unlike a **workflow worktree**, Marbles does not cut it and never
removes it on terminal settlement.
_Avoid_: Worktree attachment (overloads **Workspace attachment**).

**Workflow sandbox**:
The container provisioned for an active run attempt, mounting the **active
checkout** and shared by every step, agent session, and command in that attempt
that does not configure a sandbox of its own. A step with its own sandbox
setting gets a separate container, or none under `sandbox: false`. An ephemeral workflow sandbox is released when a run suspends and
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
allowing full sandbox writes without modifying the host source and exposing a
changed-file diff before disposal.

**Session activity**:
The live execution state of an agent session (`idle`, `running`, `waiting`, or
`closed`), distinct from durable session lifecycle status (`active`,
`archived`, `error`).

**Native activity**:
Background work started by an agent harness itself inside a sandbox session
(such as a subagent, background shell command, monitor, or native schedule),
mirrored with stable cross-turn identity, redacted details, explicit stop
availability, and session or sandbox lifetime, distinct from workflow steps
and from Marbles-managed triggers.

## Feed and run artifacts

**Feed post**:
A human-readable update published to the feed by an active run via
`feed.post(...)`. A post carries a title and optional caption, and may attach
media (images, video, or files), mark a progress milestone, or link an
artifact.

**Run artifact**:
A temporary, lazily created artifact scoped to a single run and shared across
every step in that run. Steps write files and media into it through the ambient
`artifact` resource (merging files across steps by default); its identity and
populated state survive suspensions and retries, and it can be passed directly
into `feed.post({ ..., artifact })` or inspected when the run finishes.

## Run stream

**Thread**:
The live view of an agent turn in a run's stream: its text, its tool calls
with their content, its activities and its approval requests, in the order
they happened. A stream becomes a thread only once it carries a thread part;
any other output stays a plain text tail.

**Thread part**:
One bounded, harness-neutral record of a thread: a tool call and its
outcome, an activity, or an approval request. It is written to the run
output beside a one-line text form, so a reader that knows nothing of
threads still shows it. A tool's part names the tool, its status and its
input's fields, and points at its session; it never carries the tool's
input values or output.

**Thread block**:
One piece of a tool's content shown in a thread: text, media (image, video,
audio or file) or named data a renderer can be registered for. Blocks are
built in the dashboard from the tool result the session stores, which a
turn saves as each of its steps ends; the run output holds none.

## Host lifecycle

**Generation**:
The engine host process that serves workspaces for one loaded snapshot of their
definitions; when their source or installation changes, it asks the stateless
steward for a successor and retires.

**Retire**:
Transitioning a generation or engine out of active service while a successor
takes over: new top-level work and schedule dispatches stop, queued runs are
handed over to the successor, and already-running work finishes untouched
while suspended runs remain preserved for the successor.

**Stop**:
Ending an engine or generation intentionally, as in daemon shutdown or
workspace removal. A graceful stop lets running work finish before releasing
host resources; a cancelling stop interrupts and cancels open work within an
optional grace period before teardown.

**Orphan**:
A generation that has lost its daemon control channel while still alive. It
stops admitting new work and drains running work without cancelling suspended
runs, escalating to a cancelling stop only if explicitly signalled.

## Daemon and durable resources

**Daemon (Stateless Steward)**:
The single local process per Marbles directory that holds the process claim, owns the
control socket, supervises generation lifecycles ("changing of the guard"), and
relays client requests, peer calls, and notifications without holding domain
state. _Avoid_: treating the daemon as owner of durable workspace or run state.

**Recorded workspace**:
A project root known to the durable workspace registry. Its history remains
queryable even when it is not currently loaded.

**Workspace attachment**:
The instruction to host a recorded workspace using a particular source and
working directory. It lasts until the workspace is detached.

**Hosted workspace**:
A recorded workspace currently loaded in a live generation (starting, ready,
reloading, or in an error state). Detaching unhosts it without deleting its
durable history.

**Resource**:
A durable entity (`task`, `run`, `session`, `artifact`, or `sandbox`) with its
own independent identity; a resource reference identifies it by kind and ID.

**Workspace attribution**:
The optional relationship associating a resource with its originating workspace
for filtering or execution context, rather than treating a workspace as a
mandatory container.

**Observer delivery**:
One named observer's opportunity to handle a matching event. Propagation gives
observers in the nearest enclosing workspace an opportunity to handle the same
event with its original workspace identity.

**Delivery lease**:
An expiring ownership record (`marbles_delivery_leases`) claimed and renewed on
a heartbeat by one engine to deliver a workspace's events across processes or
machines without relying on local PID liveness.

**Run retry / Retry policy**:
A workflow's or run's configured policy (`RunRetryPolicy`) governing automatic
re-attempts after failure, including attempt limits and backoff, alongside
per-step retry decisions. External SDK callers can opt out via
`ignoreWorkflowRetry`.

## Dashboard, Wizard, and bundled knowledge

**Control Room**:
The Marbles terminal dashboard shell with five top-level destinations:
**Dashboard**, **Runs**, **Library**, **Usage**, and **Diagnostics**.

**Wizard**:
The interactive diagnosis and onboarding assistant overlaid on Control Room. It
produces a pure `WizardReport` of observed **facts**, **inferences**, and
**proposals**; any proposal that changes workspace or provider state requires
explicit user approval before its `WizardEffects` run.

**Bundled knowledge / Agent skill**:
Version-stamped reference documentation (`llms.txt`) and the curated agent skill
(`skills/marbles/` with `SKILL.md` and `references/`) packaged directly inside
`@foundry.sh/marbles` and served offline via `marbles docs` and `marbles skill`.
