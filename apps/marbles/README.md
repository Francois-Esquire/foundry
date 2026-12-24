# Marbles

Marbles is a standalone CLI for automations you write in TypeScript. Run
local commands, connect steps into workflows, react to changes, and add
coding agents where a task needs judgment.

[![npm: @foundry.sh/marbles](https://img.shields.io/npm/v/@foundry.sh/marbles?label=%40foundry.sh%2Fmarbles&color=1c1a17)](https://www.npmjs.com/package/@foundry.sh/marbles)

[Workflows](../../packages/workflows/README.md) records step results and
provides optional retries and durable waiting points.
[Agents](../../packages/agents/README.md) keeps conversations,
[Workspaces](../../packages/workspaces/README.md) provides files and Git
checkouts, and [Artifacts](../../packages/artifacts/README.md) keeps
versioned outputs. Marbles bundles these libraries.

## Install

Headless commands run on Node.js or Bun. The terminal dashboard requires Bun. Node's built-in type stripping accepts erasable TypeScript syntax. Use Bun for automations that contain enums, namespaces, or `.tsx` files.

```sh
bun add --global @foundry.sh/marbles
marbles --help
```

In your project, install the same package for editor types:

```sh
bun add --dev @foundry.sh/marbles
```

The checkout build installs no optional CLI SDKs by default. Codex and Pi talk directly to their CLIs on `PATH`; Claude Code requires the optional Agent SDK alongside Marbles in the same project or global install:

```sh
# Claude Code
bun add --global @anthropic-ai/claude-agent-sdk@0.3.330 @anthropic-ai/sdk@1.12.0
```

Omit `--global` for a project installation. Codex needs CLI 0.156.0 or newer.
Authenticate the corresponding CLI
and put it on `PATH`. Marbles detects installed CLIs (and the Claude Agent SDK for Claude Code) during
provider setup; after adding one, restart Marbles to review the newly detected provider.

Each package carries the docs and the agent skill for its own version.
`marbles docs` lists them and `marbles docs <topic>` prints one, offline.
`marbles skill install` copies the skill into `.agents/skills/marbles` and
`.claude/skills/marbles` in your workspace (`--global` for your home
directory).

The [installation guide](https://francois-esquire.github.io/foundry/marbles/get-started/installation)
covers editor types and optional capabilities. Features added after a
release may need an archive built from a checkout; contributors can
[build an archive](https://francois-esquire.github.io/foundry/marbles/contributing#build-a-distributable-package).

## Write one automation

Save this as `.foundry/marbles/inventory.ts` in your project:

```ts
import { feed, step, workspace } from "@foundry.sh/marbles";

export const inventory = step("inventory", async () => {
  const files = await workspace.files();
  feed.log(`Found ${files.length} files`);
  return { files: files.length };
});
```

`step("name", fn)` is a name plus a function. A step that needs settings uses
the longer form: `step("name").input(schema).do(fn)`.

From that project's root:

```sh
marbles list
marbles trigger inventory
```

The result contains the file count. This example needs no agent credentials
or sandbox runtime. The [quickstart](https://francois-esquire.github.io/foundry/marbles/get-started/quickstart)
continues with an edit-and-rerun cycle and result inspection.

## Keep a computed value

`durable(callback, dependencies?)` saves a successful result for reuse across
retries, scheduled executions, and engine generations. Supply an optional
name with `durable(name, callback, dependencies?)` to distinguish calls with
the same callback source.

```ts
import { durable, feed, run, schedule } from "@foundry.sh/marbles";

export const refresh = schedule("refresh")
  .every("5m")
  .do(async () => {
    const version = await durable(async () => {
      const result = await run.exec(["git", "rev-parse", "HEAD"]);
      return result.stdout.trim();
    });
    feed.log(`Saved version: ${version}`);
  });
```

A schedule can also take its callback directly with
`schedule(callback).every("5m")`. Existing `schedule(stepOrWorkflow)`
declarations continue to work.

The durable key combines the workspace and owning callback context, optional
name, callback source, and dependency values. Dependencies use structural
JSON values, with object keys sorted; fresh arrays with equal contents
produce the same key, and omitted dependencies equal `[]`. Earlier keys
remain reusable if dependencies return to an earlier value.

Use dependencies for captured inputs that should trigger recomputation.
Callback source does not include captured variables or the implementation of
imported functions. Results and dependencies must be plain JSON data;
results may also be `undefined`. Each caller receives its own result copy. Shared computation executes in its own
run frame; cancelling a waiting caller does not abort commands owned by that
computation. Resources acquired outside the durable callback retain their
original ownership.

Durable calls work in step and workflow bodies, function-defined agents,
schedule and monitor callbacks, and observers. Embedded hosts must provide
an asynchronous context runtime; Node and Bun entries install one. With a
persistent engine, values use its existing run store. Memory-only engines
keep values only for that engine's lifetime. Ordinary run-history pruning
preserves durable jobs, so saved keys accumulate until their state is removed.

Failed computations can be attempted again by a later call. After a crash,
the owning callback must reach the call again to supply its closure. An
external action can repeat if the process dies before its result commits;
use idempotency keys for actions that must tolerate retries.

## Pick a model by what is left

`agent.extend({ model?, provider?, settings? })` gives the same agent another
route or settings and keeps its ID, so approvals and triggers carry over.
`usage` reports each signed-in account's limits; Marbles registers the Claude
Code (`claude-code`) and Codex (`codex`) accounts from configured providers.
This step reviews on Claude unless its weekly window is used up:

```ts
import { agent, step, usage } from "@foundry.sh/marbles";

export const reviewer = agent({
  prompt: "Review the staged changes. Report findings without editing files.",
});

export const review = step("review", async () => {
  const claude = await usage.query("claude-code");
  const route = claude.weekly?.exhausted
    ? reviewer.extend({ provider: "codex" })
    : reviewer.extend({ provider: "claude-code" });
  const session = await route.session();
  return (await session.generate("Review the staged changes.")).text;
});
```

[Models and usage](https://francois-esquire.github.io/foundry/marbles/core/agents/models-and-usage)
covers what a snapshot holds, and
[Agents](https://francois-esquire.github.io/foundry/marbles/core/agents#choose-or-change-the-route-with-extend)
how `extend` merges settings.

An agent can also make the choice itself:
`agent(async ({ provider }) => ({ prompt, provider, skills, mcp }))` returns
its definition each time a session opens, so it can read `usage` and pick
the skills and MCP servers for its route. See
[defining an agent with a function](https://francois-esquire.github.io/foundry/marbles/core/agents#define-an-agent-with-a-function).

## Run locally

### MCP over STDIO

See the [MCP reference](../documentation/marbles/reference/mcp.md) for setup, tools,
arguments, and the launch-and-watch flow.

`marbles mcp` serves a single global MCP server over stdin and stdout—register
it once without `--source` or a hardcoded `cwd`:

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

From this checkout, without a build, run `bun --no-env-file
/absolute/path/to/foundry/apps/marbles/src/cli.ts mcp`.

The server is a thin stdio client for the running Marbles daemon: it loads no
source, opens no SQLite handle, starts no daemon, and attaches no workspace.
When no daemon is running, calls return a structured `daemon_not_running` error
naming `marbles start`. Once a daemon is running, it resolves your active
workspace per call from explicit `workspace` selectors (ID, directory/worktree
path, or unique directory name), optional `--source <path>`, MCP client `roots`
(reacting to `notifications/roots/list_changed`), or the working directory
(walking up subdirectories and normalizing git worktrees to their main
checkout). Durable reads (`workspaces`, `tasks`, `runs`, `sessions`,
`artifacts`, and `sandboxes`) work for any recorded workspace even when
stopped; live `definitions`, workspace config fields, task mutations,
`enqueue_workflow`, `dispatch_agent`, and `cancel_run` require a hosted `ready`
workspace (`not_hosted` or `not_ready` otherwise).

The server offers eight tools: `list`, `get`, `enqueue_workflow`,
`dispatch_agent`, `cancel_run`, `create_tasks`, `update_tasks`, and
`remove_task`. Each takes an optional `workspace` selector to address another
workspace instead of the resolved default; `list` of workspaces refuses it,
and `get` of a workspace accepts it as `id`.

`list` takes a `resource` (`workspaces`, `definitions`, `tasks`, `runs`,
`sessions`, `artifacts`, or `sandboxes`) and returns `{ items, total,
nextCursor? }`; pass `nextCursor` back as `cursor` for the next page. Its
`filter` takes only the keys its resource names: `kind` and `name` for
definitions; `status`, `parentId`, `tags`, and `ready: true` (open tasks
nothing holds back) for tasks; `status` (`queued`, `running`, `suspended`,
`completed`, `failed`, or `cancelled`), `name`, and `kind` (`agent` or
`workflow`) for runs, newest first. `depth` expands subtasks. `get` takes a
`resource` (`workspace`, `definition`, `task`, `run`, `session`, `artifact`, or
`sandbox`) and an `id` (optional for `workspace`), and returns `{ item }`.
`task`, `run`, `session`, `artifact`, and `sandbox` support ID-first lookup
without requiring `workspace`. A workspace's summary is read for any recorded
workspace; its `definitions`, `agents`, `schedules`, `monitors`, and
`observers` come once it is hosted and ready. A task's `dependsOn` and
`dependents` are read only when `fields` asks for them. Both tools take
`fields`, the top-level fields to return; the identity field (`id`, or `name`
for a definition) is always kept. A task's `revision` is the `expectedRevision`
token for `update_tasks` and `remove_task`. Tool refusals return `isError:
true` with `{ "error": { "code", "message", "hint?", "candidates?" } }`;
root-schema input validation failures are returned by the MCP SDK as
`isError: true` plain validation text before the handler runs.

`enqueue_workflow` takes `name`, optional `input`, and an optional nonblank
`key`, launches the step or workflow in the background, and returns its run
`id` with its current engine status. A second call with the same `name` and
`key` in the workspace returns the run already queued under it. Read a
definition's input schema with `get` (`resource: "definition"`) or `list`
(`resource: "definitions"`, `fields: ["inputSchema"]`). Schedules and monitors
are listed by `get` but are not addressable by `enqueue_workflow` or polled by
this server.

`dispatch_agent` starts an agent in the background and returns a run `id`,
`session`, and current status immediately after session setup. It accepts:

- `prompt`: the task to perform.
- `agent`: an optional declared agent ID. Omit it for an ad hoc agent.
- `instructions`: instructions for an ad hoc agent, or additional instructions
  appended to a declared agent's prompt.
- `model` and `provider`: overrides for the agent's route.
- `cwd`: working directory, resolved relative to the loaded workspace root.
  After following links it must be a directory inside the workspace root or
  inside one of the workspace's worktrees that Marbles created; any other
  path is refused.
- `maxTurns`: maximum model/tool steps for this task, rather than a target
  number of replies. The agent can finish earlier. Network models and local
  Claude Code support this limit. Claude Code accepts at most 100. Local
  Codex and Pi reject this option because their current adapters cannot
  enforce it; omit the option to dispatch them without a turn limit.
- `timeoutMs`: maximum execution time before cancellation is requested.
- `compaction`: optional automatic context compaction.
- `session`: the `{ id, model, provider }` returned by an earlier dispatch,
  to continue that conversation. Wait for that dispatch to finish first.

For example, call `dispatch_agent` with:

```json
{
  "agent": "reviewer",
  "prompt": "Review the changes and report any bugs.",
  "maxTurns": 10,
  "timeoutMs": 120000
}
```

Both launch tools return acknowledgements with run metadata only, even
when status is already `completed`. Read final results through `get` with
`{ "resource": "run", "id": "the-returned-run-id" }` for status, final
`text`/`output`, or an `error`, or follow a run live with `marbles watch
<id>`. Status follows the engine: `queued`, `running`, `suspended`,
`completed`, `failed`, or `cancelled`. `cancel_run` takes the same `id` and requests cancellation.
Dispatched runs belong to the engine generation that started them, so
closing the MCP connection ends only the server and leaves them running.
`get` reads the run's stored records, so any server for the same
workspace finds it, and a later generation still finds it after a source
reload or `marbles stop`, once a Marbles process hosts the workspace
again. Its saved output stays watchable.

### Trigger and watch a run

`marbles trigger <name> [--input <json>]` runs one step, workflow, schedule,
or monitor in the foreground, waits for it, and prints its output and result.
Add `--async [--key <key>]` to put one step or workflow on the workspace's
queue in the Marbles process, starting the process when none runs, and exit at
once. Its run ID is the only line on stdout, so a script can keep it
(`id=$(marbles trigger build --async)`); a line on stderr says what was
queued. `--key` enqueues the definition once per key, the key
`run.enqueue(definition, input, { key })` and `run.enqueue(name, input, { key })`
match too: a later trigger with the same key prints the first run's ID, whatever
became of it. Pass `--json` to any data command (such as `workspaces`, `list`,
`trigger`, `tasks`, `start`, `stop`, `settings`, or resource commands) for
structured JSON on stdout.

After `marbles trigger --async` or either MCP launch command returns, wait for the
result in one CLI call:

```sh
marbles watch <runId>
```

For this source checkout, without a build:

```sh
bun --no-env-file apps/marbles/src/cli.ts watch <runId>
```

`watch` replays earlier output, follows new output, prints the result and
terminal status, and exits. A run still waiting in its queue has no output
yet; `watch` says so and waits for it to start. It reads saved output across workspaces under
the Foundry home, so it needs neither the original working directory nor
`--source`. Give it the same `FOUNDRY_ROOT` as the MCP server if you moved it.
It never imports configuration or starts an engine. Multiple watchers can
follow the same run independently.

Persisted engines append output to
`<state>/output/<runId>.jsonl`. This includes agent text,
workflow `stream.write`/`exec` output, and step lifecycle messages. Raw
`console.log` and process stdout still belong to the owning process's
stderr. Completed output remains watchable after that process exits.
Output from runs started before this feature has no saved journal to watch.
Output files have no retention policy yet.

The watcher exits with code 0 on completion, 1 on failure or cancellation,
and 130 when interrupted. Interrupting the watcher does not cancel the run.
If the owner disappears without recording an ending, the watcher reads the
run's Execution Run from the Marbles database before it gives up. A run
that is suspended or queued, or running under a live owner, is still being
handed over, and the watcher keeps following it to its new owner's ending.
A run recorded as completed, failed or cancelled ends the watch with that
status. Otherwise, or without a database, the watcher reports that the run
lost its owner rather than waiting indefinitely. A journal with no
readable start record two seconds after the watcher opened it is reported
as such.

Diagnostics and the workspace's status lines go to stderr; stdout carries MCP
messages only. The server runs in a child process whose stdout is stderr,
so whatever it and the processes it starts print to stdout goes to stderr
too. The server exits when stdin closes, when the
`marbles mcp` process that started it exits, when it receives SIGHUP, SIGINT
or SIGTERM, or when writing a response to that process fails. Shutdown takes a few seconds at most. A task call that does not
finish in time is cut off, and the server is killed if it still runs. A
Marbles process that hosts the workspace keeps hosting it, and several MCP
clients can use one process at once. Set `FOUNDRY_ROOT` to use a separate
Foundry home (each home has its own process).

### Dashboard

`marbles`, with no command, attaches the workspace to the Marbles process,
which starts its schedules and monitors, and opens a dashboard on it;
`marbles </dev/null` attaches it and follows its status lines instead.
Either way the triggers keep running after the command exits, until
`marbles stop`. `marbles trigger <name>` runs one step, workflow,
schedule or monitor now, waits for it, prints its output and result, and
exits; `marbles trigger` with no name opens nothing. The dashboard
lists every workspace the process hosts (`w` moves between them) and can
answer questions; a run that asks waits on the Feed for one. Source edits bring up the next
engine generation on their own.

The interactive dashboard opens in Control Room. Its header names five
destinations: Dashboard, Runs, Library, Usage and Diagnostics. Press `Ctrl+K`
(or `⌘K` when your terminal forwards it) to find a page, run, step, or
resource. Before you type, Command K lists the runs that need you first.
Use `Space` to preview a match, `Enter` to open it, and `Esc` to go back.
Use `w` to pick a workspace or Global. Global shows work across the process.
Switch to the owning workspace to control a run. Usage and inventory stay
scoped to the connected workspace.

On the dashboard, `Tab` moves between Activity and In progress. In a narrow
terminal it swaps the two lists. Use `←` and `→` to filter Activity. Press
`Space` to expand or fold a post, `Enter` to read or answer it, or `r` to
open its linked run. Pending approvals appear first. When you return to
Activity, new posts since the previous visit are marked for that visit.
The terminal tracks this per scope for the current session.
Runs puts the runs that need you first, then failures, live work, the
queue and finished runs. Horizon lists upcoming triggers.

The Marbles Wizard explains what Marbles sees and proposes a next step.
Open it with Ask the Wizard in Command K, or `Shift+W` from help or on a
failed or blocked run, where it starts with that run. It separates what it
observed from what it infers, and changes nothing until you approve with
`y`. `Esc` returns to where you were.

Open a run and select a step with `↑`, `↓`, and `Enter`. Indentation shows
parentage. Bars share a time axis and appear only for measured intervals.
Press `o` for the run or step overview, timing and usage. Inside a step,
`←` and `→` move between steps. Use `[` and `]` for input,
output, logs, and the stream. Press `s` to steer a live agent or send a line
to a process. When several targets accept input, use `Tab` to choose one.
Press `i` to open a pending question or approval. The stream shows a bounded
window of output. Leaving the step closes the reader and work continues.

Use `Shift+S` to open Settings. Dark and Light apply the Control Room palette
across setup, the dashboard, inspectors and status. Classic Dark and Classic
Light keep the earlier colors available. `Shift+L` opens Diagnostics.

The terminal binds to one Marbles client. It holds navigation, drafts,
display buffers and pending requests. The process owns execution, Feed
decisions and resource records. The terminal derives each view from client
snapshots, streams and queries. Textbook supplies its own example data.

### Engine generations

The Marbles process hosts every registered workspace in one engine
subprocess, a generation, and keeps clients connected to itself, so a
dashboard, or `marbles` with its output piped, follows its workspace across generations. An
edit to any workspace's source, a change to the Marbles installation, or
a client's reload, starts the next generation. It must load every
registered workspace; when one does not load, the error is shown on that
workspace and the running generation carries on as it was. Once it has
loaded, it takes over at once: schedules and monitors carry on from where
they were, by their key, and the runs waiting in a queue or suspended on a
question move to it. The previous generation starts nothing new; it
finishes the runs it has running, whole, then exits, and with none it
exits at once; a run of it that suspends on a question meanwhile moves to the
current generation as it suspends, which answers it. Each schedule occurrence
and each task change is handled by one generation only. A generation that dies
is replaced after a pause that doubles from 1 second up to 30 while
replacements keep failing, and the next one's start puts its runs right.
What counts as a change is any file under a workspace's root (but
`node_modules`, `.git` and build output), whether a load read
it or not, and any file a load or a run read outside it, as it was before
the generation loaded or when it read it. An answer is applied only by the
generation that holds its run at that moment; one that reaches another is
passed on. `marbles workspaces`
lists the live generations.

Everything Marbles keeps is under one Foundry home, `$FOUNDRY_ROOT`, else
`~/.foundry`; moving the home moves all of it, and nothing moves on its own:

```text
<home>/
  marbles/                    the state root, readable by its owner only
    marbles.db                the Marbles database, readable by its owner only, with its
    marbles.db-wal, -shm      SQLite side files while a process has it open
    marbles.sock              the Marbles process's socket, its owner's only
    locks/process             the Marbles process's claim on the state root
    process.json              who holds that claim, for `marbles workspaces`
    daemon.log                what a Marbles process started in the background prints
    settings.json             preferences, the one file meant to be edited by hand
    output/<runId>.jsonl      each run's output, for `marbles watch`
    <workspace-id>/
      worktrees/              git worktrees cut for its steps
  processes/<pid>.json        what Foundry processes started and is still running, with
                              the process that started it, so a start after a crash
                              stops what an engine that is gone left behind
  artifacts/
    workspaces/<workspace-id>/blobs/   each artifact's bytes
```

The database holds the rest, for every workspace: its record, tasks and
their recorded changes, agent sessions, workflow runs and Execution Runs,
trigger state, automations, usage facts, artifact and sandbox records, the
workspace catalogue, agent grants, deferred approvals, harness activities,
who delivers its task changes, and the machine's and each workspace's
provider configuration with the identity key. Provider settings can hold
secrets, which is why the database is its owner's only. The Marbles process
creates the state root mode 0700 and tightens an existing one to that when
it starts, claims `locks/process` at the state root and listens on `marbles.sock`
beside it, so a second Marbles process for the same home is refused with
the holder's pid. `marbles start` ensures the background Marbles process is
running, hosts this workspace in it, and exits; `marbles stop` stops the
process and every workspace it hosts; and `marbles stop --workspace` stops
hosting only this workspace, so it is not started again at boot. `marbles workspaces`
shows the process and which workspaces it hosts (and `marbles workspaces get <id|dir>`
inspects one workspace). Pass `--json` to any data command for structured JSON output
on stdout (bypassing interactive TUI views such as `marbles workspaces`).

### Resources and workspaces

Marbles stores workspaces, tasks, runs, sessions, artifacts and sandbox containers
in SQLite. Each ID is unique within its resource kind. You can look up a resource
from any workspace, for example with `marbles runs get <id>`. A task and a
session can use the same ID.

Tasks, runs, sessions, artifacts and sandboxes record the workspace where they
were created. For runs, sessions, artifacts and sandboxes, `list` defaults to the
current workspace. Use `--workspace <id|dir>` to select another or `--all` to
list them together. `marbles artifacts get <id> --file <path>` writes one
file's current content to stdout, and `--include blobs` adds each file's
on-disk blob path to the file list. Feed posts are not listed as artifacts, though
`artifacts get` still resolves a post by its ID. The dashboard's
run and trigger lists show this workspace's own (live),
and `g` shows every workspace's; another workspace's runs and triggers are read
only there, as are its Feed questions.

## Embedding and execution

`@foundry.sh/marbles/lib` exports the portable host layer—`Engine`, `Catalog`,
durable run records, statuses, tasks, and in-memory stores—for bundling hosts
such as Works. Built-in provider plugins and factories live under
`@foundry.sh/marbles/providers/*` (`claude-code`, `codex`, `gateway`, `pi`,
`vercel`), and CLI harness SDKs load only when those harnesses run.

Hosts register work with `engine.task` and launch it with `engine.launch` or
`engine.run`. Every launch is a job of the engine's `@foundry/queue` from the
moment it is launched, in a named FIFO concurrency pool with a configurable
limit and no length limit; a long-lived task belongs in a pool of its own whose
limit is `Infinity`, so it never holds a bounded one. Source files configure
pools with `export default defineConfig({ pools: { review: 2 }, pool: "review" })`.
Pool limits are positive integers or `Infinity`. Hosted and script engines use
limit 4 in `default`; raw engines use 1. Awaiting an enqueued run holds the
caller's place; use `run.invoke(...)` inline or separate pools. `engine.executions` reads
and follows the runs and their model-turn, tool-call and host observations. Task
sessions and borrowed sandbox handles stop with the task; closing a borrowed
handle leaves its container with its owner.

The `spawned` option (`Engine`, `hostWorkspace`, `HostedWorkspaces.open`)
names the directory of those recovery records; the SDK's `Marbles` passes the
one below itself. The engine reads them from there when it starts and before a
sweep retries a gone process's runs, and records each command a step runs on
the host (`exec`) only when it has one. Records are written to
`$FOUNDRY_ROOT/processes`, else `~/.foundry/processes`, by Marbles and by the
bundled models, agents and usage packages (the Claude Code and Codex CLIs, MCP
servers over stdio, usage probes), so a host that passes `spawned` should pass
that directory, or what it records is not stopped after a crash. Under a test
runner that sets `VITEST`, nothing is recorded unless `FOUNDRY_ROOT` is set.

## Loading workspace source

Marbles loads workspace ES modules natively on Node.js (via
`module.registerHooks`) and Bun (via `Bun.plugin`), with no native
parser binding or TypeScript compiler required at runtime. Export steps,
workflows, agents, schedules, monitors, observers, and providers (`export const
...`) so Marbles collects them into the workspace catalog. CommonJS workspace
modules (`.cjs`) are refused; use ES modules (`.ts`, `.mts`, `.js`, `.mjs`).
The interactive TUI dashboard currently requires Bun, while headless commands
(`list`, `trigger`, `watch`, `workspaces`, `tasks`, `runs`, `sessions`,
`artifacts`, `sandboxes`, `start`, `stop`, `mcp`, `settings`, `help`) run
natively on both Node.js and Bun.

Every load evaluates again each module and data file its source reaches
by path. Neither Node nor Bun unloads ESM modules from memory, so the Marbles
process starts a new engine generation on a source edit, and the old one's
exit reclaims them.

## Documentation

| Need | Read |
| --- | --- |
| Operate the dashboard and approvals | [Marbles UI](https://francois-esquire.github.io/foundry/marbles/get-started/marbles-ui) |
| Understand definitions, runs, resources, and durability | [Concepts](https://francois-esquire.github.io/foundry/marbles/concepts) |
| Build an issue-driven development cycle | [Software Factory](https://francois-esquire.github.io/foundry/marbles/use-cases/software-factory) |
| Look up commands or authoring options | [CLI](https://francois-esquire.github.io/foundry/marbles/reference/cli) and [API](https://francois-esquire.github.io/foundry/marbles/reference/api) |
| Operate or troubleshoot the runtime | [State](https://francois-esquire.github.io/foundry/marbles/reference/operations/state), [security](https://francois-esquire.github.io/foundry/marbles/concepts/security), and [remote execution](https://francois-esquire.github.io/foundry/marbles/reference/operations/remote) |
| Host or develop Marbles | [Embedding](https://francois-esquire.github.io/foundry/marbles/reference/embedding/engine) and [Contributing](https://francois-esquire.github.io/foundry/marbles/contributing) |

For terminal UI development, see the [stories guide](stories/README.md).
