---
title: MCP server
description: Launch workflows and agents over STDIO, then watch their output by run ID.
---

The Marbles MCP server reads and writes a workspace's stored state and
drives a running Marbles process. It manages nothing: it never starts the
process, never attaches a workspace, and runs no source or trigger itself.
This holds under `--dry-run` too.
External agents can list workspaces, read or change the workspace's tasks,
and, while the Marbles process hosts the workspace, inspect its loaded
configuration, enqueue workflows, dispatch agents, read run status, and
cancel work. Both workflow and agent dispatches return a run `id` without
waiting for completion.

## Start the server

`marbles mcp` starts the server. Configure your MCP client to launch it:

```json
{
  "mcpServers": {
    "marbles": {
      "command": "marbles",
      "args": ["mcp", "--source", "/absolute/path/to/project/.foundry/marbles"]
    }
  }
}
```

From a Foundry checkout, without a build, use `bun` as the command and
`--no-env-file`, `/absolute/path/to/foundry/apps/marbles/src/cli.ts` and
`mcp` as the first arguments.

The example uses the common `mcpServers` configuration shape. Adapt the
client configuration as needed, keeping the same command and arguments.
`--source` accepts a single module or a directory. Without it, the server
looks for `.foundry/marbles` under its working directory, with the CLI's
legacy `marbles.config.ts` fallback. See [project discovery](/marbles/reference/project).

Starting the server finds the `--source` workspace without running its
source. It starts without a source too: the task tools still work, and the
tools that need a host name the missing source. What each tool needs:

- The task tools work with or without a running Marbles process, for the
  server's own workspace and any workspace recorded under the state root.
  The Marbles process, when it hosts the workspace, answers them; otherwise the server
  opens the stored tasks for that one call and gives them up, the same as
  `marbles tasks`. Calls sent together take turns.
- `list` (`resource: "workspaces"`) lists what the Marbles process hosts. Without one, it
  lists the workspaces kept under the state root, each `stopped`. The
  server's own workspace is always listed. `get` (`resource: "workspace"`) degrades
  to the offline summary when the workspace is not hosted or not ready, unless
  config fields were explicitly requested.
- `list` (`definitions`, `runs`), `get` (`definition`, `run`),
  `enqueue_workflow`, `dispatch_agent`, and `cancel_run` need a running Marbles
  process that hosts the workspace and has it `ready`. Without one they return
  a structured `{ error: { code, message } }` refusal that says
  `marbles daemon attach` hosts it. Host the workspace with `marbles daemon attach`,
  `marbles`, `marbles run <name>`, or `marbles enqueue <name>` first.

The server joins the Marbles process on each call and leaves it after, so
a process started or stopped while the server runs is seen by the next
call. The process's current engine generation loads the source; an edit
starts the next generation, which takes over once it has loaded. The
workspace's schedules and monitors run in the current generation, never in
the server.

The server also accepts `--dry-run`, and keeps everything under the Foundry home `FOUNDRY_ROOT` names, as the [CLI](/marbles/reference/cli#flags) does.
Diagnostics go to stderr; stdout carries MCP messages only. The server
runs in a child process whose stdout is stderr, so whatever it and the
processes it starts print to stdout goes to stderr too.

Under `--dry-run` the server still hosts nothing and loads no source. It
joins no Marbles process, even one that hosts the workspace, and writes
nothing. [Tools](#tools) says what each tool does then. A dry run of a
workflow goes through `marbles run <name> --dry-run`.

## Tools

| Tool | Arguments | Result |
| --- | --- | --- |
| `list` | `resource` (`"workspaces"`, `"definitions"`, `"tasks"`, `"runs"`), optional `filter`, `fields`, `cursor`, `limit`, `workspace` | A paginated `{ items, total, nextCursor? }` list of the requested resource. Use `resource: "tasks"` with `filter: { ready: true }` for open tasks nothing holds back. |
| `get` | `resource` (`"workspace"`, `"definition"`, `"task"`, `"run"`), `id`, optional `fields`, `depth` (tasks), `workspace` | `{ item }` for one resource. Request `fields: ["dependsOn", "dependents"]` on a task for its relations in a single snapshot; `resource: "workspace"` includes source path, definitions, agents, schedules, monitors, and observers when hosted and ready. |
| `enqueue_workflow` | `name`, optional `input`, optional `key` (non-blank idempotency key), optional `workspace` | Enqueues a named workflow or step and returns `{ id, kind, name, status }`. |
| `dispatch_agent` | `prompt`, optional agent and execution options below, optional `workspace` | Starts agent work and returns `{ id, kind, name, status, session }`. |
| `cancel_run` | `id`, optional `workspace` | Requests cancellation and returns the current run item shape. |
| `create_tasks` | `tasks`, optional `workspace` | Atomically creates one or more tasks (with optional local `key` references for `parentId` and `dependsOn`). |
| `update_tasks` | `updates`, optional `workspace` | Atomically updates one or more tasks (fields, status, `requireReady`, `parentId`, `dependsOn`, `expectedUpdatedAt`). |
| `remove_task` | `id`, optional `expectedUpdatedAt`, optional `workspace` | Removes a single leaf task not in use and drops its dependency edges. |

Every tool except `list` (`resource: "workspaces"`) takes an optional `workspace`:
an id from `list` (`resource: "workspaces"`), defaulting to the server's own
workspace. The task tools (`list`/`get` with `resource: "tasks"`/`"task"`,
`create_tasks`, `update_tasks`, and `remove_task`) reach any workspace recorded under the state root, even one whose
checkout is gone; an id with no record is a refusal. A symlink under
the state root is not a record, and the server's own workspace is refused
when its state directory is a symlink. The hosted tools reach a workspace only
through the Marbles process that hosts it: an id that is not hosted returns
`{ error: { code: "not_hosted", message } }`, and a workspace that is not `ready`
returns `{ error: { code: "not_ready", message } }`.

Under `--dry-run`, `list` (`resource: "workspaces"`) names only the server's own
workspace, as `stopped`. The task tools answer from memory for that workspace and
refuse any other id. `list` (`definitions`, `runs`), `get` (`definition`, `run`),
`enqueue_workflow`, `dispatch_agent`, and `cancel_run` return a refusal that names
`marbles run <name> --dry-run`.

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
[output journal](/marbles/reference/state#run-output) stays on disk, and
its files have no automatic retention policy yet.

Under `--dry-run` the server runs nothing. Its in-memory tasks end with
the connection.

`marbles daemon stop` ends the process and every workspace it hosts; `marbles
status` shows the process and which workspaces are hosted. Custom artifact
tools, sandbox tools, and remote transport are outside this iteration.
