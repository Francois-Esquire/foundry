---
title: Marbles MCP Server
description: Drive a hosted Marbles workspace over STDIO with marbles mcp to inspect tasks, enqueue workflows, dispatch agents, and track run status.
sidebar:
  label: MCP server
date: 2026-11-12
lastModified: 2027-01-01
---

The Marbles MCP server is a thin stdio client for a running Marbles daemon. It
manages nothing: it never starts the daemon, never opens SQLite directly, never
attaches a workspace, and runs no source or trigger itself. External agents can
list workspaces, inspect durable state (tasks, runs, sessions, artifacts, and
sandboxes), and, while the Marbles daemon hosts the workspace, inspect its
loaded configuration and definitions, manage tasks, enqueue workflows, dispatch
agents, and cancel runs. Both workflow and agent dispatches return a run `id`
without waiting for completion.

## Start the server

Register `marbles mcp` once globally—no `--source` path, `cwd`, or per-project
registration is required.

In Claude Code:

```sh
claude mcp add --scope user marbles -- marbles mcp
```

Or in an MCP JSON config:

```json
{
  "mcpServers": {
    "marbles": {
      "command": "marbles",
      "args": ["mcp"]
    }
  }
}
```

From a Foundry checkout, without a build, use `bun` as the command and
`--no-env-file`, `/absolute/path/to/foundry/apps/marbles/src/cli.ts`, and
`mcp` as the arguments.

The example uses the common `mcpServers` configuration shape. Adapt the
client configuration as needed, keeping the same command and arguments.
Optional `--source <path>` pins the default workspace to a specific module or
directory; without it, the daemon resolves the active workspace per call from
MCP client `roots` (reacting to `notifications/roots/list_changed`), the server's
working directory (walking up subdirectories and normalizing git worktrees to
their main checkout), or, for unmatched read queries, the sole hosted workspace
(or the sole recorded workspace when none are hosted; pass an explicit
`workspace` selector to avoid the fallback). See
[project discovery](/marbles/reference/operations/project).

Starting the server does not load `--source` or touch the database. Every tool
connects to the running Marbles daemon (`start: false`). When no daemon is
running, calls return a structured `{ error: { code: "daemon_not_running", message, hint } }`
refusal without starting one. Once a daemon is running, what each tool needs:

- Durable reads (`list`/`get` for `workspaces`, `tasks`, `runs`, `sessions`,
  `artifacts`, and `sandboxes`) are served by the running daemon for any
  recorded workspace, even when that workspace is stopped or unhosted.
  `get` (`resource: "workspace"`) degrades to the recorded summary when the
  workspace is not hosted or not ready, unless config fields were explicitly
  requested.
- Live and mutating operations (`list`/`get` for `definitions`, `create_tasks`,
  `update_tasks`, `remove_task`, `enqueue_workflow`, `dispatch_agent`, and
  `cancel_run`) require the daemon to host the workspace and have it `ready`.
  Otherwise they return a structured `{ error: { code: "not_hosted" | "not_ready", message, hint } }`
  refusal. Host the workspace with `marbles start`, `marbles`, or
  `marbles trigger <name>` first.

The server connects to the Marbles daemon lazily and reconnects on subsequent
calls, so a daemon started or restarted while the MCP session stays connected
is picked up automatically. The daemon's current engine generation loads the
source; an edit starts the next generation, which takes over once it has
loaded. The workspace's schedules and monitors run in the current generation,
never in the MCP server.

The server keeps everything under the base directory `FOUNDRY_ROOT` names, as the
[CLI](/marbles/reference/cli#flags) does. Diagnostics go to stderr; stdout
carries MCP messages only. The server runs in a child process whose stdout is
stderr, so whatever it and the processes it starts print to stdout goes to
stderr too.

## Tools

| Tool | Arguments | Result |
| --- | --- | --- |
| `list` | `resource` (`"workspaces"`, `"definitions"`, `"tasks"`, `"runs"`, `"sessions"`, `"artifacts"`, `"sandboxes"`), optional `filter`, `fields`, `cursor`, `limit`, `workspace` | A paginated `{ items, total, nextCursor? }` list of the requested resource. Use `resource: "tasks"` with `filter: { ready: true }` for open tasks nothing holds back. |
| `get` | `resource` (`"workspace"`, `"definition"`, `"task"`, `"run"`, `"session"`, `"artifact"`, `"sandbox"`), `id`, optional `fields`, `depth` (tasks), `include` (artifacts), `workspace` | `{ item }` for one resource. An artifact's `files` are `[{ path }]`; pass `include: ["blobs"]` to add each file's on-disk `blob` path. Request `fields: ["dependsOn", "dependents"]` on a task for its relations in a single snapshot; `resource: "workspace"` includes source path, definitions, agents, schedules, monitors, and observers when hosted and ready. |
| `enqueue_workflow` | `name`, optional `input`, optional `key` (non-blank idempotency key), optional `workspace` | Enqueues a named workflow or step and returns `{ id, kind, name, status }`. |
| `dispatch_agent` | `prompt`, optional agent and execution options below, optional `workspace` | Starts agent work and returns `{ id, kind, name, status, session }`. |
| `cancel_run` | `id`, optional `workspace` | Requests cancellation and returns the current run item shape. |
| `create_tasks` | `tasks`, optional `workspace` | Atomically creates one or more tasks (with optional local `key` references for `parentId` and `dependsOn`). |
| `update_tasks` | `updates`, optional `workspace` | Atomically updates one or more tasks (fields, status, `requireReady`, `parentId`, `dependsOn`, `expectedRevision`). |
| `remove_task` | `id`, optional `expectedRevision`, optional `workspace` | Removes a single leaf task not in use and drops its dependency edges. |

Every tool except `list` (`resource: "workspaces"`) takes an optional `workspace`:
an id, directory/worktree path, or unique directory name from `list`
(`resource: "workspaces"`). `get` (`resource: "workspace"`) accepts the same
selector as `id` (or resolves the active workspace when `id` is omitted). When
`workspace` is omitted on other tools, the daemon resolves it from `--source`,
MCP client roots, or the server's working directory (including subdirectories
and git worktrees); ID-first `get` lookups for `task`, `run`, `session`,
`artifact`, and `sandbox` resolve directly by ID when unambiguous. Durable
reads reach any workspace recorded in the daemon's Marbles directory; live
definitions, dispatch, cancellation, and task mutations require the workspace
to be hosted and `ready` (`not_hosted` or `not_ready` otherwise).

Dispatch responses are acknowledgements, even if their status is already
`completed`. They contain no final `output`, `text`, or `error`; call `get`
(`resource: "run"`) for those fields. Dispatch never waits for result finalization.

Tool results contain JSON in an MCP text content block. Unknown targets and
rejected arguments return `{ error: { code, message } }` refusals. An accepted
run can still fail during execution; inspect it with `get` (`resource: "run"`)
or watch it to its end.

`enqueue_workflow` addresses definition names, not schedule or monitor
keys. Use `list` (`resource: "definitions"`) for the available names and input
schemas. It does not tick a schedule, poll a monitor, or start a trigger loop.

## Enqueue and watch a workflow

Call `enqueue_workflow` with the name and input matching your source:

```json
{
  "name": "count",
  "input": { "extension": ".ts" }
}
```

The response includes an `id`. Both dispatch tools use the engine's run ID;
an agent's session ID identifies its conversation and is separate.

Wait for either kind of run in a single command:

```sh
marbles watch <runId>
```

From the source checkout, without a build:

```sh
bun --no-env-file apps/marbles/src/cli.ts watch <runId>
```

The watcher replays earlier output, follows new output, prints the result
and terminal status, then exits. A run still waiting in its pool has no
output yet; the watcher says so and waits for it to start. It needs no source path and can run from
another working directory. If you set `FOUNDRY_ROOT` for the MCP server,
set the same for the watcher. See [watching runs](/marbles/reference/cli#enqueue-and-watch-a-background-run)
for exit codes and interruption behavior.

## Agent options

`dispatch_agent` accepts these fields:

| Field | Meaning |
| --- | --- |
| `prompt` | Required task text. |
| `agent` | Optional declared agent ID from `get` (`resource: "workspace"`). Omit it for an ad hoc agent. |
| `instructions` | Instructions for an ad hoc agent, or instructions appended to a declared agent's prompt. Without either, an ad hoc agent uses a short task-completion prompt. |
| `model`, `provider` | Override the agent's configured model route. Otherwise use its route or the engine default. |
| `cwd` | Working directory, resolved relative to the loaded workspace root. After following links it must be a directory inside the workspace root or inside one of the workspace's worktrees that Marbles created; any other path is refused. |
| `maxTurns` | Positive integer limiting model/tool steps. The agent can finish earlier. Network models and local Claude Code support it; Claude Code accepts at most 100. Local Codex and Pi reject this option because their current adapters cannot enforce it. Omit it to use their own loop defaults. |
| `timeoutMs` | Positive integer execution timeout in milliseconds, at most 2,147,483,647. Expiry requests cancellation and reports a failed run. |
| `compaction` | Optional boolean forwarded to session context-compaction settings. Omit it to use the session defaults. |
| `session` | The `session` an earlier dispatch returned, passed back unchanged, to continue that conversation. Its `instance` field lets the session resume only on the provider instance it ran on. Wait for its earlier run to finish first. |

For example:

```json
{
  "agent": "reviewer",
  "prompt": "Review the changes and report any bugs.",
  "provider": "claude-code",
  "maxTurns": 10,
  "timeoutMs": 120000
}
```

`maxTurns` limits SDK model/tool steps for network providers and the native
loop for Claude Code. It does not ask the
server to send repeated follow-up prompts or force that many replies.
Continue a conversation by making another dispatch with its `session`.
Concurrent dispatches cannot use the same active session in one engine generation.

## Status, cancellation, and lifetime

Pass the returned run ID to `get` (`resource: "run"`) or `cancel_run`:

```json
{ "resource": "run", "id": "the-returned-run-id" }
```

```json
{ "id": "the-returned-run-id" }
```

Statuses follow the engine: `queued`, `running`, `suspended`, `completed`,
`failed`, or `cancelled`. MCP spells the engine’s `complete` status `completed`.
Cancellation through the engine or MCP appears in the same run record.
Cancellation is a request; keep reading status until the run settles.
Code inside workflow bodies must honor the context's `signal` to stop its
external work. Cancellation cannot undo completed side effects.

A dispatched run belongs to its workspace's engine. Closing stdin, ending the
`marbles mcp` process, SIGHUP, SIGINT or
SIGTERM, or a failed write of a response ends the server and nothing else. Shutdown takes a few seconds at
most; a task call that does not finish in time is cut off. The Marbles process keeps hosting the workspace, its triggers
keep running, and runs already dispatched run to completion. Several MCP
clients can run at once against one process. `get` (`resource: "run"`) and
`cancel_run` go to the generation that owns the run. The returned run ID still works
after queued or suspended work moves to a new generation. A queued agent
dispatch reopens the same saved session when the new engine starts the
turn. The lookup also accepts other workflow run IDs the engine knows,
including runs started by a schedule, by `engine.launch`, or by an
`enqueue`. Host task runs use
their separate task controls. The
[output journal](/marbles/reference/operations/state#run-output) stays on disk, and
its files have no automatic retention policy yet.

`marbles stop` ends the process and every workspace it hosts;
`marbles workspaces` shows the process and which workspaces are hosted. Remote
transport is outside this iteration.
