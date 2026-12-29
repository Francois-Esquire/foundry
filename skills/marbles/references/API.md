# API reference

> Generated for offline use from `apps/documentation/marbles/reference/api.md`. Do not edit this copy; edit the documentation and run `bun run --cwd apps/marbles knowledge:sync`.

Use this page to look up exact signatures, options, and return shapes for
`@foundry.sh/marbles`. For conceptual guides and runnable walkthroughs, see
[Concepts](https://francois-esquire.github.io/foundry/marbles/concepts) and the eight [Core](https://francois-esquire.github.io/foundry/marbles/core/workflows)
pillars.

## Exports & subpaths

### Top-level authoring entry (`@foundry.sh/marbles`)

Portable, Web-standard entry point. These are its runtime exports; companion
TypeScript types ship beside them:

```ts
import {
  agent,
  artifact,
  bail,
  budget,
  budgetAccount,
  CommandError,
  defineConfig,
  durable,
  feed,
  git,
  isBudgetAccount,
  isBudgetDeclaration,
  models,
  monitor,
  observe,
  PromptError,
  parseGatewayBudget,
  prompt,
  run,
  sandbox,
  schedule,
  skills,
  step,
  TaskError,
  tasks,
  UsageError,
  usage,
  workflow,
  workspace,
  worktree,
} from "@foundry.sh/marbles";
```

| Pillar | Exports | Guide |
| --- | --- | --- |
| [Workflows](#workflows) | `step`, `workflow` | [Core / Workflows](https://francois-esquire.github.io/foundry/marbles/core/workflows) |
| [Triggers](#triggers) | `schedule`, `monitor`, `observe` | [Core / Triggers](https://francois-esquire.github.io/foundry/marbles/core/triggers) |
| [Runtime](#runtime) | `run`, `durable`, `bail`, `feed` | [Core / Runtime](https://francois-esquire.github.io/foundry/marbles/core/runtime) |
| [Agents](#agents) | `agent`, `prompt`, `skills`, `models`, `usage` | [Core / Agents](https://francois-esquire.github.io/foundry/marbles/core/agents) |
| [Environments](#environments) | `workspace`, `git`, `worktree`, `sandbox` | [Core / Environments](https://francois-esquire.github.io/foundry/marbles/core/environments) |
| [Tasks](#tasks) | `tasks` | [Core / Tasks](https://francois-esquire.github.io/foundry/marbles/core/tasks) |
| [Artifacts](#artifacts) | `artifact` | [Core / Artifacts](https://francois-esquire.github.io/foundry/marbles/core/artifacts) |
| [Configuration](#configuration) | `defineConfig` | [Core / Configuration](configuration.md#configuration) |
| [Budgets](#budgets) | `budget`, `isBudgetDeclaration`, `budgetAccount`, `isBudgetAccount`, `parseGatewayBudget` | [Primitives / budget](primitives.md#budget) |
| Errors | `CommandError`, `PromptError`, `TaskError`, `UsageError` | None |

### Other package subpaths

| Subpath | Purpose |
| --- | --- |
| `@foundry.sh/marbles/providers` | `defineProvider` helper for authoring custom `ProviderPlugin` integrations. |
| `@foundry.sh/marbles/providers/<name>` | Import a [built-in harness or gateway](configuration.md#built-in-providers) by its provider ID. |
| `@foundry.sh/marbles/lib` | Portable programmatic host layer (`Engine`, `Catalog`, `collectCatalog`, `defineWorkspace`, `moduleSource`, `Tasks`, `MemoryTaskStore`, `TaskError`, `CommandError`, `PromptError`). |

For structured model outputs, import `Output` directly from `"ai"`:

```ts
import { Output } from "ai";
```

---

## Workflows

### `step`

```ts
step(name, (input) => result);

step(name)
  .describe(text)
  .input(schema)
  .output(schema)
  .config({ timeout?, retry?, pool?, profile?, workspace?, worktree?, sandbox? })
  .do((input) => result);

step(name)
  .input(schema)
  .exec(commandTemplateOrFn, optionsOrFn?);

step<Input, Output>(name, (input) => result);
step<Input, Output>(name).do((input) => result);
```

- **`name` is required.** `step(name, fn)` is the same as `step(name).do(fn)`.
- **Export to register.** `export const myStep = step("my-step").do(...)`.
- **Input.** A step with `.input(schema)` receives validated input. A step with
  no schema that sits in a workflow chain receives the previous stage's result.
- **Type arguments.** `step<Input, Output>(name, fn)` and
  `step<Input, Output>(name).do(fn)` type a step that has no schema. They are
  compile-time only: nothing is validated at run time and nothing is added to
  a workflow's input schema. Use `.input(schema)` to validate.
- **Awaiting a step.** Inside a running step or workflow body,
  `await step("Read diff", () => ...)` runs it as a child step with no input.
- **`.config(config)`.** Takes the workflow `.config` fields
  (`workspace`, `worktree`, `sandbox`, `pool`, `profile`) plus:
  - `timeout`: duration string (`"30s"`, `"10m"`) or milliseconds.
  - `retry`: `{ maxAttempts, backoff?: { kind: "fixed" | "exponential", initial, factor?, max? }, shouldRetry?(error) }`.
    `maxAttempts` includes the first attempt.
- **`.exec(command, options?)`.** Parses string templates into argv without a
  shell, substituting `$key` from validated `.input()` keys. Returns
  `{ exitCode, stdout, stderr }`; nonzero exit throws unless
  `throwOnError: false`. Accepts a function
  `(input) => string[] | Promise<string[]>` and/or computed options
  `(input) => ExecOptions | Promise<ExecOptions>`.
- **Binding arguments (`.with(...)`):**
  - `myStep.with({ key: value })`: binds static input values without executing
    the step, returning a `BoundDefinition` usable in `.parallel(...)` and
    `.next(...)`.
  - `myStep.with((input) => ({ ... }))`: derives step input from workflow input
    without executing the step.
- **A step is a plain object.** It cannot be called. Compose it with
  `.next(...)` or `.parallel({ ... })` on a workflow, or run it from a body
  with `await` or `run.invoke`.
- **Direct execution & queueing:**
  - `await run.invoke(myStep, input?)`: runs in this process.
  - `await run.enqueue(myStep, input?, { key? })`: queues a top-level run,
    returning `{ id, result }`.
  - `await run.enqueue<O>(name, input?, { key? })`: enqueues a registered
    step or workflow by name.

### `workflow`

```ts
workflow(name, async () => result);

workflow(name)
  .describe(text)
  .config({ workspace?, worktree?, sandbox?, pool?, profile? })
  .input(schema)
  .parallel({ a, b })
  .next(target);

workflow(name)
  .parallel(step("Lint", lint), step("Run tests", test))
  .next(step("Verdict", (results) => results["Run tests"]));

workflow(name)
  .input(schema)
  .do(async (input) => result);
```

A workflow is a chain of `.parallel({ ... })` and `.next(...)` stages, or one
body. [Composition](https://francois-esquire.github.io/foundry/marbles/core/workflows/composition) has worked examples
of both forms and the rules for what each stage receives.

- **`.input(schema)`.** Declares the workflow's input, which is an object. A
  schema for a string, a number, or an array is a compile error.
- **`.parallel({ a, b })`.** Runs a record of steps or workflows concurrently
  and produces `{ a: OutA; b: OutB }`.
- **`.parallel(a, b)`.** Takes the branches as arguments and keys the result
  by each branch's own name. Pass arguments when the step names are the keys
  you want, and use the record form to choose keys.
- **`.next(target)`.** Chains one step, workflow, or `.with(...)` binding after
  the previous stage.
- **`.do(async (input) => ...)`.** Runs the whole workflow as one durable body.
  Awaiting a step inside the body runs it as a child step.
- **`workflow(name, body)`.** The short form of `workflow(name).do(body)` for a
  workflow with no input.
- **`.config({ workspace?, worktree?, sandbox?, pool?, profile? })`.**
  Configures a shared run environment for all steps and nested workflows in
  the run. `pool` names the
  [concurrency pool](configuration.md#concurrency-pools) its runs
  take a slot from, and `profile` sets the agents'
  [permission profile](https://francois-esquire.github.io/foundry/marbles/reference/operations/agent-sessions).
- **Nesting.** To use one workflow inside another, pass it to `.next(...)` or
  `.parallel({ ... })` in a chain, or `await run.invoke(child, input)` in a
  body; nested steps run under the reserved `$workflow` segment. Cycles are
  rejected.
- **Queueing.** `await run.invoke(myWorkflow, input?)`,
  `await run.enqueue(myWorkflow, input?, { key? })`,
  `await run.enqueue<O>(name, input?, { key? })`.
- **Ambient workflow properties** (return `null`/empty outside a workflow):
  - `workflow.id`: `string | null`
  - `workflow.name`: `string | null`
  - `workflow.input`: `Readonly<Record<string, unknown>> | null`
  - `workflow.results`: `{ get(def), all(def), byName(name), entries() }`
  - `workflow.sessions`: `{ list(), get(id), byAgent(agentOrId), active() }`
  - `workflow.stats`: `{ sessions, agents, turns, tokens, costUsd?, durationMs }`
- **Observable.** Pass `workflow` to `observe(workflow, ...)` for `RunEvent`s.

---

## Triggers

All triggers **must be exported** (`export const ...`) to register.

### `schedule`

```ts
export const morning = schedule(release).at({
  hour: 9,
  minute: 0,
  weekday: ["mon", "tue", "wed", "thu", "fri"],
});
export const periodic = schedule(deploy.with({ env: "staging" })).every("30m");

export const daily = schedule("daily-check")
  .at({ hour: 8 })
  .do(async () => {
    feed.log("daily check");
  });
```

- **Intervals.** Positive integer + `"s"` | `"m"` | `"h"` | `"d"`.
- **Calendar slots.** `{ hour, minute?, weekday? }` in local timezone
  (`weekday`: `"sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat"` or array).
- **Targets.** `schedule(target)` takes a named step, a named workflow, or
  `target.with({ ...input })` to launch it with input. A function passed to
  `.with(...)` is rejected.
- **Callbacks.** `schedule(name).at(slot).do(fn)` and
  `schedule(name).every(interval).do(fn)` schedule a callback under that name.
  `schedule(fn).at(slot)` and `schedule(fn).every(interval)` take the callback
  directly, have no `.do`, and get a generated name.

### `monitor`

```ts
monitor(source)
  .name(key)
  .every(interval)
  .request(init)
  .strict()
  .retries(count)
  .do(target);

monitor(source).do(({ change, files, response }) => {});
```

- `source` is an `http://` or `https://` URL, or a file glob relative to the
  workspace root. `.name(key)` sets a one-word key for
  `marbles trigger <key>`, `.every(interval)` defaults to `"1m"`, and
  `.request(init)` (HTTP only) takes `RequestInit` options or a function
  evaluated on every poll. See [Monitors](https://francois-esquire.github.io/foundry/marbles/core/triggers/monitors).
- Redirects follow to the final response, `304` counts as no change, and
  network errors or statuses outside 2xx/3xx record a poll failure (`.strict()`
  skips the handler on bad statuses; without it the handler still runs).
- `.retries(count)` (default 3) retries throwing handlers before recording failure state
  (`stage`, `error`, `since`, `count`), shown in the dashboard and MCP view.
- `.do(target)` takes what `schedule(target)` takes, a step, a workflow, or
  `target.with({ ...input })`, and launches it on every change. A function
  passed to `.with(...)` is rejected.
- `.do(handler)` runs the handler on every change. Launch from it with
  `run.enqueue(...)`. Its return value launches nothing, and returning or
  awaiting a step or workflow there is an error.
- Schedules and monitors share one key space; colliding keys fail at load.

### `observe`

```ts
observe(source, (event) => result, {
  name?,
  types?,
  tags?,
  timeout?,
  retries?,
  concurrency?,
});
```

- **Options.** `name` (else the export identifier), `types` (event filter),
  `timeout` (ms per call, aborts `event.signal`), `retries` (default 1), and
  `concurrency` (default 1). See
  [Observers](https://francois-esquire.github.io/foundry/marbles/core/triggers/observers#declare-and-export-an-observer).
- **Event shape.** Every delivered `MarblesEvent` has
  `{ id, type, timestamp, scope, data, signal, propagate }`, where `scope` is
  the originating workspace ID, `event.data` holds the domain payload (without
  `id`, `at`, or `type`), `event.signal` is an `AbortSignal` that aborts on
  timeout, and `await event.propagate()` adds the nearest enclosing registered
  workspace as a receiver on the same delivery record.
- **Observable sources.** `tasks`, `run`, `workflow`, `agent`, `artifact`,
  `sandbox`, `workspace`, `worktree`.
- **`tags`.** `tasks` only: `tags: readonly string[]` calls the handler only
  when a task gains one of the tags. See
  [React when a task gains a tag](https://francois-esquire.github.io/foundry/marbles/core/triggers/observers#react-when-a-task-gains-a-tag).
- **Execution.** Each observer consumes per-event delivery records over its own
  async generator outside any run (`run.active === false`), stepping aside on
  retry so later events are not blocked. Escalate via `run.enqueue(..., { key })`,
  `run.invoke(...)`, or `durable(...)`.

---

## Runtime

### `run`

| Member | Outside a run | Inside a run |
| --- | --- | --- |
| `run.active` | `false` | `true` |
| `run.id`, `run.path`, `run.signal`, `run.session`, `run.cwd` | `null` | Live active run/frame metadata (`run.cwd` tracks active worktrees) |
| `run.sessions` / `run.stats` | Empty collection / zeroed stats | Live tracked sessions and token/turn/agent/session totals |
| `run.exec(argv, opts?)` | Throws | Runs argv array (`{ cwd?, environment?, sandbox?, throwOnError? }`; auto-drills active sandbox, pass `sandbox: false` to opt out) |
| `run.ask.approval(opts)` | Throws | Suspends the run durably until approved/rejected (`{ approved, note? }`) |
| `run.ask.question(opts)` | Throws | Suspends the step durably until answered (`string`) |
| `run.invoke(targetOrName, input?)` | Starts a fresh run on the active host | Runs as a durable child frame under the current run |
| `run.enqueue(targetOrName, input?, { key? })` | Enqueues a top-level run | Enqueues a top-level run linked to the current run |
| `run.get(runId)` / `run.list(query?)` | Queries run history | Queries run history |
| `run.stream.write(v)` / `run.stream.pipe(src)` | No-op | Writes to the active run stream |
| `run.abort(reason?)` | No-op | Aborts the active run |

`run` is also observable via `observe(run, ...)` for `RunEvent`s.

### `durable`

```ts
const value = await durable(work, deps?);
const named = await durable("step-name", work, deps?);
```

- Retains the successful JSON return value of `work()` under a deterministic
  key derived from workspace, owning callback, optional `name`, `work.toString()`,
  and JSON-serializable `deps`.
- Survives retries, replays, callback schedules, and engine restarts.
- The key does not include the run. A later run of the same step with the
  same `deps` reuses the stored value. Include `run.id` in `deps` to keep a
  value for one run only.
- Rejects native/bound functions (no stable source) and non-JSON `deps`.

### `bail`

```ts
return bail(reason);
```

- Returned from a step's `.do()` body to fail immediately without triggering
  the step's `retry` policy and without running `.output()` validation.

### `feed`

| Member | Behavior |
| --- | --- |
| `feed.post(entry)` | Emits a Feed entry and returns `Promise<void>` (`{ title, caption?, milestone?, artifact?, images?, video?, media?, key? }`; requires active run). `milestone: true` records a milestone instead of a result. `artifact` links the entry to an artifact: pass a declared artifact to link what it currently holds, an `ArtifactVersion` returned by a write to link that version, an `ArtifactRef` or `RunArtifactLink`, or the `artifact` word for the run's own. |
| `feed.log(...args)` | Logs to the active run stream (also `.debug`, `.info`, `.warn`, `.error`); falls back to host logging outside a run. |

---

## Agents

### `agent`

```ts
// Static agent
export const reviewer = agent({
  name: "reviewer",             // optional; else export name, else prompt digest
  prompt: "Review without editing.",
  provider: "claude-code",      // optional
  model: "sonnet",              // optional; or "provider/model" without provider
  skills: skills.load(),        // optional SkillSet
  mcp: [],                      // optional AgentMcpServer[]
  settings: { temperature: 0 }, // optional TurnCallSettings (including `output`)
});

// Deferred function agent
export const specialist = agent(
  "specialist",
  async (route, input?: { area: string }) => ({
    prompt: `Audit ${input?.area ?? "general"}.`,
    provider: route.provider,
  })
);
```

- **Instance & static methods:**
  - `reviewer.generate(input, turnOptions?)`: single turn on a fresh session
    (`{ text, output, usage, result? }`).
  - `reviewer.stream(input, turnOptions?)`: streaming turn (`SessionStream`).
  - `turnOptions` takes the per-turn settings and `{ cwd }`, the directory the
    turn's session runs in. It defaults to the current worktree, or the
    workspace when there is none, and is rejected when the session has a
    sandbox.
  - `reviewer.session(options?)` / `agent.session(reviewer, options?)`: opens
    a multi-turn `Session`. Both kinds take `{ session?, profile?, authority?, question?, runtimeMode?, compaction?, allowHandoff? }`;
    host sessions add `{ cwd?, maxTurns?, authorization? }` and sandbox
    sessions add `{ sandbox, apiKey?, oauthToken? }`.
  - `reviewer.extend({ provider?, model?, settings?, input? })`: returns a new
    agent keeping the same ID (`settings` deep-merge; `output` and arrays
    replace whole; changing `provider` without an explicit `model` clears any
    inherited `model`).
- **Observable.** `observe(agent, ...)` emits `SessionChangeEvent`s.
- See [Agent sessions](https://francois-esquire.github.io/foundry/marbles/reference/operations/agent-sessions) for compaction,
  permission profiles, and child agents.

### `prompt`

```ts
const p = prompt`Follow ${reviewSkill} and consult ${reviewer}.`;
```

- Tagged template (or string function) parsing Foundry prompt references and
  interpolating `agent` instances, `skills.define(...)` skills, and nested
  `Prompt` objects. Renders in the target provider's dialect when a session
  opens.

### `skills`

```ts
const inline = skills.define({ manifest, files? });
const set = skills.load().add("./skills/*").add(inline).pick("review");
const empty = skills.none().add(inline);
```

- `skills.load()` scans `~/.agents/skills`, `~/.claude/skills`,
  `~/.foundry/skills`, and workspace `.agents/skills`, `.claude/skills`,
  `skills/` (workspace wins over home; `skills/`/`.foundry/skills` >
  `.claude/skills` > `.agents/skills`).
- `skills.define({ manifest, files? })` defines an inline skill.
- `.add(glob | skill | source)` and `.pick(...names)` return new immutable
  `SkillSet`s.
- `agent({ skills: [...] })` also accepts an array of globs, `Skill`s, or
  `{ manifest, files? }` sources directly (normalized to `skills.none().add(...)`).

### `models`

```ts
models.available("claude-code/sonnet");
models.available({ provider: "codex", model: "gpt-5.6-sol" });
```

- Synchronously returns `boolean` from the active engine's model catalog
  without issuing a network request (`false` before an engine is bound).

### `usage`

- `usage.list()`: registered account names. Each enabled provider registers
  an account under its provider ID, such as `"claude-code"` or `"codex"`.
- `usage.has(name)`: checks whether an account is registered.
- `await usage.query(name?, { since? }?)`: returns one `Snapshot` or all
  snapshots (`limits`, `hourly`, `weekly`, `monthly`, `consumption`).
- `await usage.share(name, span?)`: remaining headroom fraction (`0..1`) for
  `"hourly" | "weekly" | "monthly" | "custom"` (default `"weekly"`), or
  `undefined`.
- `await usage.budget(name)`: dollar budget `{ spent, remaining, share, startsAt, resetsAt, reportedThrough? }`, or `undefined`.
- `usage.add(account)`: registers a custom `Account` or a
  `{ name, billing: { cap, readSpend }, provider? }` budget reader.

---

## Environments

### `workspace`

```ts
workspace({ path });
await workspace.load({ path });
```

- Operations (available directly on `workspace`, `workspace.current`, declared
  `workspace({ path })`, and `await workspace.load(...)`): `root`, `files()`,
  `entries()`, `read(pathOrId)`, `readText(path)`, `readBytes(path)`,
  `write(path, data)`, `save({ fileId, text, expectedDigest })`,
  `createFile({ path, text })`, `refresh()`, `scan()`, `summary()`.
- A workspace handle (`workspace.current`, a declared `workspace({ path })`, a
  loaded workspace) also has `git` (`head`, `isDirty`, `status`, `hasBranch`,
  `worktree`, `worktrees`). The bare `workspace` word does not.
  Use the top-level `git` word for the current repository.
- `workspace.current` returns the current workspace as a handle, for passing,
  storing, or comparing.
- Observable via `observe(workspace, ...)`.

### `git`

- Ambient Git handle bound to the active workspace or worktree (`root`,
  `head()`, `isDirty()`, `hasBranch(name)`, `status()`).

### `worktree`

```ts
await worktree.create(options?, async (wt) => result);
await using wt = await worktree.create(options?);
```

- Options, all optional: `base` (defaults to `"HEAD"`), `branch` (detached
  when omitted), and `reuse` (check out an existing branch without a detached
  HEAD).
- `worktree.create(options, body)` and `worktree.create(body)` cut a worktree
  from the current workspace, run `body(wt)` with it as the active checkout
  (sessions and `run.exec` inside use it as their working directory), remove
  it when the body returns or throws, and resolve to the body's result.
- `worktree.create(options?)` returns a `WorktreeHandle` implementing
  `[Symbol.asyncDispose]()` (delegating to an idempotent `remove()`), plus
  `root`, `branch`, `repository`, `git`, `exec(argv, options?)`, and workspace
  file operations (`files()`, `entries()`, `read(...)`, `readText(path)`,
  `readBytes(path)`, `write(path, data)`, `save(...)`, `createFile(...)`,
  `refresh()`, `registration()`, `scan()`, `summary()`).
- `worktree.current`: active run/workflow `WorkspaceWorktree | null`.
- `worktree.list()`: lists active worktrees in the current repository.
- Observable via `observe(worktree, ...)`.

### `sandbox`

```ts
sandbox({ image?, mount?, access?, executable?, workdir?, network?, resources? });
sandbox({ files });
```

- `mount` is `"."`, `"none"`, or a declared workspace. `access` is
  `"read-write"` (default), `"read-only"`, or `"copy-on-write"`. `files` seeds
  a container with no host mount. See
  [Sandboxes](https://francois-esquire.github.io/foundry/marbles/core/environments/sandboxes#declare-a-sandbox).
- Operations on a `SandboxInstance` (lazily boots container on first call):
  `exec(cmd, opts?)` (returns `{ exitCode, stdout, stderr }`), `filesystem`
  (`readFile`, `writeFile`, `copyIn`, `copyOut`, etc.), `commands`,
  `processes`, `services`, `ports`, `shell`, `volumes`, `diff(opts?)` (on
  `access: "copy-on-write"` sandboxes, returning `added` / `modified` /
  `deleted` and `extract()`), `persistent(opts?)`, `close()`.
- Static helpers: `sandbox.start(defOrSpec)` and `sandbox.open(id)` return a
  `SandboxHandle` (same facets, with `files` instead of `filesystem`).
- `sandbox.current`: `CurrentSandbox | null`, a synchronous property holding
  the sandbox configured for the code that reads it. See
  [Sandboxes](https://francois-esquire.github.io/foundry/marbles/core/environments/sandboxes#the-current-sandbox).
- Observable via `observe(sandbox, ...)`.

---

## Tasks

Workspace-scoped durable backlog and dependency graph:

```ts
const task = await tasks.create({ title: "Ship v1", tags: ["release"], dependsOn: [] });
const { items } = await tasks.ready({ limit: 10, tags: { all: ["release"] } });
await tasks.start(task.id, { expectedRevision: task.revision, requireReady: true });
await tasks.complete(task.id);
```

- **Reads.** `get(id, opts?)`, `list(query?)`, `ready(query?)`,
  `availability(id)`, `children(id, opts?)`, `dependencies(id)`,
  `getWithRelations(id, opts?)`.
- **Writes.** `create(input | inputs)`, `update(id, patch)` /
  `update(entries)`, `start(id, opts?)`, `complete(id, opts?)`,
  `cancel(id, opts?)`, `reopen(id, opts?)`, `move(id, parentId, opts?)`,
  `addDependency(id, depId, opts?)`, `removeDependency(id, depId, opts?)`,
  `delete(id, opts?)`.
- Observable via `observe(tasks, ...)`.

---

## Artifacts

```ts
export const report = artifact({ name: "weekly-report", type: "text/markdown" });
await report.write({ "report.md": "# Report" }, { metadata?, replace? });
const latest = await report.latest();
const text = await latest?.text("report.md");

await artifact.write("notes.md", "# Notes");
await feed.post({ artifact, title: "Notes" });
```

- `report.latest()` resolves to `{ version, text(path), bytes(path) }`, or
  `undefined` before the first write.
- The `artifact` word is also the run's own artifact, shared by every step in
  the run: `artifact.write(path, content)`, `artifact.write(files)`,
  `artifact.read(path)`, `artifact.readText(path)`, `artifact.files()`,
  `artifact.id`, `artifact.populated`, `artifact.latest()`, and
  `artifact.get()`. `artifact.write` requires an active run.
- Static helpers: `artifact.create(...)`, `artifact.get(ref)`,
  `artifact.latest(ref)`, `artifact.listContents(ref)`,
  `artifact.getContent(versionId)`, `artifact.readFile(versionId, path)`,
  `artifact.readRoot(versionId)`, `artifact.write(def, files, opts?)`.
- Observable via `observe(artifact, ...)`.

---

## Budgets

### `budget`

```ts
export const gateway = budget("team-gateway", {
  endpoint: { apiKey: "LITELLM_API_KEY", url: "https://litellm.example.com/key/info" },
  providers: ["claude-code", "codex"],
});
export const pool = budget("team-cap", { cap: 500, providers: "*", read: () => ({ spent: 120 }) });
```

- Declares a dollar budget named `name`. Export it, or list it in
  `defineConfig({ budgets })`, to register it.
- **Options.** `cap?`, `endpoint?`, `read?`, `providers?`, `label?`,
  `identity?`, `timeoutMs?`. Supply `endpoint` (polled over HTTP) or `read`
  (a function returning `{ spent?, remaining?, cap?, startsAt?, resetsAt?, ... }`).
- **`endpoint`.** `{ url, method?, headers?, body?, apiKey?, parse?, fetch?, maxBytes? }`.
  `apiKey` is an environment variable name, never the key itself. `headers`
  may be a function of `{ env }`.
- **`providers`.** Provider or harness IDs whose usage the budget binds to,
  or `"*"` for every provider. Defaults to none.
- Read it with `usage.budget(name)`. `isBudgetDeclaration(value)` tests for
  a declaration.

### `budgetAccount`

```ts
usage.add(budgetAccount({ name: "team-cap", cap: 500, read: () => ({ spent: 120 }) }));
```

- Builds an undeclared budget `Account` from the same options plus `name`
  (`endpoint` takes a literal `headers` value instead of an `apiKey` name).
  Register it with `usage.add(...)`. `isBudgetAccount(value)` tests for one.
- `parseGatewayBudget(json)` parses a gateway response into a budget
  reading; it is the default `endpoint.parse`.

---

## Configuration

Export `defineConfig(...)` as the `default` export of `.foundry/marbles/index.ts`
for workspace-wide settings, or of any sibling module for per-file `pool`
routing:

```ts
import { defineConfig } from "@foundry.sh/marbles";
import { vercel } from "@foundry.sh/marbles/providers/vercel";

export default defineConfig({
  pools: { default: 4, review: 2 },
  providers: [vercel],
  sandbox: true,
  worktree: { base: "HEAD", cleanup: "always", ifNotGit: "skip" },
  include: ["./workflows/**/*.ts"],
  exclude: ["workflows/drafts/"],
});
```

| Field | Scope | Type |
| --- | --- | --- |
| `pools` | Workspace | `Record<string, number \| { limit: number }>` |
| `pool` | Per-file | `string` |
| `providers` | Workspace | `readonly ProviderPlugin[]` |
| `budgets` | Workspace | `readonly BudgetDeclaration[]` |
| `profile` | Workspace | `PermissionProfile` |
| `sandbox` | Workspace | `boolean \| SandboxSpec \| SandboxInstance` |
| `worktree` | Workspace | `boolean \| { base?, branch?, cleanup?, ifNotGit? }` |
| `include` | Workspace (`index.ts` only) | `readonly string[]` |
| `exclude` | Workspace (`index.ts` only) | `readonly string[]` |

---

## Providers

Marbles detects [installed harnesses](configuration.md#built-in-providers)
automatically. Register API gateways such as `vercel` and `gateway` in the
`providers` field of [Configuration](#configuration).

Define a custom provider plugin with `defineProvider` from
`@foundry.sh/marbles/providers` and pass it in `providers`. See
[Providers](configuration.md#providers).

## Export index

Every name each entry point exports, read from the declarations this
package ships. Import only these names, from these entry points.

### `@foundry.sh/marbles`

Functions: `agent`, `artifact`, `bail`, `budget`, `budgetAccount`, `defineConfig`, `durable`, `isBudgetAccount`, `isBudgetDeclaration`, `monitor`, `observe`, `parseGatewayBudget`, `prompt`, `sandbox`, `schedule`, `step`, `workflow`, `workspace`

Classes: `CommandError`, `PromptError`, `TaskError`, `UsageError`

Values: `feed`, `git`, `models`, `run`, `skills`, `tasks`, `usage`, `worktree`

Types: `Account`, `Agent`, `AgentDefinition`, `AgentMcpServer`, `AgentRoute`, `AgentSettings`, `AgentSpec`, `AgentTurnOptions`, `Agents`, `Approval`, `ApprovalRequest`, `ArtifactDefinition`, `ArtifactFileContent`, `ArtifactFiles`, `ArtifactInstance`, `ArtifactRef`, `ArtifactVersion`, `ArtifactWriteOptions`, `Ask`, `Balance`, `BillingModel`, `BoundDefinition`, `Budget`, `BudgetAccount`, `BudgetAccountOptions`, `BudgetDeclaration`, `BudgetEndpoint`, `BudgetEndpointConfig`, `BudgetFetch`, `BudgetHeaders`, `BudgetOptions`, `BudgetReadFn`, `BudgetReading`, `CalendarSlot`, `CallbackScheduleBuilder`, `Change`, `Charge`, `CommandResult`, `ConnectedWorktreePolicy`, `Consumption`, `CopyOnWriteDiff`, `CopyOnWriteDiffOptions`, `CopyOnWriteExtractOptions`, `CreateTaskInput`, `CreditBalance`, `Credits`, `CurrentSandbox`, `CutWorktreePolicy`, `DeferredAgent`, `DefineAgent`, `DeliveredEvent`, `DepthOptions`, `DomainEvent`, `Duration`, `DurationText`, `EnqueueOptions`, `Enqueued`, `Exec`, `ExecOptions`, `ExecutionConfig`, `Feed`, `FeedArtifactInput`, `FeedPostInput`, `FileChange`, `FilesSandbox`, `GitResource`, `Headroom`, `HttpChange`, `Identity`, `ImageSandbox`, `LatestArtifact`, `Limit`, `LoadedWorkspace`, `Log`, `LogLevel`, `MarblesConfig`, `MarblesEvent`, `MarblesEventData`, `Money`, `MonitorBuilder`, `MonitorContext`, `MonitorHandler`, `MonitorRecord`, `ObserveOptions`, `Observer`, `OpenWorktreeOptions`, `OutputSpec`, `PermissionCapability`, `PermissionPreset`, `PermissionProfile`, `PersistentSandbox`, `PersistentSandboxOptions`, `PoolConfig`, `PortablePermissionProfile`, `Prompt`, `ProviderDetails`, `Quantities`, `QueryAllOptions`, `QueryOptions`, `Question`, `ResolvedOutput`, `ResultTarget`, `Run`, `RunApi`, `RunArtifact`, `RunArtifactLink`, `RunQuery`, `RunReads`, `RunStats`, `RunView`, `Runnable`, `SandboxDefinition`, `SandboxHandle`, `SandboxInstance`, `SandboxMount`, `SandboxMountAccess`, `SandboxPolicy`, `SandboxResources`, `SandboxSpec`, `SandboxStartOptions`, `Sandboxes`, `Schedule`, `ScheduleBuilder`, `ScopedArtifacts`, `ScopedWorkspaces`, `Session`, `SessionActivity`, `SessionCollection`, `SessionConsumption`, `SessionOptions`, `SessionRef`, `SessionReply`, `SessionStats`, `SkillEntry`, `SkillSet`, `SkillSource`, `SkillsInput`, `Snapshot`, `Span`, `SpendCap`, `StartOptions`, `StepConfig`, `StepDefinition`, `Stream`, `TagQuery`, `Task`, `TaskAvailability`, `TaskDelta`, `TaskDependenciesPatch`, `TaskErrorCode`, `TaskEvent`, `TaskNode`, `TaskObserveOptions`, `TaskQuery`, `TaskRelations`, `TaskStatus`, `TaskToken`, `TaskUpdateEntry`, `TaskUpdatePatch`, `TokenStats`, `TrackedSession`, `TrackedSessionKind`, `Trigger`, `TurnInput`, `TurnOptions`, `Usage`, `UsageErrorCode`, `Weekday`, `Window`, `WorkflowConfig`, `WorkflowDefinition`, `WorkflowExport`, `WorkflowPipeline`, `WorkflowResults`, `WorkspaceDefinition`, `WorkspaceGit`, `WorkspaceHandle`, `WorkspaceInstance`, `WorkspaceWorktree`, `WorktreeBranchContext`, `WorktreeCleanup`, `WorktreeConnectContext`, `WorktreeConnectOptions`, `WorktreeConnectTarget`, `WorktreeEvent`, `WorktreeHandle`, `WorktreeOptions`, `WorktreePolicy`, `WorktreeResource`

### `@foundry.sh/marbles/lib`

Functions: `collectCatalog`, `createContainers`, `createPortableContextRuntime`, `defineWorkspace`, `fillArgv`, `gatewayModels`, `gatewayProvider`, `installContextRuntime`, `moduleSource`, `parseArgv`, `placeholdersOf`, `shellQuote`, `showArgv`, `vercelProvider`

Classes: `Artifacts`, `Catalog`, `CommandError`, `ConfigurationError`, `Engine`, `McpClient`, `MemoryArtifactStore`, `MemoryAuthorizationStore`, `MemoryAutomationStore`, `MemoryContainerStore`, `MemoryDeliveryStore`, `MemoryProviderStore`, `MemoryRunOutputSink`, `MemoryRunStore`, `MemorySessionStore`, `MemoryTaskStore`, `MemoryTriggerStore`, `MemoryUsageStore`, `MemoryWorkspaceRecords`, `ModelError`, `Models`, `PromptError`, `ProviderConfiguration`, `RunEndedError`, `SessionRouteError`, `Sessions`, `TaskConflictError`, `TaskError`, `TaskNotFoundError`, `TaskRevisionConflictError`, `Tasks`, `TurnLimitUnsupportedError`, `UsageError`, `Workspaces`

Values: `Authorization`, `CLI_HARNESSES`, `CLI_HARNESS_IDS`, `DEFAULT_LEASE_TTL_MS`, `DEFAULT_POOL`, `EXECUTION_STATUSES`, `PORTABLE_OWNER_LIVENESS`, `SETTLED_EXECUTION_STATUSES`, `TERMINAL_RUN_STATUSES`, `TRANSPORT_TRUST_ENVIRONMENT`

Types: `ActivityRecord`, `ActivityStore`, `AgentDefinition`, `AgentLike`, `AgentMcpServer`, `AgentRoute`, `Agents`, `AgentsManager`, `AnyDefinition`, `ArgvArgument`, `ArtifactDefinition`, `ArtifactSubstrate`, `ArtifactsManager`, `AuthorizationStore`, `AutomationRecord`, `AutomationService`, `AutomationStore`, `AutomationView`, `CalendarSlot`, `Change`, `ChannelMessage`, `ClaimResult`, `CliHarness`, `CliHarnessDescriptor`, `CollectInput`, `CommandResult`, `CommandSite`, `Containers`, `ContextKey`, `ContextRuntime`, `ContextSnapshot`, `ContextVariable`, `DeclaredObserver`, `DeferredAgent`, `DefinitionEntry`, `DeliveredEvent`, `DeliveryLease`, `DeliveryStore`, `DeliveryTarget`, `DirectUsageFact`, `DomainEvent`, `EngineOptions`, `Exec`, `ExecOptions`, `Execution`, `ExecutionObservation`, `ExecutionRun`, `ExecutionRuns`, `ExecutionStatus`, `ExecutionSubscription`, `ExecutionUsage`, `FailedDelivery`, `Feed`, `FeedAnswer`, `FeedAnswerOptions`, `FeedEntrySnapshot`, `FeedMediaSnapshot`, `FeedReader`, `FileChange`, `GuestArchitecture`, `GuestArchive`, `GuestArtifact`, `GuestAuth`, `GuestAuthOptions`, `GuestDescriptor`, `GuestDriver`, `GuestDriverInput`, `GuestFile`, `GuestPrepareContext`, `GuestProvisioningMode`, `HarnessActivities`, `HarnessInteractions`, `HostObservation`, `HttpChange`, `LaunchOptions`, `Launched`, `Lease`, `LeaseResult`, `LockedNode`, `Log`, `LogLevel`, `LogOrigin`, `MarblesEvent`, `MarblesEventData`, `MemoryScopeOptions`, `MemoryWorkspaceRecordsOptions`, `ModelErrorCode`, `ModelTurnObservation`, `ModuleSource`, `MonitorContext`, `MonitorHandler`, `MonitorRecord`, `MonitorSpec`, `MonitorState`, `NamedDefinition`, `ObservationStatus`, `ObserverDeclaration`, `ObserverDeliveryStatus`, `ObserverKey`, `ObserverStatus`, `ObserverSummary`, `OutcomeInput`, `OutputRecord`, `OwnerLiveness`, `PersistedObserver`, `PoolConfig`, `PoolStats`, `PreparedGuest`, `PriceBasis`, `Provider`, `ProviderConfigurations`, `ProviderEntry`, `ProviderEntryRecord`, `ProviderInstance`, `ProviderPlugin`, `ProviderScope`, `ProviderSetup`, `ProviderStore`, `ProviderWorkspace`, `ProviderWrites`, `ProvidersFile`, `ReadonlyRunScopes`, `RecordOutcome`, `RecordedScope`, `RecordedUsageFact`, `RunOutputSink`, `RunQuery`, `RunRecord`, `RunScope`, `RunStore`, `RunUsageFact`, `RunView`, `SandboxAgentOptions`, `SandboxAuthority`, `SandboxDefinition`, `SandboxGuestSetup`, `SandboxHandle`, `SandboxSpec`, `Sandboxes`, `SandboxesManager`, `Schedule`, `ScopedArtifacts`, `ScopedWorkspaces`, `Session`, `SessionEvent`, `SessionOptions`, `SessionRef`, `SessionStore`, `SessionStoreWrite`, `SetupFn`, `StepFn`, `StepRecord`, `StoredAutomation`, `StoredScope`, `StoredUsage`, `TaskContext`, `TaskDefinition`, `TaskObservation`, `ToolCallObservation`, `Trigger`, `TriggerStore`, `TurnExecutorRef`, `UnattributedUsageFact`, `UnreadablePlaces`, `UsageCost`, `UsageErrorCode`, `UsageFact`, `UsageLedger`, `UsageOwner`, `UsageRecords`, `UsageStore`, `UsageTokens`, `Weekday`, `WorkflowRecord`, `WorkspaceCatalogue`, `WorkspaceDeclaration`, `WorkspaceDeclarationItem`, `WorkspaceDefinition`, `WorkspaceGit`, `WorkspaceHandle`, `WorkspaceInput`, `WorkspaceMaterialization`, `WorkspaceModule`, `WorkspaceRecords`, `WorkspacesManager`

### `@foundry.sh/marbles/sdk`

Functions: `sqliteStore`

Classes: `Marbles`

Types: `Execution`, `Launched`, `MarblesLaunchOptions`, `MarblesOptions`, `MarblesRuns`, `MarblesStore`, `OpenedStore`, `RunQuery`, `RunRetryPolicy`, `RunView`

### `@foundry.sh/marbles/providers`

Functions: `defineProvider`

Types: `ConfigurableProvider`, `ConfiguredProvider`, `ProviderInstance`, `ProviderPlugin`, `ProviderSetup`

### `@foundry.sh/marbles/providers/antigravity`

Functions: `antigravityProvider`

Values: `antigravity`

### `@foundry.sh/marbles/providers/claude-code`

Functions: `claudeCodeProvider`

Values: `claudeCode`

### `@foundry.sh/marbles/providers/codex`

Functions: `codexProvider`

Values: `codex`

### `@foundry.sh/marbles/providers/cursor`

Functions: `cursorProvider`

Values: `cursor`

### `@foundry.sh/marbles/providers/gateway`

Functions: `gatewayModels`, `gatewayProvider`

Values: `gateway`

### `@foundry.sh/marbles/providers/hermes`

Functions: `hermesProvider`

Values: `hermes`

### `@foundry.sh/marbles/providers/opencode`

Functions: `opencodeProvider`

Values: `opencode`

### `@foundry.sh/marbles/providers/pi`

Functions: `piProvider`

Values: `pi`

### `@foundry.sh/marbles/providers/vercel`

Functions: `vercelModels`, `vercelProvider`

Values: `vercel`
