---
title: API reference
description: Complete authoring reference for @foundry.sh/marbles, organized by the eight Core pillars plus provider and library subpaths.
---

Use this page to look up exact signatures, options, and return shapes for
`@foundry.sh/marbles`. For conceptual guides and runnable walkthroughs, see
[Concepts](/marbles/concepts) and the eight [Core](/marbles/core/workflows)
pillars.

## Exports & subpaths

### Top-level authoring entry (`@foundry.sh/marbles`)

Portable, Web-standard entry point exporting **25 runtime values** across eight
pillars plus error classes (and companion TypeScript types):

```ts
import {
  agent,
  artifact,
  bail,
  CommandError,
  defineConfig,
  durable,
  feed,
  git,
  models,
  monitor,
  observe,
  PromptError,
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
| [Workflows](#workflows) | `step`, `workflow` | [Core / Workflows](/marbles/core/workflows) |
| [Triggers](#triggers) | `schedule`, `monitor`, `observe` | [Core / Triggers](/marbles/core/triggers) |
| [Runtime](#runtime) | `run`, `durable`, `bail`, `feed` | [Core / Runtime](/marbles/core/runtime) |
| [Agents](#agents) | `agent`, `prompt`, `skills`, `models`, `usage` | [Core / Agents](/marbles/core/agents) |
| [Environments](#environments) | `workspace`, `git`, `worktree`, `sandbox` | [Core / Environments](/marbles/core/environments) |
| [Tasks](#tasks) | `tasks` | [Core / Tasks](/marbles/core/tasks) |
| [Artifacts](#artifacts) | `artifact` | [Core / Artifacts](/marbles/core/artifacts) |
| [Configuration](#configuration) | `defineConfig` | [Core / Configuration](/marbles/core/configuration) |
| Errors | `CommandError`, `PromptError`, `TaskError`, `UsageError` | — |

### Other package subpaths

| Subpath | Purpose |
| --- | --- |
| `@foundry.sh/marbles/providers` | `defineProvider` helper for authoring custom `ProviderPlugin` integrations. |
| `@foundry.sh/marbles/providers/<name>` | Import a [built-in harness or gateway](/marbles/core/agents/providers#built-in-providers) by its provider ID. |
| `@foundry.sh/marbles/lib` | Portable programmatic host layer (`Engine`, `Catalog`, `collectCatalog`, `defineWorkspace`, `moduleSource`, `Tasks`, `MemoryTaskStore`, `TaskError`, `CommandError`, `PromptError`). |

For structured model outputs, import `Output` directly from `"ai"`:

```ts
import { Output } from "ai";
```

---

## Workflows

### `step`

```ts
step(name?)
  .describe(text)
  .input(schema)
  .output(schema)
  .config({ timeout?, retry? })
  .do((input) => result);

step(name?)
  .input(schema)
  .exec(commandTemplateOrFn, optionsOrFn?);
```

- **Export to register.** `export const myStep = step("my-step").do(...)`. If
  `name` is omitted, Marbles infers it from the export identifier.
- **`.config(config)`:**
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
- **Locking:**
  - `myStep()` or `myStep({}, literalInput)`: locks a leaf node.
  - `parent({ a: childA(), b: childB() }, literalInput?)`: runs children in
    **series** (`.series(...)`).
  - `parent.parallel({ a: childA(), b: childB() }, literalInput?)`: runs
    children concurrently.
- **Direct execution & queueing:**
  - `await myStep.run(input?)`: runs in this process.
  - `await myStep.enqueue(input?, { key? })`: queues a top-level run,
    returning `{ id, result }`.
  - `await step.enqueue<O>(name, input?, { key? })`: enqueues a registered
    step by name.

### `workflow`

```ts
// Declarative pipeline composition
export const prePush = workflow("pre-push")
  .parallel({ lint, review, tests })
  .next(verdict);

export const mapped = workflow("mapped")
  .parallel([lint, tests])
  .next(verdict, ([lintOut, testsOut], input) => ({
    lint: lintOut,
    tests: testsOut,
  }));

// Inline durable workflow body (or chained after .parallel() / .next())
export const quick = workflow("quick")
  .input(schema)
  .do(async (input) => doWork(input));

export const checked = workflow("checked")
  .parallel({ lint, tests })
  .do(async (results, input) => results.lint.exitCode === 0 && results.tests.exitCode === 0);

// Static tree (low-level locked node form)
export const release = workflow("release", tree);
export const lazy = workflow("lazy", () => tree);

// Dynamic DAG / tree builder with per-workflow execution environment config
export const deploy = workflow("deploy")
  .describe(text)
  .config({ workspace?, worktree?, sandbox? })
  .input(schema)
  .build((input) => tree);
```

- **`.parallel([a, b])` / `.parallel({ a, b })`.** Runs step or sub-workflow
  definitions concurrently without invoking them. Array form infers a tuple
  `[OutA, OutB]`; object form infers `{ a: OutA; b: OutB }`.
- **`.next(step, mapper?)` / `.next([a, b, ...])`.** Chains a step, sub-workflow,
  or sequential array of steps after the previous stage. Without `mapper`, feeds
  previous stage output and unbound workflow input keys directly; with
  `mapper: (results, input) => StepInput`, passes previous stage results and
  original workflow input as two separate parameters. Passing an array runs the
  steps in series in order, threading each output into the next and returning
  the last step's output.
- **`.do(async (input) => ...)` / `.do(async (results, input) => ...)`.** Runs
  an inline durable step body with full ambient `run`, `workspace`, `agent`,
  and `tasks` access. Standalone `workflow().do(fn)` takes `(input)` and
  returns a `WorkflowPipeline` (chainable with `.next(...)`, `.parallel(...)`,
  or `.do(...)`). Chained `.do(fn)` runs after all preceding stages finish,
  receiving `(results, input)`.
- **`.build((input) => tree)`.** Dynamic DAG/tree builder that constructs and
  returns a `LockedNode` up front from validated `input`. Keep `.build()` pure.
- **Bottom-up input inference.** Unbound input keys required by composed steps
  bubble up into the workflow's inferred input type and synthesized runtime
  schema; incompatible types for the same key fail at compile time.

- **`.config({ workspace?, worktree?, sandbox? })`.** Configures a shared run
  environment for all steps and nested workflows in the run.
- **Locking & nesting.** A `WorkflowDefinition` is lockable inside another
  workflow tree (`checks({ dir: changedPackage() })`); nested steps run under
  the reserved `$workflow` segment. Cycles are rejected.
- **Queueing.** `await myWorkflow.run(input?)`,
  `await myWorkflow.enqueue(input?, { key? })`,
  `await workflow.enqueue<O>(name, input?, { key? })`.
- **Ambient workflow properties** (return `null`/empty outside a workflow):
  - `workflow.id`: `string | null`
  - `workflow.name`: `string | null`
  - `workflow.input`: `Readonly<Record<string, unknown>> | null`
  - `workflow.workspace`: `WorkspaceHandle | null`
  - `workflow.worktree`: `WorkspaceWorktree | null`
  - `await workflow.sandbox()`: `Promise<SandboxHandle | null>`
  - `workflow.results`: `{ get(def), all(def), byName(name), entries() }`
  - `workflow.sessions`: `{ list(), get(id), byAgent(agentOrId), active() }`
  - `workflow.stats`: `{ sessions, agents, turns, tokens, costUsd?, durationMs }`
- **Observable.** Pass `workflow` to `observe(workflow, ...)` for `RunEvent`s.

---

## Triggers

All triggers **must be exported** (`export const ...`) to register.

### `schedule`

```ts
// Target a step, workflow, or childless locked node
export const morning = schedule(release).at({
  hour: 9,
  minute: 0,
  weekday: ["mon", "tue", "wed", "thu", "fri"],
});
export const periodic = schedule(deploy({}, { env: "staging" })).every("30m");

// Callback schedule
export const daily = schedule("daily-check")
  .at({ hour: 8 })
  .do(async () => { /* ... */ });
```

- **Intervals.** Positive integer + `"s"` | `"m"` | `"h"` | `"d"`.
- **Calendar slots.** `{ hour, minute?, weekday? }` in local timezone
  (`weekday`: `"sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat"` or array).
- **Rules.** Target nodes must be childless and named; wrap trees with children
  in an exported `workflow("name", tree)`.

### `monitor`

```ts
// File glob monitor (relative to workspace root)
export const docsWatch = monitor("docs/**/*.md")
  .name("docs-watch") // one word; CLI key for `marbles trigger docs-watch`
  .every("5m")        // default "1m"
  .do(({ change, files }) => {
    if (files?.modified.length) return release();
  });

// HTTP monitor
export const healthWatch = monitor("https://status.example.com/health")
  .name("api-health")
  .request(async () => ({ headers: { Authorization: `Bearer ${process.env.TOKEN}` } }))
  .strict()           // optional (HTTP only): skip handler on non-2xx/3xx status
  .retries(3)         // optional: handler retry count before recording failure (default 3)
  .every("5m")
  .do(({ change, response }) => {
    if (change.kind === "http" && response?.status !== 200) {
      return deploy({}, { env: "staging" });
    }
  });
```

- Redirects follow to the final response, `304` counts as no change, and
  network errors or statuses outside 2xx/3xx record a poll failure (`.strict()`
  skips the handler on bad statuses; without it the handler still runs).
- `.retries(count)` retries throwing handlers before recording failure state
  (`stage`, `error`, `since`, `count`), shown in the dashboard and MCP view.
- Returning a childless locked node launches it; returning `undefined` launches
  nothing.
- Schedules and monitors share one key space; colliding keys fail at load.

### `observe`

```ts
export const onRun = observe(
  run,
  (event) => {
    if (event.type === "run.failed") {
      feed.log.error("Run failed:", event.data.runId);
    }
  },
  {
    name: "audit-failures", // optional if exported as named const
    types: ["run.failed"],  // optional event filter
    timeout: 5_000,         // optional ms timeout per call (aborts event.signal)
    retries: 1,             // optional retry count on throw/timeout (default 1)
    concurrency: 1,         // optional concurrent calls per observer (default 1)
  }
);
```

- **Event shape.** Every delivered `MarblesEvent` has
  `{ id, type, timestamp, scope, data, signal, propagate }`, where `scope` is
  the originating workspace ID, `event.data` holds the domain payload (without
  `id`, `at`, or `type`), `event.signal` is an `AbortSignal` that aborts on
  timeout, and `await event.propagate()` adds the nearest enclosing registered
  workspace as a receiver on the same delivery record.
- **Observable sources.** `tasks`, `run`, `workflow`, `agent`, `artifact`,
  `sandbox`, `workspace`.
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
| `run.id`, `run.path`, `run.signal`, `run.session`, `run.cwd`, `run.workspace`, `run.worktree` | `null` | Live active run/frame metadata (`run.cwd` tracks active worktrees) |
| `await run.sandbox()` | `null` | Shared `SandboxHandle` for the active run (lazily started) |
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
| `feed.milestone(entry)` | Emits a Feed milestone entry (`{ title, body?, media? }`; requires active run). |
| `feed.result(entry)` | Emits a Feed result entry (requires active run). |
| `feed.artifact(def, files, entry?)` | Writes a new version of `def` and posts a linked Feed result entry (requires active run). |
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
  - `reviewer.session(options?)` / `agent.session(reviewer, options?)`: opens
    a multi-turn `Session` (`{ cwd?, session?, sandbox?, maxTurns?, compaction?, authorization? }`).
  - `reviewer.extend({ provider?, model?, settings?, input? })`: returns a new
    agent keeping the same ID (`settings` deep-merge; `output` and arrays
    replace whole; changing `provider` without an explicit `model` clears any
    inherited `model`).
- **Observable.** `observe(agent, ...)` emits `SessionChangeEvent`s.
- See [Agent sessions](/marbles/reference/operations/agent-sessions) for compaction,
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

- `usage.list()`: registered account names (default includes `"anthropic"` and
  `"openai"` when signed in).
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
export const docs = workspace({ path: "../docs" });

export const checkNotes = step("check-notes").do(async () => {
  const notes = await workspace.readText("notes.md");
  const loaded = await workspace.load({ path: "../docs" });
  return { hasNotes: notes !== null, loadedRoot: loaded.root };
});
```

- Operations (available directly on `workspace`, `workspace.current`, declared
  `workspace({ path })`, and `await workspace.load(...)`): `root`, `files()`,
  `entries()`, `read(pathOrId)`, `readText(path)`, `readBytes(path)`,
  `write(path, data)`, `save({ fileId, text, expectedDigest })`,
  `createFile({ path, text })`, `refresh()`, `scan()`, `summary()`, and `git`
  (`head`, `isDirty`, `status`, `hasBranch`, `withWorktree`, `worktree`,
  `worktrees`).
- `workspace.current` remains available as an alias for the current workspace
  handle.
- Observable via `observe(workspace, ...)`.

### `git`

```ts
const head = await git.head();
const dirty = await git.isDirty();
const exists = await git.hasBranch("feature/x");
const snapshot = await git.status();
const active = await git.listWorktrees();
```

- Ambient Git handle bound to the active workspace or worktree (`root`,
  `head()`, `isDirty()`, `hasBranch(name)`, `status()`, `listWorktrees()`).

### `worktree`

```ts
await using wt = await worktree.create({
  base: "HEAD",     // optional; defaults to "HEAD"
  branch: "feat/x", // optional; detached when omitted
  reuse: true,      // optional; check out existing branch without detached HEAD
});
await wt.exec(["bun", "test"]);
const head = await wt.git.head();
const dirty = await wt.git.isDirty();
const files = await wt.files();
```

- `worktree.create(options?)` returns a `WorktreeHandle` implementing
  `[Symbol.asyncDispose]()` (delegating to an idempotent `remove()`), plus
  `root`, `branch`, `repository`, `git`, `exec(argv, options?)`, and workspace
  file operations (`files()`, `entries()`, `read(...)`, `save(...)`,
  `createFile(...)`, `refresh()`, `registration()`, `scan()`, `summary()`).
- `worktree.current`: active run/workflow `WorkspaceWorktree | null` (matches
  `run.worktree`).
- `worktree.list()`: lists active worktrees in the current repository.

### `sandbox`

```ts
export const box = sandbox({
  image: "docker.io/oven/bun:1-slim",
  mount: ".",            // "." | "none" | WorkspaceInstance
  access: "read-write",  // "read-write" (default) | "read-only" | "copy-on-write"
  executable: true,
  workdir: "/workspace",
  network: "none",
  resources: { cpus: 2, memoryBytes: 1024 * 1024 * 1024 },
});

export const scratch = sandbox({ files: { "main.py": "print(1)" } });
```

- Operations on a `SandboxInstance` (lazily boots container on first call):
  `exec(cmd, opts?)` (returns `{ exitCode, stdout, stderr }`), `filesystem`
  (`readFile`, `writeFile`, `copyIn`, `copyOut`, etc.), `commands`,
  `processes`, `services`, `ports`, `shell`, `volumes`, `diff(opts?)` (on
  `access: "copy-on-write"` sandboxes, returning `added` / `modified` /
  `deleted` and `extract()`), `persistent(opts?)`, `close()`.
- Static helpers: `sandbox.start(defOrSpec)` and `sandbox.open(id)` return a
  `SandboxHandle` (same facets, with `files` instead of `filesystem`).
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
const version = await report.write({ "report.md": "# Report" }, { metadata?, replace? });
const latest = await report.latest(); // { version, text(path), bytes(path) } | undefined
```

- Static helpers: `artifact.create(...)`, `artifact.get(ref)`,
  `artifact.latest(ref)`, `artifact.listContents(ref)`,
  `artifact.getContent(versionId)`, `artifact.readFile(versionId, path)`,
  `artifact.readRoot(versionId)`, `artifact.write(def, files, opts?)`.
- Observable via `observe(artifact, ...)`.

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
| `profile` | Workspace | `HarnessPermissionProfile` |
| `sandbox` | Workspace | `boolean \| SandboxSpec \| SandboxInstance` |
| `worktree` | Workspace | `boolean \| { base?, branch?, cleanup?, ifNotGit? }` |
| `include` | Workspace (`index.ts` only) | `readonly string[]` |
| `exclude` | Workspace (`index.ts` only) | `readonly string[]` |

---

## Providers

Marbles detects [installed harnesses](/marbles/core/agents/providers#built-in-providers)
automatically. Register API gateways in `.foundry/marbles/index.ts`.

```ts
import { defineConfig } from "@foundry.sh/marbles";
import { gateway } from "@foundry.sh/marbles/providers/gateway";
import { vercel } from "@foundry.sh/marbles/providers/vercel";

export default defineConfig({
  providers: [vercel, gateway],
});
```

Define a custom provider plugin with `defineProvider` from
`@foundry.sh/marbles/providers` and pass it in `providers`. See
[Providers](/marbles/core/agents/providers).
