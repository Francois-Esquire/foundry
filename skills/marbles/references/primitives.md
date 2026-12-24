# Primitives

> Generated for offline use from `apps/documentation/marbles/core/workflows/index.md`, `apps/documentation/marbles/core/triggers/index.md`, `apps/documentation/marbles/core/runtime/index.md`, `apps/documentation/marbles/core/agents/index.md`, `apps/documentation/marbles/core/environments/index.md`, `apps/documentation/marbles/core/tasks.md`, `apps/documentation/marbles/core/artifacts.md`. Do not edit this copy; edit the documentation and run `bun run --cwd apps/marbles knowledge:sync`.

## Workflows

A `step` owns one piece of work. A `workflow` gives a set of steps a name,
launch input, and an optional shared execution environment. Each stage
receives the results of the stages before it as typed input.

Exports in this pillar: `step`, `workflow`.

### How steps and workflows fit together

- **[Steps](https://francois-esquire.github.io/foundry/marbles/core/workflows/steps).** Declare typed work with
  `step("name", fn)`, `.do()`, or one-command `.exec()`, retries, and timeouts.
- **[Composition](https://francois-esquire.github.io/foundry/marbles/core/workflows/composition).** Wire steps in
  series or in parallel, nest workflows, configure shared run environments,
  and read `workflow.results`, `workflow.sessions`, and `workflow.stats`.

### Choose what belongs in a step

Make an operation a child step when its result, failure, or progress should be
visible on its own. Keep ordinary calculations inside a step body. Make a group
of steps a `workflow` when you want to launch it directly and also use it
inside larger workflows.

There are no race, branch, or loop combinators. Write a workflow as a chain of
`.next(...)` and `.parallel(...)` stages, or as one body with
`workflow("name").do(async (input) => ...)` that awaits steps in ordinary
TypeScript. A workflow with no input can use the short form
`workflow("name", async () => ...)`.

### Run, enqueue, or nest

The same definition can be composed into a workflow, executed inline, or queued
as an independent run:

| Form | Separate run? | Waits? | Use it for |
| --- | --- | --- | --- |
| Nest as a stage: `.next(review)` or `.parallel({ review, tests })` | No, a node in this run | The parent waits | Work whose result the parent needs, visible in the run tree. |
| `await run.invoke(review, input?)` | No, runs inside the caller | Yes | Inline helper calls inside a step or observer. |
| `await run.enqueue(review, input?, { key? })` | Yes, a top-level run | No | Handing off work from an observer or a step. |
| `await run.enqueue("review", input?, { key? })` | Yes, a top-level run | No | Handing off work by name without importing the definition. |

Nest a workflow when the parent needs its result and cancellation should stay
coupled. Enqueue a workflow when the work should outlive the code that started
it, such as an approval flow that waits for hours.

`run.enqueue(...)` admits a run on the engine and resolves with
`{ id, result }` before the run finishes. Keep `id` to inspect it later with `run.get(id)`, or
await `result` for its output. An unawaited `result` never raises an unhandled
rejection. Input that fails the schema rejects `enqueue` before the run is
queued.

### Enqueue once per key

Pass `{ key }` to start at most one run per definition name and key:

```ts
import { run } from "@foundry.sh/marbles";

const { id } = await run.enqueue(
  build,
  { task: task.id },
  { key: `build:${task.id}` }
);
```

Marbles matches `(definitionName, key)` across every engine sharing the
workspace store. A second enqueue with the same name and key returns the first
run's `{ id, result }` regardless of its state (`queued`, `running`,
`suspended`, `complete`, `failed`, or `cancelled`). The second call's input is
ignored.

Choose the key from what should happen once:

- **Once per task.** `key: task.id`, or `` key: `build:${task.id}` `` when
  several definitions serve one task.
- **Once per attempt:** When a task can be retried after failure or revision,
  include a counter that advances each time:
  `` key: `build:${task.id}:attempt-${attempt}` ``. Reusing a key after a failed
  run returns that failure instead of starting a new run.

A blank key throws, and a key requires a named definition registered in the
workspace catalog. `run.enqueue` and
`marbles trigger <name> --async --key <key>` share the same key space.

### Enqueue by name

`run.enqueue(name, input?, options?)` looks up a registered step or workflow
by name when called, so one module can trigger another without importing it.

Save the build as `.foundry/marbles/package-build.ts`:

```ts
import { run, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const packageBuild = step("package-build")
  .input(z.object({ commit: z.string() }))
  .do(async ({ commit }) => {
    const built = await run.exec(["bun", "run", "build"], {
      throwOnError: false,
    });
    return { commit, ok: built.exitCode === 0 };
  });
```

and the release, which never imports it, as `.foundry/marbles/release.ts`:

```ts
import { feed, run, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const release = step("release")
  .input(z.object({ ref: z.string() }))
  .do(async ({ ref }) => {
    const resolved = await run.exec(["git", "rev-parse", "--verify", ref]);
    const commit = resolved.stdout.trim();
    const { id, result } = await run.enqueue<{ commit: string; ok: boolean }>(
      "package-build",
      { commit },
      { key: `package-build:${commit}` }
    );
    feed.log("Building", commit, "in run", id);
    const build = await result;
    return { build: id, released: build.ok };
  });
```

Run `marbles trigger release --input '{"ref":"main"}'`. The release resolves
`main` to a commit, enqueues `package-build` keyed by that commit, and awaits
its result. Releasing the same commit again reuses the build.

- **One key space.** By-name enqueues, enqueues by definition, and CLI
  `--async --key` share one key per definition name.
- **Typing.** By-name input is checked by the target's schema at launch. Pass a
  type argument for the output, such as
  `run.enqueue<{ ok: boolean }>("package-build")`.

### Enqueue from a step

Inside a step body, enqueueing records the run in the step's replay ledger. A
replayed body (after `run.ask` or a pause) receives the same run back for the
same definition at that call position. The ledger covers replay, not a retried
attempt. Pass a `{ key }` when a step with `retry` must enqueue only once.

Awaiting a separately enqueued run holds the caller's pool slot. Use
`run.invoke(...)` for inline work, or route the enqueued definition to a
different pool in [Configuration](configuration.md#concurrency-pools).

## Triggers

Triggers are how behavior happens without you typing a command. Marbles gives
you three trigger primitives covering every reason an automation starts:

| Trigger | Driven by | Typical job |
| --- | --- | --- |
| [`schedule`](https://francois-esquire.github.io/foundry/marbles/core/triggers/schedules) | **Time** (calendar slots & intervals) | Nightly reviews, weekly reports, periodic heartbeats, inline scheduled callbacks. |
| [`monitor`](https://francois-esquire.github.io/foundry/marbles/core/triggers/monitors) | **The world** (file globs & HTTP URLs) | Watch docs or configs for edits, patrol upstream releases or status pages. |
| [`observe`](https://francois-esquire.github.io/foundry/marbles/core/triggers/observers) | **Workspace state** (committed events) | Dispatch ready `tasks`, react to failed runs, react to shared artifacts or new sessions. |

Exports in this pillar: `schedule`, `monitor`, `observe`.

### Export to register

Every trigger must be exported (`export const ...`) at module top level.
Unexported schedules, monitors, and observers are never registered and produce a
load warning in `marbles list`:

```ts
import { monitor, observe, run, schedule } from "@foundry.sh/marbles";

export const nightly = schedule(audit).at({ hour: 2 });
export const docsWatch = monitor("docs/**/*.md").name("docs").every("5m").do(handleDocs);
export const onFailure = observe(run, handleFailure, { types: ["run.failed"] });
```

### How triggers connect to the daemon

Triggers run continuously whenever the workspace is hosted by the Marbles daemon
(`marbles` or `marbles start`). You can also test any schedule or monitor on
demand with `marbles trigger <key>`, or inspect all registered triggers and
observers with `marbles list` and `marbles workspaces`.

Trigger continuity is distinct from [run durability](https://francois-esquire.github.io/foundry/marbles/concepts/durability):
a later poll, clock tick, or event starts a new run or handler call, while a
retry repeats a failed attempt inside one run.

### Direct launch vs. the outer loop

Every trigger can either launch work directly or feed the workspace
[backlog](#tasks):

- **Direct launch** fits independent rituals, such as `schedule(weekly).at(...)`
  or a `monitor` given a workflow (`monitor(source).do(review)`).
- **Task-driven dispatch** fits work that should wait on dependencies, carry
  metadata, or stay visible in the backlog. Have a `schedule` or `monitor`
  call `tasks.create(...)` and let an `observe(tasks, ...)` handler enqueue
  runs with `{ key }`.

Start with:
- [Schedules](https://francois-esquire.github.io/foundry/marbles/core/triggers/schedules)
- [Monitors](https://francois-esquire.github.io/foundry/marbles/core/triggers/monitors)
- [Observers](https://francois-esquire.github.io/foundry/marbles/core/triggers/observers)

## Runtime

Marbles callbacks receive only their own data, with no `ctx` parameter to
plumb through helper functions. Instead, four ambient runtime exports bind
automatically to whatever run is currently executing:

| Export | Role |
| --- | --- |
| [`run`](https://francois-esquire.github.io/foundry/marbles/core/runtime/execution) | Control and inspect the active run (`exec`, `ask`, `invoke`, `enqueue`, `stats`, and metadata), plus query history (`get`, `list`). |
| [`durable`](operations.md#durable--bail) | Memoize a JSON-returning work block across retries, replays, callback schedules, and restarts. |
| [`bail`](operations.md#bail) | Fail a step immediately without triggering its retry policy. |
| [`feed`](https://francois-esquire.github.io/foundry/marbles/core/runtime/feed) | Post milestones, results, linked artifacts, and structured logs to the run and dashboard Feed. |

Exports in this pillar: `run`, `durable`, `bail`, `feed`.

### Works inside helpers automatically

Because `run`, `feed`, `durable`, and `bail` read the active async context, you
can call them inside plain TypeScript helper functions without passing a
context object:

```ts
import { feed, run } from "@foundry.sh/marbles";

export async function currentCommit(): Promise<string> {
  const result = await run.exec(["git", "rev-parse", "HEAD"]);
  const sha = result.stdout.trim();
  feed.log("Resolved commit", sha);
  return sha;
}
```

Any step that calls `currentCommit()` automatically gives it that step's
working directory (or worktree), sandbox, output stream, and cancellation
signal.

### Safe defaults outside a run

In observers or plain scripts where no run is active (`run.active === false`):

- Metadata getters (`run.id`, `run.path`, `run.signal`, `run.cwd`) return
  `null`, so patterns like
  `fetch(url, { signal: run.signal })` work everywhere.
- `run.sessions` returns an empty collection and `run.stats` returns zeroed
  counters.
- `run.get()` and `run.list()` still query run history, and `run.invoke()` /
  `run.enqueue()` start runs on the active host.
- `feed.log(...)` falls back cleanly to host logging.
- Run-only operations (`run.exec`, `run.ask.*`, `feed.post`) fail with a
  clear error if called outside a run.

Explore each piece:
- [Run controls](https://francois-esquire.github.io/foundry/marbles/core/runtime/execution)
- [Approvals & questions](operations.md#approvals--questions)
- [Durable & bail](operations.md#durable--bail)
- [Feed](https://francois-esquire.github.io/foundry/marbles/core/runtime/feed)

## Agents

An `agent` pairs instructions (`prompt`) with capabilities (`skills` and `mcp`
servers) and an optional model route. The workflow still decides when work
runs and what happens to its output; the agent supplies judgment inside a step
the way a command supplies a test result.

Exports in this pillar: `agent`, `prompt`, `skills`, `models`, `usage`.

### Declare a static agent

```ts
import { agent, skills, step } from "@foundry.sh/marbles";

export const reviewer = agent({
  name: "readme-reviewer",
  prompt:
    "Review README.md for clarity. Report findings without editing files.",
  skills: skills.load().pick("code-review"),
  mcp: [
    {
      id: "issues",
      transport: {
        args: ["--read-only"],
        command: "issues-mcp",
        kind: "stdio",
      },
    },
  ],
});

export const reviewReadme = step("review-readme").do(async () => {
  const reply = await reviewer.generate(
    "Which instructions need clarification?"
  );
  return reply.text;
});
```

- **Export to keep a stable ID.** Tool grants and agent-created triggers key
  off the agent's ID (`name`, else the export identifier, else a digest of its
  prompt). Exporting `reviewer` (or passing `name`) keeps its identity stable
  across prompt edits.
- **Single turn vs. multi-turn.** `reviewer.generate(input, turn?)` and
  `reviewer.stream(input, turn?)` run one turn on a fresh session. Use
  [`reviewer.session()`](https://francois-esquire.github.io/foundry/marbles/core/agents/sessions) for multi-turn
  conversations.
- **MCP servers.** Declared under `mcp`, exposing `<id>__<tool>` tools for the
  duration of each host session (sandbox sessions currently reject MCP
  servers).

### Choose or change the route with `extend()`

`reviewer.extend({ provider?, model?, settings?, input? })` returns a new agent
handle keeping the same ID, prompt, and skills:

```ts
const fastReviewer = reviewer.extend({
  provider: "codex",
  settings: { temperature: 0 },
});
```

`settings` deep-merge over the base agent's settings (`output` and arrays
replace whole). When `extend()` changes `provider` without also specifying
`model`, any inherited `model` from the previous provider is cleared
automatically. Because the ID is preserved, approved grants still apply on the
new route.

### Define an agent with a function

Pass a function (`agent(fn)` or `agent(name, fn)`) to build the agent
definition lazily whenever a session opens, which works well for reading live
[`usage`](https://francois-esquire.github.io/foundry/marbles/core/agents/models-and-usage), checking
[`models.available()`](https://francois-esquire.github.io/foundry/marbles/core/agents/models-and-usage), or tailoring
prompts per `input`:

```ts
import { agent, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const specialist = agent(
  "specialist",
  async (route, input?: { area: string }) => ({
    prompt: `Audit the ${input?.area ?? "general"} subsystem without editing.`,
    provider: route.provider,
  })
);

export const audit = step("audit")
  .input(z.object({ area: z.string() }))
  .do(async ({ area }) => {
    const reply = await specialist
      .extend({ input: { area } })
      .generate("List the top risks.");
    return reply.text;
  });
```

- Runs once per opened session (never at module load, never on `extend()`).
- `route` carries any `provider` or `model` locked by `extend()`, MCP dispatch,
  or session replay; returning a conflicting route fails the opening.
- `input` must be plain JSON (`extend({ input })` freezes a copy) and is
  recorded on `session.ref` for deterministic replay and resume.
- When creating deferred agents inside a helper factory, pass an explicit first
  `name` argument (`agent(\`reviewer-\${team}\`, fn)`) so each instance has its
  own ID.

### Structured output

Pass any Standard JSON Schema (such as Zod v4, ArkType, or Valibot with a JSON
Schema converter) directly to `output` in turn options or agent `settings` —
`reply.output` is validated and inferred directly from the schema:

```ts
import { agent, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const triage = agent({ prompt: "Triage issues for this repository." });

const verdict = z.object({
  labels: z.array(z.string()),
  severity: z.enum(["low", "medium", "high"]),
});

export const triageIssue = step("triage")
  .input(z.object({ issue: z.string() }))
  .do(async ({ issue }) => {
    const { output } = await triage.generate(issue, { output: verdict });
    return output;
  });
```

AI SDK `Output` adapters (`Output.object`, `Output.array`, `Output.choice`,
`Output.json` from `"ai"`) remain supported as well. Claude Code, Codex, and
direct API providers receive the schema and Marbles validates the parsed reply.

Explore the rest of this pillar:
- [Sessions](https://francois-esquire.github.io/foundry/marbles/core/agents/sessions)
- [Prompts and skills](https://francois-esquire.github.io/foundry/marbles/core/agents/prompts-and-skills)
- [Models and usage](https://francois-esquire.github.io/foundry/marbles/core/agents/models-and-usage)
- [Providers](configuration.md#providers)

## Environments

An environment decides where files live and where commands and agent sessions
execute. Marbles gives you two environment primitives:

| Export | What it represents |
| --- | --- |
| [`workspace`](https://francois-esquire.github.io/foundry/marbles/core/environments/workspaces) | A project directory on disk, with file inventory and Git worktree operations. |
| [`sandbox`](https://francois-esquire.github.io/foundry/marbles/core/environments/sandboxes) | An isolated container that mounts a workspace or boots from seed files. |

Exports in this pillar: `workspace`, `sandbox`.

### Choose the right environment

| Need | Use |
| --- | --- |
| Read or inspect the current project | `workspace` |
| Work on a sibling repository | `workspace({ path: "../website" })` |
| Isolate edits on a throwaway Git checkout | `worktree` policy in `defineConfig` / `workflow().config(...)`, or `worktree.create(...)` |
| Isolate command execution and network access | `sandbox(...)` configured on the run, workflow, or step |

### Shared run environments

You can set default environments at the workspace level in
[`.foundry/marbles/index.ts`](configuration.md#configuration) or per workflow via
`workflow().config(...)`:

```ts
import { sandbox, step, workflow, workspace } from "@foundry.sh/marbles";

const api = workspace({ path: "../api" });
const box = sandbox({ image: "docker.io/oven/bun:1-slim", mount: "." });

export const verify = workflow("verify")
  .config({
    workspace: api,
    worktree: { base: "main", cleanup: "on-success" },
    sandbox: box,
  })
  .next(runChecks);
```

Once configured on a run or workflow:

- `workspace`, `worktree.current`, `run.cwd`, and `sandbox.current`
  expose the active environment to every step and nested workflow.
- `run.exec(...)`, `step("name").exec(...)`, and `agent.session(...)` automatically
  inherit the active worktree directory and auto-drill into the active sandbox.
- A workflow's `sandbox: box` is lazily booted on first use and shared across
  steps in that workflow run. Pass `sandbox: false` in `defineConfig` (for
  example in CI) or in `run.exec(..., { sandbox: false })` to opt out.

Explore each piece:
- [Workspaces](https://francois-esquire.github.io/foundry/marbles/core/environments/workspaces)
- [Sandboxes](https://francois-esquire.github.io/foundry/marbles/core/environments/sandboxes)

## Tasks

`tasks` is the workspace's durable backlog, backed by
[Tasks](https://github.com/Francois-Esquire/foundry/blob/main/packages/tasks/README.md)
and stored in the Marbles database. Every process on the machine (steps,
observers, monitors, `marbles tasks`, and the MCP server) reads and writes the
same graph.

Exports in this pillar: `tasks`.

### Why tasks sit at the center of the outer loop

A single run ends; a **task** outlives its runs. A feature or incident might go
through triage, implementation, verification, human approval, and revision
across many separate runs. `tasks` models that durable unit of work, its
dependencies, and its tags, while [`observe(tasks, ...)`](https://francois-esquire.github.io/foundry/marbles/core/triggers/observers)
reacts whenever the graph changes and dispatches the next ready run.

### Creating and querying tasks

Every task has a `title`, optional `description`, `tags`, JSON `metadata` you
own, a `status` (`open`, `active`, `completed`, `cancelled`), and a `revision`
concurrency token:

```ts
import { tasks } from "@foundry.sh/marbles";

const epic = await tasks.create({
  title: "Ship v1",
  tags: ["release"],
  metadata: { target: "1.0.0" },
});

const verify = await tasks.create({
  title: "Run verification suite",
  parentId: epic.id,
  tags: ["checks"],
});

const publish = await tasks.create({
  title: "Publish package",
  parentId: epic.id,
  dependsOn: [verify.id],
  tags: ["release"],
});
```

| Method | Purpose |
| --- | --- |
| `tasks.create(input \| inputs)` | Create one task or an atomic batch (supports `parentId`, `dependsOn`, and local batch `key` references). |
| `tasks.get(id, opts?)` | Read one task (pass `{ depth }` to include nested subtasks). |
| `tasks.list(query?)` | List tasks filtered by `status`, `parentId`, or `tags: { all, any }`. |
| `tasks.ready(query?)` | Return `open` tasks with no unsettled dependencies, oldest first. |
| `tasks.update(id, patch)` / `tasks.update(entries)` | Atomically patch fields, tags, metadata (`null` deletes a key), status, `parentId`, or `dependsOn`. |
| `tasks.start`, `complete`, `cancel`, `reopen` | Lifecycle transitions over the same atomic store. |
| `tasks.move`, `addDependency`, `removeDependency`, `delete` | Graph and hierarchy mutations. |
| `tasks.availability`, `children`, `dependencies`, `getWithRelations` | Inspect readiness and graph edges. |

Call `tasks` inside steps, observers, monitors, or schedule callbacks. Marbles
refuses calls while a module is loading.

### Dependency graphs and optimistic concurrency

A dependency edge holds a task out of `tasks.ready(...)` until every dependency
has settled (`completed` or `cancelled`, so a cancelled dependency never
strands downstream work). Cycles and self-dependencies are rejected at write
time.

Because `tasks.ready(...)` is a read, another worker can claim the task or add
a dependency before your write lands. Claim work atomically with both
`expectedRevision` and `requireReady`:

```ts
import { step, tasks } from "@foundry.sh/marbles";

export const pickNext = step("pick-next").do(async () => {
  const { items } = await tasks.ready({
    limit: 1,
    tags: { all: ["triage"] },
  });
  const next = items[0];
  if (!next) return null;

  await tasks.start(next.id, {
    expectedRevision: next.revision,
    requireReady: true,
  });
  return next.id;
});
```

- A stale revision throws `TaskError` with code `revision_conflict`.
- A task that is no longer ready throws `TaskError` with code `not_ready`.

### Driving the outer loop with `observe(tasks, ...)`

Combine `tasks`, [`observe`](https://francois-esquire.github.io/foundry/marbles/core/triggers/observers), and keyed
[`run.enqueue`](#enqueue-once-per-key) to dispatch work
automatically. When a tag marks the stage a task is in, pass
`{ tags: ["review"] }` so the handler runs once for each task that gains the
tag; see
[React when a task gains a tag](https://francois-esquire.github.io/foundry/marbles/core/triggers/observers#react-when-a-task-gains-a-tag).

When dependencies gate the work, a task can become ready without its tags
changing. Observe every change and ask for what is ready:

```ts
import { observe, run, tasks } from "@foundry.sh/marbles";

export const dispatch = observe(tasks, async () => {
  const ready = await tasks.ready({ tags: { all: ["review"] } });
  for (const task of ready.items) {
    await run.enqueue(
      reviewWorkflow,
      { task: task.id },
      { key: `review:${task.id}` }
    );
    await tasks.start(task.id, {
      expectedRevision: task.revision,
      requireReady: true,
    });
  }
});
```

- Pass `task.id` in both the run input and the deduplication `key`. If a
  handler enqueues and then throws before returning, a retry sees the same
  `tasks.changed` event and gets the existing run back instead of launching a
  duplicate.
- Task IDs are globally unique across workspaces, and every task carries its
  owning workspace ID in `task.scope`.
- If a task can re-enter a stage (for example after review feedback), increment
  an attempt counter in `task.metadata` and include it in the key
  (`` `review:${task.id}:attempt-${attempt}` ``).
- When you don't want to import the workflow directly, enqueue by name with
  `run.enqueue("review", { task: task.id }, { key: ... })`.

Manage tasks from the shell with `marbles tasks`, or expose them to external
coding agents over the [MCP server](https://francois-esquire.github.io/foundry/marbles/reference/mcp). See
[The outer loop](https://francois-esquire.github.io/foundry/marbles/get-started/outer-loop) for a complete walkthrough.

Next: [Artifacts](#artifacts).

## Artifacts

An `artifact` is a named output that keeps its files and their history, backed by
[Artifacts](https://github.com/Francois-Esquire/foundry/blob/main/packages/artifacts/README.md).
Use artifacts for reports, verification evidence, generated files, and saved
state that must outlive a temporary Git worktree, sandbox container, or single
run.

Exports in this pillar: `artifact`.

### Declare and write an artifact

```ts
import { artifact, step, workspace } from "@foundry.sh/marbles";

export const weeklyReport = artifact({
  name: "Weekly report",
  type: "text/markdown",
});

export const writeReport = step("write-report").do(async () => {
  const files = await workspace.files();
  await weeklyReport.write({
    "report.md": `# Weekly report\n\nTracked ${files.length} files.\n`,
  });
  return { files: files.length };
});
```

- **Stable identity across runs.** Identity derives from the workspace and
  declared `name`. Keeping `name` stable means each run writes to the same
  artifact rather than creating an unrelated record.
- **Publish to the dashboard Feed.** Pass the artifact to
  [`feed.post({ artifact: weeklyReport, title, caption })`](https://francois-esquire.github.io/foundry/marbles/core/runtime/feed)
  when you want a summary entry in the dashboard Feed linked to what you just
  wrote. The post appears in the Feed, not in `marbles artifacts list`.
- **Provenance.** Writes inside a run automatically record the owning run and
  session IDs in metadata.

### The run's artifact

Every run has an artifact of its own, shared by all of its steps and created
on first write. The `artifact` word reads and writes it directly, so a step
that only needs to keep a file does not declare anything:

```ts
import { artifact, feed, step, workspace } from "@foundry.sh/marbles";

export const inventory = step("inventory").do(async () => {
  const files = await workspace.files();
  await artifact.write("inventory.md", `Tracked ${files.length} files.\n`);
  await feed.post({ artifact, title: "Inventory" });
  return { files: files.length };
});
```

| Member | Behavior |
| --- | --- |
| `artifact.write(path, content)` | Writes one file to the run's artifact. |
| `artifact.write(files)` | Writes several files, merged with what earlier steps wrote. |
| `artifact.read(path)`, `artifact.readText(path)` | Reads a file as bytes or text. `undefined` when the file is absent. |
| `artifact.files()` | Lists the paths written so far. |
| `artifact.id` | The artifact's ID, or `null` outside a run. |
| `artifact.populated` | `true` once the run has written to it. |
| `artifact.latest()` | `{ version, text(path), bytes(path) }` for the run's artifact, or `undefined` before the first write. |
| `artifact.get()` | The stored artifact record, or `null` when there is none yet. |

`artifact.write` requires an active run. The readers return empty results
outside one.

### Read an artifact across runs

Read what was last written with `.latest()`:

```ts
const latest = await weeklyReport.latest();
if (latest) {
  const markdown = await latest.text("report.md");
  const rawBytes = await latest.bytes("report.md");
}
```

`latest()` returns `undefined` before the first write. You work with the
current content unless you name a version. Every write also returns a version
record with an `id`. Pass that ID between steps (for example from
verification to approval) when downstream work must inspect exact evidence
rather than whatever was written most recently.

### Static helpers

`artifact` also exposes static helpers for reading or managing artifacts by
reference or version ID:

- `artifact.create(...)`
- `artifact.get(ref)`
- `artifact.latest(ref)`
- `artifact.listContents(ref)`
- `artifact.getContent(versionId)`
- `artifact.readFile(versionId, path)`
- `artifact.readRoot(versionId)`
- `artifact.write(def, files, options?)`

### Storage and events

Artifact content lives in `$FOUNDRY_ROOT/artifacts/` (default
`~/.foundry/artifacts/`), separate from workspace run and session records in
`marbles/marbles.db`.

Read a file's current content from the CLI with
`marbles artifacts get <id> --file <path>`. See the
[CLI reference](operations.md#resource-commands).

`artifact` is observable via [`observe(artifact, ...)`](https://francois-esquire.github.io/foundry/marbles/core/triggers/observers)
for `artifact.created`, `artifact.written`, `artifact.shared`, and
`artifact.unshared`:

```ts
import { artifact, feed, observe } from "@foundry.sh/marbles";

export const watchArtifacts = observe(
  artifact,
  (event) => {
    feed.log("Artifact event:", event.type, event.data.artifactId);
  },
  { types: ["artifact.created", "artifact.written"] }
);
```

Next: [Configuration](configuration.md#configuration).
