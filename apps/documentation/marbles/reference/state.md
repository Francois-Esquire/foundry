---
title: State
description: Disk layout, recovery of suspended runs, locks, and the limits of continuity.
---

## Persisted state

For the guarantees these records support, start with
[Durability](/marbles/concepts/durability). Run snapshots use
[Workflows](https://github.com/Francois-Esquire/foundry/blob/main/packages/workflows/README.md),
session transcripts use [Agents](https://github.com/Francois-Esquire/foundry/blob/main/packages/agents/README.md),
and reports and versioned outputs use [Artifacts](https://github.com/Francois-Esquire/foundry/blob/main/packages/artifacts/README.md).
Marbles chooses their local stores and connects their identities.

The default state root is `~/.foundry/marbles`; `FOUNDRY_ROOT` moves the
whole home, and nothing moves on its own. The root holds the files of
the Marbles process, the one daemon for this machine, and one directory per
workspace: the project root above `.foundry/marbles`, named by the first
twelve hex digits of the SHA-256 of its canonical path. The Marbles
database, `marbles.db` at the state root, is the registry of every
workspace this machine has run, and says which of them the process hosts.

```text
~/.foundry/marbles/
  locks/process           pid of the Marbles process; removing it stops the
                          process within seconds
  process.json            what it is: pid, host "daemon", socket, artifacts dir,
                          the Marbles version it runs (`marbles`), start time
  marbles.sock            the Unix socket it answers on, owner-only (mode 0600)
  marbles.db              the Marbles database (SQLite, WAL mode, with its
                          -wal and -shm files): every workspace's id, root,
                          config, firstSeen, lastSeen, and whether it is hosted;
                          every workspace's tasks, by workspace id, with each
                          change they committed and which observers completed it;
                          and, by workspace id, its workflow Runs, Execution Runs
                          and their observations, retention gaps, each schedule's
                          cursor and occurrences, each monitor's state, the
                          triggers agents created, each agent turn's usage, its
                          artifact and sandbox records, its agent grants, the
                          approvals waiting in the feed, its harness activities,
                          and which engine delivers its task changes; and the
                          machine's and each workspace's provider configuration,
                          with the key instance identities are digested with.
                          Readable by its owner only (mode 0600), as provider
                          settings can hold secrets
  daemon.log              stdout and stderr of a process a client started;
                          `marbles daemon` prints to its own terminal instead
  settings.json           global dashboard preferences (the theme), shared by
                          every workspace; the one file meant to be edited by hand
  <workspace-id>/         one directory per workspace, below
```

Recovery records sit beside the state root, in
`~/.foundry/processes/<pid>.json`: what Foundry processes started and is
still running, with the process that started it, so a start after a crash
stops what an engine that is gone left behind.

```text
~/.foundry/marbles/<workspace-id>/
  output/<runId>.jsonl    append-only output for marbles watch
  locks/process           pid of a program hosting this workspace itself, when one
                          claims it; the Marbles process's engine generations
                          claim none, since two are alive at once during a switch
  locks/process.break     transient: the process taking over a dead holder's lock
  process.json            what that program is: pid, host "worker", source, start time
  worktrees/              temporary worktrees cut by `withWorktree`
```

Files an earlier Marbles kept here and the database now holds
(`providers.json` and `identity.key` at the root; `agent-grants.json`,
`agent-approvals.json`, `harness-activities/`, `locks/tasks` and
`locks/providers` in a workspace's directory) are ignored, not imported,
and left as they are.

### Agent identity

Grants and agent-created triggers are kept under the agent's id: its `name`,
else the top-level `const` it is assigned to, else a digest of its prompt
(of its source, for an agent defined by a function). Renaming an agent
gives it a new id, and so does editing the prompt of one with neither a
`name` nor a `const`. Its earlier grants are then asked for again, and the triggers it
created keep firing but leave its `list_automations`. A trigger also belongs
to the session that created it: `list_automations` shows only the calling
session's own.

### Record writes

Records in the Marbles database are written in transactions, so a
concurrent reader never sees half of one. What a record holds as JSON is
kept as JSON gives it back: `-0` reads back as `0`, a property holding
`undefined` is left out, and a value JSON would not give back as it is
(NaN, an infinity, `undefined` in an array, a function) is refused.
Output journals are append-only. Lock files are created in place
(below). Run files and JSON records an earlier Marbles wrote are not
read. The persisted `config` field keeps
its existing spelling and records the authoring folder or single-module path.
A workspace is recorded in the database when it is attached to the Marbles
process (`marbles`, `marbles run`, `marbles enqueue`, or
`marbles daemon attach`), which sets
`hosted: true`, and by a program that hosts it itself; `list`, `status`,
`sessions`, `watch`, a task read, and anything under `--dry-run` leave an
empty state root empty. Only a process holding `locks/process` at the state
root creates the database and applies the migrations its Marbles ships:
the Marbles process, which holds it while it runs, or another writer of a
workspace's state, which takes it only while it makes the database
current: a program hosting a workspace itself, as it starts, and a task
change from the CLI or the MCP server with no Marbles process running. A
Marbles process can still start beside either once that moment has passed.
When another process holds the lock, such a writer waits up to five
seconds for the database to be current and otherwise fails. The engine
generations, and the CLI and the MCP server while a Marbles process runs, write only to
a database that is there and current. `status`, every task read, and every
other reader open it read-only: they never create, migrate, or change it,
and never switch its journal mode. A reader that meets the last writer
closing at the moment it opens can leave an empty `marbles.db-wal`; it
holds nothing, and readers and the Marbles process pass over it. A database whose
migrations are behind or ahead of the reading Marbles, or differ from the
ones it ships, is refused with an error that says which. The daemon, its
engine generations, and the CLI hold it at once: a writer waits up to five seconds for
another process's write to finish. A handle that waited past that, and
so failed with SQLite's busy error, opens a fresh connection before it
runs anything else, because the driver (`@libsql/client` 0.18) leaves the
failed one unable to commit; the failed operation is not retried, and a
refused commit is rolled back. `hosted` goes back to `false` when
`marbles daemon detach` or a client of the process detaches the workspace.

### Tasks

A workspace's tasks live in the Marbles database, scoped by the workspace
id, with each change they commit, written in the same transaction, and the
record of which observers completed it. Detaching a workspace keeps them.
A `tasks.json` left in a workspace's directory by an earlier Marbles is
ignored, not imported, and left as it is, like the other JSON state the
database replaced.

Any number of processes read and write a workspace's tasks at once: the
engine generations hosting it, a program hosting it itself, and the CLI and the MCP
server. A change takes the database's write lock for its whole
read-check-write, so two processes changing one workspace never lose
either's update; one whose token went stale meanwhile is refused with
`revision_conflict`. A task command with no Marbles process hosting the workspace opens the
database itself for that one command. A read (`tasks list`, `ready`,
`get`, `deps`, and the MCP tools that read) opens it read-only, and without
a database finds no tasks and creates nothing. A change is a writer, and
with no Marbles process running makes and migrates the database under
`locks/process`, as a program hosting a workspace does. Under `--dry-run`
the tasks are in memory and nothing is written.

Every change fact a workspace's stores commit (its tasks, workflow Runs,
artifacts, sandbox containers, agent sessions and workspace catalogue) is
written to its change log, `marbles_changes`, in the same transaction as the
change, at the next position of the workspace's counter in
`marbles_change_logs`, with the run that made it, if one did. Positions
follow commit order and are never given twice. Each observer's place is a
row of `marbles_observers`, by workspace, source and name.

When an inner observer calls `context.propagate()`, Marbles first rejects
immediately if that delivery has already stopped. Otherwise it resolves the
nearest registered ancestor workspace in `marbles_workspaces` by strict
ancestor root lookup (whether hosted or unhosted, skipping any workspace
excluded by the state-directory acceptance check so propagation continues to
the next accepted ancestor) and delegates to one atomic operation on the target
workspace's `ChangeLog` (one SQLite transaction, or one synchronous block in
memory). Inside that atomic operation, Marbles verifies that the propagating
row still exists in the propagating workspace's own log (`fromPosition` above
that workspace's `marbles_change_logs.compacted` watermark; for multi-hop
forwarding, the intermediate workspace's own row while keeping the original
origin)—rejecting with an `Error` naming the workspace and position if that row
is no longer retained. It then reads the target workspace's retention policy
from `marbles_change_logs.retention` (persisted when delivery starts, defaulting
to seven days) and checks `marbles_observers` for at least one **live**
observer on that nearest outer workspace and source whose `from` column is
`"inner"` or `"all"` and whose `seen_at` is within that retention window (the
same liveness rule compaction uses). If none exists—including when the outer
workspace has never been hosted, declares only local observers, or removed its
inner observer longer ago than the target retention window—`propagate()`
appends nothing and returns `{ propagated: false, reason: "no-listener" }`; it
stops at the nearest outer workspace and does not skip to a farther ancestor.
When a live listener exists, Marbles checks and records the deduplication key
`(scope, origin_scope, origin_position)` in `marbles_propagations` in the same
transaction as the `marbles_changes` insert (which retains `origin_scope`,
`origin_position`, and `origin_root` for delivery filtering, origin context,
and multi-hop forwarding). Compacting the outer workspace's `marbles_changes`
does not remove rows from `marbles_propagations`, so duplicate protection
outlives outer compaction; a key is pruned from `marbles_propagations` only
once the origin workspace compacts across `origin_position` and no other
workspace still retains a propagated copy in `marbles_changes` (in-memory logs
follow the same key lifetime and tag each log instance with a unique generation
so a re-created inner log cannot collide with its predecessor's keys; keys from
an origin workspace that never compacts again are not reclaimed). Each new
propagated append also prunes up to a bounded batch of 64 expired rows in the
target workspace's `marbles_changes` under that target log's own retention
policy, so an unhosted outer workspace with a recently seen listener cannot
accumulate rows indefinitely without imposing unbounded compaction work on the
inner handler. A newly declared observer starts at the current head and does
not receive earlier rows, and changing `from` on an existing observer updates
`marbles_observers.from` while keeping its stored position without replaying
earlier rows. Local-only observers skip propagated rows and advance their
cursors past them so they never hold back outer log compaction.

One engine delivers a workspace's changes to its observers at a time: the
one whose claim the workspace's row of `marbles_delivery_claims` holds,
from its start until it stops. A claim is a transaction that reads the row
and takes it; a claim whose process has exited holds nothing. A second
host of the same workspace files its observers, reads and writes the
workspace, but prints `[observe] not delivering here`, and takes delivery
over within a second of the first letting go, each observer from the place
the first left it. An observer's place moves only from where it was read,
so two deliverers never move one back.

Delivery is at least once per observer: a handler that completed but
whose place was not saved runs again. A handler that throws, or runs past
its time limit, keeps its place and is tried again after a backoff; other
handlers go on, each observer on its own. A call past its limit keeps its
observer waiting until it settles, which `marbles_observers.stuck_since`
records. A host that stops waits ten seconds at most for the calls in
flight; their observers keep their places. The
delivering host is woken at once by a change made in its process and
notices one made in another within a second. When it stops, or its
process exits, a host that was refused delivery takes it over within a
second and delivers what was written meanwhile.

Facts committed more than a week ago that every observer holding them
back has completed are removed by every running host, every ten minutes,
whether it delivers or not and whether or not it declares any observer: a
workspace that observes nothing keeps a week of history, not all of it. A
host removes them in bounded steps, each one short transaction, so no
pass holds the write lock long however old the log is; it needs no claim,
and two hosts compacting at once only leave each other less. Every
observer a running host declares holds them back, whatever it is doing,
waiting behind another host included, and so does one any host declared
in the last week. An observer's place never moves past removed facts in
silence: the write that moves it records the range in `missed_from` and
`missed_through`. Every write to an observer's place, failure or stuck
mark holds only while its writer still holds the workspace's delivery
claim, in the same statement; a refused write is printed and dropped. A
host that declares no observer never claims delivery.

An engine without the host's database records only what it keeps there:
one that opens its own for a state dir records its tasks, Runs and
sessions, not its artifacts, containers or catalogue, which it keeps in
memory; under `--dry-run` only its tasks, in memory. It says at start which
observers it hands nothing.

Known limits: a workspace's rows stay in the database after its directory
or checkout is deleted, and after it is detached. A host that keeps the
database open while another Marbles migrates it further refuses every
write from then on with an error saying so; restart it with the newer
Marbles. Until then, if it is the one delivering, it keeps the delivery
claim: each new fact runs its observers again, and their places cannot be
recorded.

Text the database cannot give back intact is refused before anything is
written: a title, description, id, or time holding U+0000, or a lone
surrogate (not well-formed UTF-16). The error names the field. Metadata and
tags are JSON and keep such characters.

### Sessions

A workspace's agent sessions live in the Marbles database, scoped by the
workspace id: the `@foundry/agents` session tables, and Marbles' own
`marbles_session_revisions`, one row per session record with a revision
that every change to the session raises, written in the same transaction.
A message moved to another session raises both. A session's row starts
when its record is put, even if messages were written under its id first. Usage
recovery, `marbles sessions` and `status` list a workspace's sessions
through it. Detaching a workspace keeps them. A `sessions/` directory left
in a workspace's directory by an earlier Marbles is ignored, not imported,
and left as it is, like `tasks.json`. Its sessions behave as if their files
had been removed: they are not listed; a session a suspended run or a host
recorded before starts afresh under its id, without its history; a
deferred approval kept for one is dropped when the engine starts; and usage recovery counts one that a run or a
usage record still names as an unreadable usage record.

Any number of processes write a workspace's sessions at once. A change is
one transaction that takes the database's write lock for its whole
read-check-write, so two processes appending to one session keep both
messages, and a change that fails writes nothing, however many sessions it
touches. Creating a session under an id that already exists returns the
existing one. `marbles sessions` and `status` read the database read-only,
and without one find no sessions and create nothing. Under `--dry-run`
sessions are in memory and nothing is written.

Text the database cannot give back intact is refused before anything is
written: an id, role, status or title holding U+0000, or a lone surrogate.
The error names the field. A message's parts and metadata are JSON and
keep such characters.

Known limits: nothing prunes sessions or their revisions, so a workspace's
sessions stay in the database after its directory or checkout is deleted,
and after it is detached. Messages written under an id with no session
record are not listed, so usage recovery does not see them. Each turn
reads its session's whole history, and a commit that puts messages reads
where each is filed first, about 150 ms for a thousand.

### Run output

`output/<runId>.jsonl` is the stream read by
[`marbles watch <runId>`](/marbles/reference/cli#enqueue-and-watch-a-background-run).
A persisted engine creates a journal for each run, including agent and
workflow runs launched through [MCP](/marbles/reference/mcp). The MCP
`runId` is the engine's run ID, not an agent-session ID.

The journal starts with the run ID, name, and owner PID. Text records carry
agent text, workflow `stream.write` and `exec` output, and step lifecycle
messages. The final record contains the terminal status and rendered result
or error, after execution, publication, cleanup, and the run persistence attempt
finish.
Raw `console.log` and process stdout are not part of this journal.

The writer appends newline-delimited JSON. A watcher reads complete records,
keeps an incomplete final line until more bytes arrive, and follows new
output without modifying state. Completed output remains readable after the
owner exits. If the owner disappears before recording an ending, the watcher
reads the run's Execution Run from the Marbles database before it calls the
run lost. A run recorded as suspended or queued is waiting to be resumed or
started, and one recorded as running under a live owner has been taken
over; the watcher
keeps following either one, through the new owner's start record, to its
ending. A run recorded as completed, failed or cancelled ends the watch with
that status, once the watcher has read whatever the journal holds by then.
Otherwise, or without a database, the watcher reports that the run lost its
owner. A journal that has no readable start record two seconds after the
watcher opened it is reported as such. The watcher never restarts or resumes
the run.

These journals are output history, not replay checkpoints or a persistent
job queue. A host pruning a settled Execution Run removes its workflow run
file and output journal together. The CLI has no automatic retention policy.
`--dry-run` and other in-memory engines write no journal. Runs saved before this feature have no
output history to reconstruct. A failed journal write warns the owner;
execution can still finish even when its output cannot be saved.

### Run records

What Marbles keeps beside each Run (`marbles_workflow_runs`) contains:

- **ledger**: what each step opened, by step path and call position. The
  session a step's first `agents.session` returned, the sandbox its first
  `sandboxes.start` returned, and so on. On replay the same call at the same
  position returns the recorded thing.
- **literals**: the input each node was locked with when the run started.
  A recovered run executes against these, whatever a rebuilt tree or an
  edited module would give.
- **session**: the run's own session id. Agent sessions opened in the run
  are children of it.

### Artifact storage

Declared artifacts and feed entries are records in the Marbles database,
scoped by workspace id; their bytes live outside the per-workspace
directories, in the artifact store under the Foundry home
(`~/.foundry/artifacts`):

```text
~/.foundry/artifacts/
  workspaces/<workspace-id>/blobs/   file bytes, one immutable file per blob
```

A `records.json` an earlier Marbles left there is ignored. An engine with
no database (a script no host loaded) keeps its artifacts in memory.

### Resources and workspaces

Runs, sessions, artifacts and sandbox containers are resources:
each is kept once, by its kind's store, under the workspace that created it
(its owner), which it belongs to for good. `marbles runs share` (likewise `sessions` and
`artifacts`) shows a run, session or artifact in another registered
workspace as well, a row of `marbles_resource_workspaces`; `unshare` removes
the row and
never the resource. A sandbox container cannot be shared. `status`, the
resource listings (`runs`, `sessions`, `artifacts`, `sandboxes`)
and the dashboard read a workspace's view: what it owns and what is shared
with it, or with `--all` (the dashboard's `g`, the Feed's "All
workspaces") every workspace's. Neither shows another workspace's
resources while that workspace's state directory under the state root is
a link. On the dashboard this workspace's runs and
triggers are live, from its engine; another workspace's are read from the
database at most every two seconds, its triggers from their schedules, cursors and latest occurrences
(`scheduling_schedules`, `scheduling_cursors`, `scheduling_occurrences`)
and pending monitor launch (`marbles_monitor_states`), and offer no control there. A run or artifact
its store deletes takes its shares with it in the same transaction. Sharing
or unsharing an artifact records `artifact.shared` or `artifact.unshared`,
naming the other workspace, in the owner's change log in the share's own
transaction; only the owner's observers see it.

Links are derived, never read: `<workspace root>/.marbles/artifacts/<id>/<path>`
for an artifact the workspace owns, and `artifacts/@<owner>/<id>/<path>` for
one shared with it, point at the blob file holding each of its files. Each
id and owner is percent-encoded as UTF-8, uppercase letters and a bare `.`
or `..` included, so no two names collide on any file system, none starts
with `@`, and `decodeURIComponent` gives the name back. A file the database holds inline, or in chunks, has no link.
`marbles artifacts relink` reconciles the directory with the database: it removes
the links Marbles made (those pointing into the artifact store) that should
not be there and makes the missing ones; anything else is left and
reported, and `.marbles/.gitignore` keeps the directory out of git. Before
each call that makes or removes anything, its directory is checked with
`lstat` to be a directory and not a link, and with `realpath` to be inside
the real `.marbles`; one that is not refuses the links under it, which are
reported. Directories are made one level at a time and entries removed one
at a time, never a tree, and after each one is made its parent is checked
again and what was made removed if the parent has left `.marbles`. The
runtime has no calls relative to an open directory, so a process that can
write inside the workspace can still swap a checked directory for a link
between a check and the call after it: a creation through it is undone, a
removal cannot be. Once a workspace has a `.marbles/` directory, each
artifact write is followed after it lands (a write inside a transaction
once the outermost one commits): the artifact is relinked in its owner and
every workspace it is shared with, and unlinked elsewhere, each workspace
on its own. A link that cannot be made, or whose name is too long, is
reported and never fails the write. Every rebuild and update of a
workspace's links, in any process, holds `.marbles/.lock` and reads what
each link should be from the database under it, right before it renames a
new link into place, so a keeper held up never puts back what a newer
commit replaced. A store whose commits land only with a transaction its
host owns is refused (`HostBoundStoreError`), since nothing says when that
transaction commits or rolls back.

### Execution Runs

An Execution Run record is written when its run is queued, before it
starts, and at each change after. A launch's input is kept on the queued
record, so it must be plain JSON: `null`, booleans, strings, finite
numbers, arrays, and plain objects. A function, symbol, bigint, `Date`,
`Map`, class instance, cycle, non-finite number, or `undefined` in an array
is refused when the run is launched, and nothing is recorded. The run gets a
copy of what was recorded, whether its queue lets it in at once or a later
process lets it in again, so a caller that changes its input object after
launching changes nothing.

Each observation is a row of its own beside its run's record, so
recording one costs the same however many the run has; recording one again
by its id replaces it and moves it last. A record or observation that is
not one (a missing field) is skipped with a warning; the run itself still
loads.

A launch with a `source` looks for a run of the same name and source and
records a new one in one database transaction, so two engines sharing the
database start it once. `.enqueue(input, { key })` on a step or workflow,
`step.enqueue(name, input, { key })` and `workflow.enqueue(...)`, and
`marbles enqueue <name> --key <key>` launch with the key as the `source`.

`get`, `list` and `gaps` on `engine.executions` answer from the engine at
once: what it changed, and what it last read of other processes' runs, at
start or at the latest `subscribe`. Subscribing reads the database again,
so a fresh subscription's snapshot carries what other processes wrote or
pruned since; their changes are not announced between subscriptions.

Pruning removes a settled run's own files (a workflow's Run and output
journal) before its record. A failure, or an exit in between, leaves the
settled record for a later prune to retry. Each removal and its scope's
retention gap are written in one transaction, so two processes pruning at
once never count one removal twice.

When a workflow's Run suspends or resumes, its Execution Run's status is
written in the Run's own commit. A settle is written by the engine after
the Run's; a process that exits between the two leaves the record to the
next start, which settles it as the Run says.

A built-in tool call is observed as `denied` only when the live result was
produced by the Agents compiler's authorization refusal. Provenance is tracked
by object identity outside the JSON payload; business output with the same
shape remains `complete`. Serialized/replayed results do not acquire refusal
provenance from their data. CLI harnesses report explicit refusal outcomes.

## What survives a restart

Every change to a workflow Run is committed to the Marbles database as it
is made, with what the run's scope recorded (its ledger, each node's
literal input, its session) and the engine that owns it. Its Execution Run
is written as it changes, and a suspension or a resume lands in the same commit
as the Run's own, so the database always says whether a run is waiting or
working.

When the engine starts it lists the settled Runs as history, and the
suspended ones too. A suspended Run belongs to no engine: any engine of
the workspace can answer its question or resume its pause, and the
answered Run waits in the queue, owned by none, for a live engine that
registers its definition and is not retiring. That engine starts it,
takes over its Execution Run in the same moment, and replays the body
from the Run's checkpoint and the answers given so far, against the
recorded sessions and artifacts. The question stays open on the Feed
across a stop and a restart, and an engine that can answer questions
puts the questions of every suspended Run it can resume on the Feed when
it starts. A `--dry-run` host persists nothing and resumes nothing it did
not start.

The Marbles process hosts every registered workspace in one engine
generation at a time, and starts the next on a source or installation
change, a reload, or the death of the current one. The next generation
loads every registered workspace up to engines not yet started; one that
does not load leaves a working generation in place. The refused load keeps
watching outside files the previous generation read. Restoring one of those
files can trigger a fresh load even if the failed candidate never read it.
Then the current generation retires: it dispatches no occurrence and starts
no delivery again, and its run queue retires in one write that hands each of
its queued runs, but the queued children of its running ones, to the next
generation's process and refuses new top-level launches. It starts no queued
run again but the children of its running ones. The next
generation starts and runs the queued ones it was handed. A queued agent
dispatch reopens its saved session when the new engine starts the turn.
The retired generation finishes its running runs untouched, on the code it
loaded, and exits without waiting for its suspended ones; an answer to
one, from either generation, resumes it on the current one.

Every run, workflow or host task, is one job of the workspace's
`@foundry/queue`, from the moment it is launched: queued, running,
suspended and how it ended are what the queue recorded, and an Execution
Run adds only what Marbles observed of it (its observations and progress).
A run left running by a process that died is never run again: an engine
that starts marks it `interrupted`, and one left queued is taken over and
run in its original order. Results already committed stay in the
database, but a step that had not ended is not resumed; `status` marks
a Run whose owner exited while it ran as orphaned. A new launch does not
reuse its step results.

A stored record that cannot be read is skipped with a warning and costs
only that run.

## Scheduling and overlap

Local file coordination uses the [Lib file-lock helper](https://github.com/Francois-Esquire/foundry/blob/main/packages/lib/src/file-lock.ts).
Its PID ownership applies to one host, not a distributed worker pool.

The foreground loop runs each schedule on its cadence. An interval schedule
is due one interval after its previous run settled, timed from that run's own
settle time and kept in the schedule's cursor, so a restart keeps the
cadence. It has at most one occurrence due at a time, however long the
process was away. Calendar slots are evaluated in machine-local time; after
downtime only the latest missed slot is dispatched, and a slot that comes due
while the previous run is still open is skipped.

Each due occurrence is claimed in the database before it is dispatched, so two
processes never dispatch the same occurrence twice. Its id is the run's
idempotency key: a process that stopped after launching the run and before
recording it does not launch it again. `marbles run <key>` and
`marbles run <definition-name>` launch the target at once and record no
occurrence. Two schedules with different keys are claimed separately even when
they target the same workflow.

### Lock ownership and repair

The one lock left on disk, `locks/process`, the claim of the Marbles
process on the state root and of a program hosting a workspace itself on
that workspace's directory,
is a file created exclusively with mode `0o600` that holds the owner's
pid; every other claim is a row of the Marbles database:

- A lock whose pid has exited is broken by one process at a time. That
  process creates `<lock>.break`, reads the lock again, removes it if it
  still names the same dead pid, removes `.break`, and then tries to create
  the lock; another process may create it first. A `.break` left by a
  crashed process stops anyone breaking that lock until it is removed.
- A lock file that is still empty (its creator has not written its pid yet)
  is left alone for 30 seconds; after that it counts as abandoned and is
  broken the same way.
- A lock file that holds anything else is never removed.
- A process releases a lock only while it still names that process, so a
  late release never removes a lock someone else has taken.

A process that finds `locks/<name>` held does not wait. It reports the
holder: `pid N`; `a process that is taking it now; retry` for a fresh empty
lock; `pid N, which has exited (if no process is taking the lock over,
remove <path>.break)` when a `.break` is in the way; or `an unknown process
(if none is running, remove <path>)` for a file that is neither.

### Monitor observations and delivery

Monitors are polled on their cadence. A poll compares what it sees with the
last recorded observation; the handler runs only when something changed, and
the observation is recorded only after the handler resolves, so a throwing
handler sees the same change again on the next poll. A launch the handler asked for
is recorded as `pending` and handed out on every poll until a start succeeds.
A target that is no longer registered fails one poll and is dropped; a started
run that later fails or is cancelled is not started again.

## Dry runs

Under `--dry-run` the workspace is hosted in the calling process, which
never touches the Marbles process, and nothing under the state root or the
artifact store is written, but for the SQLite side files a read of the
Marbles database may create or update (`marbles.db-shm`, `marbles.db-wal`). Sessions and the feed live in memory, monitor
observations live in the process, worktrees are cut under the system
temporary directory, and suspended runs are cancelled when the process quits. Step bodies still execute; see
[safety and limits](/marbles/reference/safety).
