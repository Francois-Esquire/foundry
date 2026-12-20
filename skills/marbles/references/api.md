# Marbles Authoring API Reference

Complete reference for `@foundry.sh/marbles`, workspace config, step context,
triggers, observers, ambient facades, providers, and CLI commands.

## Contents

1. [Exports & Subpaths](#exports--subpaths)
2. [Workspace Config (`defineConfig`)](#workspace-config-defineconfig)
3. [Resources (`agent`, `prompt`, `skills`, `workspace`, `sandbox`, `artifact`)](#resources)
4. [Steps & Workflows (`step`, `workflow`, `bail`, `durable`)](#steps--workflows)
5. [Ambient Runtime (`run` & `feed`)](#ambient-runtime-run--feed)
6. [Triggers & Observers (`schedule`, `monitor`, `observe`)](#triggers--observers)
7. [Ambient Facades (`tasks`, `models`, `usage`)](#ambient-facades)
8. [Providers (`@foundry.sh/marbles/providers/*`)](#providers)
9. [CLI Reference](#cli-reference)

---

## Exports & Subpaths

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

### Other package subpaths

| Subpath | Purpose |
| --- | --- |
| `@foundry.sh/marbles/lib` | Portable programmatic host layer (`Engine`, `Catalog`, `collectCatalog`, `defineWorkspace`, `moduleSource`, `Tasks`, `MemoryTaskStore`, `TaskError`, `CommandError`, `PromptError`) |
| `@foundry.sh/marbles/providers` | `defineProvider` type/tagging helper for custom `ProviderPlugin` definitions |
| `@foundry.sh/marbles/providers/<name>` | Built-in provider plugins: `claude-code`, `codex`, `gateway`, `pi`, `vercel` |

For structured model output, import `Output` directly from `"ai"`:

```ts
import { Output } from "ai";
```

---

## Workspace Config (`defineConfig`)

Export `defineConfig(...)` as the `default` export of `.foundry/marbles/index.ts`
for workspace-wide configuration. When present, `index.ts` loads before any
other file in `.foundry/marbles/`.

```ts
// .foundry/marbles/index.ts
import { defineConfig } from "@foundry.sh/marbles";
import { gateway } from "@foundry.sh/marbles/providers/gateway";
import { vercel } from "@foundry.sh/marbles/providers/vercel";

export default defineConfig({
  pools: {
    default: 4,
    deploy: { limit: 1 },
  },
  providers: [vercel, gateway],
  include: ["./workflows/**/*.ts", "daily.ts"],
  exclude: ["workflows/drafts/", "workflows/skip.ts"],
});
```

| Field | Scope | Notes |
| --- | --- | --- |
| `pools` | Workspace (`index.ts`) | Map of pool name to positive integer, `Infinity`, or `{ limit }`. |
| `providers` | Workspace (`index.ts`) | Array of `ProviderPlugin` objects from `@foundry.sh/marbles/providers/*` or custom `defineProvider(...)`. |
| `include` | Workspace (`index.ts` only) | Glob patterns relative to `.foundry/marbles/` selecting which sibling modules load. `index.ts` itself always loads (`include: []` loads only `index.ts`). |
| `exclude` | Workspace (`index.ts` only) | Glob patterns relative to `.foundry/marbles/` skipping matching sibling modules (trailing `/` matches a whole directory). |
| `pool` | Per-file | Routes steps/workflows declared in *this* file to a named pool declared in `pools`. |
| `sandbox` | Workspace (`index.ts`) | Default sandbox for every run (workflows, standalone steps, schedules): `true`, a `SandboxSpec`, a `SandboxInstance`, `box.persistent()`, or `false` (CI kill-switch). |
| `worktree` | Workspace (`index.ts`) | Default worktree for every run: a boolean or a policy such as `{ base: "HEAD", cleanup: "always", ifNotGit: "skip" }`. |

Leading-underscore files and folders (`_helper.ts`, `_shared/`) are excluded
from discovery automatically while remaining importable.

---

## Resources

### `agent`

```ts
// Static agent
export const reviewer = agent({
  name: "reviewer",       // optional; else export name, else prompt digest
  provider: "claude-code", // optional: omitted uses first installed CLI
  model: "sonnet",        // optional: or "provider/model" without provider
  skills: skills.load(),  // optional SkillSet
  mcp: [],                // optional AgentMcpServer[]
  settings: { temperature: 0 }, // optional TurnCallSettings (including `output`)
  prompt: "Review without editing.",
});

// Deferred/function agent (resolved per session, supports JSON input via .extend)
export const specialist = agent(
  "specialist",
  async (_route, input?: { area: string }) => ({
    prompt: `Audit the ${input?.area ?? "general"} subsystem.`,
  })
);
```

Instance methods & static helpers:
- `reviewer.session(options?)` or `agent.session(reviewer, options?)` — open a multi-turn conversation (`{ cwd?, session?, sandbox?, maxTurns?, compaction?, authorization? }`); returns `{ generate, stream, ref, harness }`.
- `reviewer.generate(input, options?)` — single turn on a fresh session; returns `{ text, output, usage, result? }`. It runs in the current worktree, or the workspace when there is none; pass `{ cwd }` to run it somewhere else (not allowed when the run has a sandbox).
- `reviewer.stream(input, options?)` — streaming turn (`SessionStream`).
- `reviewer.extend({ provider?, model?, settings?, input? })` — returns a new agent preserving the same ID (settings deep-merge; `output` and arrays replace whole).

### `prompt`

Tagged template or string function that parses Foundry prompt references and
interpolates referenceable `agent` or `skills.define(...)` values:

```ts
const reviewSkill = skills.define({ manifest: "---\nname: review\ndescription: Review\n---\nCheck edge cases." });
const p = prompt`Follow ${reviewSkill} and consult ${reviewer}.`;
```

Accepts nested `Prompt` objects too. Pass into `agent({ prompt: p })` or `session.generate(p)`.

### `skills`

```ts
const inline = skills.define({
  manifest: "---\nname: review\ndescription: Review diffs\n---\nBe concise.",
  files: { "checklist.md": "- Check error handling" }, // optional companion files
});

const loaded = skills
  .load()                      // ~/.foundry/skills + workspace skills/
  .add("./skills/review/*")    // glob of folders containing SKILL.md
  .add(inline)                 // Skill from skills.define(...)
  .add({ manifest: "---\nname: quick\ndescription: Quick\n---\nKeep it short." }) // inline SkillSource
  .pick("review", "quick");    // narrow to named skills

const empty = skills.none();   // start with no global/workspace skills
```

### `workspace`

```ts
export const docs = workspace({ path: "../docs" }); // relative to workspace root
const files = await workspace.files();
const loaded = await workspace.load({ path: "../docs" });
```

Instance operations: `root`, `files()`, `entries()`, `read(fileId)`,
`save({ fileId, text, expectedDigest? })`, `createFile({ path, text })`,
`refresh()`, `scan()`, `summary()`, `git` (`root`, `head`, `isDirty`,
`status`, `hasBranch`, `worktree`, `worktrees`, `openWorktree`). To run work in a throwaway worktree, use
`worktree.create(options?, body)`: it cuts a worktree from the current
workspace, runs `body(wt)` with it as the active checkout (sessions and
`run.exec` inside use it as cwd), and removes it when the body returns or
throws. `await using wt = await worktree.create(options?)` returns a handle
instead.

### `sandbox`

```ts
export const box = sandbox({
  image: "docker.io/oven/bun:1-slim",
  mount: ".",           // "." (active cwd/worktree), "none", or a declared workspace
  access: "read-write", // "read-write" (default), "read-only", or "copy-on-write"
  executable: true,     // required to execute files from a mounted workspace
  workdir: "/workspace",
  network: "none",
  resources: { cpus: 2, memoryBytes: 1024 * 1024 * 1024 },
});

export const scratch = sandbox({
  files: { "check.py": "print('ok')" }, // seeded under /workspace, no host mount
});
```

Instance operations (lazily starts container on first call; shared across steps
within a workflow): `exec(cmd, opts?)`, `filesystem` (`readFile`, `writeFile`,
`copyIn(files, opts?)`, `copyOut(path, opts?)`, ...), `commands`, `processes`,
`services`, `ports`, `shell`, `volumes`, `diff(opts?)` (available on
`access: "copy-on-write"` sandboxes to inspect `added`/`modified`/`deleted`
and `extract()` changed files only), `persistent(opts?)` (opts in to cross-run
warm container reuse), `close()`.
Static helpers: `sandbox.start(defOrSpec)` and `sandbox.open(id)`.
`sandbox.current` is a synchronous property, not a call. It is `null` when
no sandbox is configured for the run, under `sandbox: false`, or outside a
run. Otherwise it is the configured sandbox (the step's own, else the one
inherited from its workflow or run) as a handle with the definition's fields
(`image`, `mount`, `access`, `files`, ...) and `exec`, `filesystem`,
`commands`, `ports`, `processes`, `services`, `shell`, `volumes`, and `diff`.
Each operation returns a promise and starts the container on first use.
`status` is `"configured"` before the container starts in this run attempt,
`"starting"` while it boots, and `"running"` after. `id` is the container's
id once it is running and `null` before. Both are synchronous. It has no
`close`. Use it as
`const box = sandbox.current; if (box) await box.exec(["ls"]);`. `image` is
optional and defaults to `@foundry/sandbox`'s default container image.

### `artifact`

```ts
export const weeklyReport = artifact({
  name: "weekly-report",
  type: "text/markdown",
});
```

Instance operations & static helpers:
- `await weeklyReport.write({ "report.md": "# ..." }, { metadata?, replace? })` writes the files.
- `const latest = await weeklyReport.latest()` resolves to `{ version, text(path), bytes(path) }` or `undefined`.
- The run's own artifact, shared by every step in the run, is the `artifact` word itself: `artifact.write(path, content)`, `artifact.write(files)`, `artifact.read(path)`, `artifact.readText(path)`, `artifact.files()`, `artifact.id`, `artifact.populated`, `artifact.latest()`, `artifact.get()`. Post it with `feed.post({ artifact, title })`.
- Static helpers: `artifact.create(...)`, `artifact.get(ref)`, `artifact.latest(ref)`, `artifact.listContents(ref)`, `artifact.getContent(versionId)`, `artifact.readFile(versionId, path)`, `artifact.readRoot(versionId)`, `artifact.write(def, files, opts?)`.

---

## Steps & Workflows

### `step`

```ts
export const build = step("build")
  .describe("Build one package")
  .input(z.object({ target: z.string() }))
  .output(z.object({ ok: z.boolean() }))
  .config({
    timeout: "5m", // "30s" | "10m" | ms
    retry: {
      maxAttempts: 3, // includes first attempt
      backoff: { kind: "exponential", initial: "2s", factor: 2, max: "30s" },
    },
  })
  .do(async ({ target }) => {
    const res = await run.exec(["bun", "run", "build", "--filter", target], {
      throwOnError: false,
    });
    if (res.exitCode === 2) {
      return bail({ reason: "bad-target", target });
    }
    if (res.exitCode !== 0) throw new Error(res.stderr);
    return { ok: true };
  });

// Single-command shortcut ($key substitutes validated input keys without shell parsing)
export const install = step("install")
  .input(z.object({ pkg: z.string() }))
  .exec("bun add $pkg", { throwOnError: true });

export const lint = step("lint", () => run.exec(["bun", "run", "lint"]));

export const total = step<{ items: number[] }, number>(
  "total",
  ({ items }) => items.length
);
```

- `step(name)` requires a name. `step(name, fn)` is the same as `step(name).do(fn)`; settings stay as builder methods.
- A step with `.input(schema)` receives validated input. Without one, in a workflow chain, it follows the previous-result rule below.
- `step<Input, Output>(name, fn)` and `step<Input, Output>(name).do(fn)` type a step that has no schema. The type arguments are compile-time only: no run-time validation, nothing in a workflow's input schema. Use `.input(schema)` to validate.
- Inside a running step or workflow body, `await step("Read diff", () => ...)` runs it as a child step with no input.

- `bail(error)` — return from `.do()` to fail the step immediately without retrying (skips output schema validation).
- `durable([name,] work, deps?)` — retain a durable call's successful JSON value across retries, scheduled executions, and engine generations under a durable key derived from the owning callback, optional name, callback source, and `deps`.
- Direct execution: `await run.invoke(build, { target: "marbles" })`.
- Queueing: `await run.enqueue(build, { target: "marbles" }, { key? })` or by name with `await run.enqueue("build", ...)`.

### `workflow` and composition

```ts
workflow(name, async () => result);

workflow(name)
  .describe(text)
  .config({ workspace?, worktree?, sandbox? })
  .input(schema)
  .parallel({ key: target })
  .next(target);

workflow(name)
  .parallel(step("Lint", lint), step("Run tests", test))
  .next(step("Verdict", (results) => results["Run tests"]));

workflow(name)
  .input(schema)
  .do(async (input) => result);
```

A workflow is a chain of `.parallel({ ... })` and `.next(...)` stages, or one body. A step or workflow is a plain object and cannot be called. `patterns.md` ("Writing a workflow as a chain or as one body") has a worked example of each form.

- **`.input(schema)`.** Declares the workflow's input, which is an object. A schema for a string, a number, or an array is a compile error.
- **`.parallel({ key: target })` / `.next(target)`.** Pass step or workflow definitions directly without invoking them; unbound input keys bubble up into the workflow's inferred input type and runtime schema. `.parallel` takes a record of steps or workflows, or the branches as arguments, which keys the result by each branch's own name: pass arguments when the step names are the keys you want, and use the record form to choose keys. `.next` takes one step, workflow, or `.with(...)` binding, as in `review.with({ target: "packages" })`.
- **Previous-result rule.** A step with no `.input(schema)` receives the previous stage's result as its argument, typed with no annotation: the workflow input for the first stage, the record of branch results after `.parallel({ ... })`. A step with a schema receives the keys it names from the previous stage's output and from workflow input.
- **Original input.** After the first stage a step with no schema sees only the previous result. Read the launch input from `workflow.input` inside the step, or write the workflow as one body.
- **`.do(async (input) => ...)`.** Runs the whole workflow as one inline durable body (same execution semantics as `step(name).do(...)`). An awaited step runs as a child step with no input; use `await run.invoke(target, input)` to run a step or workflow that takes input.
- **`workflow(name, body)`.** The short form of `workflow(name).do(body)` for a workflow with no input, as `step(name, fn)` is for a step.
- **`.config({ workspace?, worktree?, sandbox? })`.** `workspace` is the target workspace (default `workspace.current`). `worktree` is a boolean or a policy such as `{ base: "main", cleanup: "on-success" }` for an ephemeral Git worktree. `sandbox` is `true`, `false`, a `SandboxSpec`, a `SandboxInstance`, or `box.persistent()`.

- Ambient workflow properties (read from the active workflow run, `null`/empty outside a workflow):
  - `workflow.id` (`string | null`), `workflow.name` (`string | null`), `workflow.input` (`Record<string, unknown> | null`).
  - `workflow.results.get(stepDef)` — typed latest completed output for `stepDef` (durable across crash/replay).
  - `workflow.results.all(stepDef)` — typed array of all completed outputs when `stepDef` ran multiple times.
  - `workflow.results.byName(name)` and `workflow.results.entries()`.
  - `workflow.sessions` — real-time durable session registry across steps and nested workflows: `.list()`, `.get(id)`, `.byAgent(agentOrId)`, `.active()`. Each entry exposes `{ id, agentId, kind, ref, status, stats, stepPath, createdAt, updatedAt }`.
  - `workflow.stats` — live rollup `{ sessions: { total, running, idle, waiting, closed }, agents: { count, ids }, turns, tokens, costUsd?, durationMs }`.
- A workflow can be nested inside another workflow: pass it to `.next(...)` or `.parallel({ ... })` in a chain, or `await run.invoke(child, input)` in a body (`$workflow` is a reserved child key; cycles are rejected).
- Running / queueing: `await run.invoke(release)`, `await run.enqueue(deploy, { env: "prod" }, { key: "prod-1" })`.

---

## Ambient Runtime (`run` & `feed`)

Callbacks take only their own data (`step(name).do(input)`, `workflow().do(input)`, `schedule(...).do()`, `monitor().do({ change, files, response })`, `observe(src, event)`). Use `run` and `feed` anywhere inside steps, `.do(...)` bodies, schedules, monitors, `durable()` blocks, or shared helper functions.

### `run`

| Member | Outside a run | Inside a run |
| --- | --- | --- |
| `run.active` | `false` | `true` |
| `run.id`, `run.path`, `run.signal`, `run.session`, `run.cwd` | `null` (failsafe; `fetch(url, { signal: run.signal })` works directly) | Live active run/frame metadata (`run.cwd` follows the active worktree) |
| `run.sessions` / `run.stats` | Empty collection / zeroed stats | Real-time tracked sessions (`.list()`, `.get(id)`, `.byAgent(...)`, `.active()`) and live token/agent/session stats |
| `run.invoke(targetOrName, input?)` | Starts a fresh run on the active host | Runs as a durable child frame under the current run |
| `run.enqueue(targetOrName, input?, opts?)` | Enqueues a background run | Enqueues a background run linked to the current run |
| `run.get(runId)` / `run.list(query?)` | Queries run history | Queries run history |
| `run.exec(argv, opts?)` | Throws (`requires an active run`) | Runs tracked command (`{ cwd?, environment?, sandbox?, throwOnError? }`; auto-drills active run sandbox, pass `sandbox: false` to opt out) |
| `run.ask.question(...)` / `run.ask.approval(...)` | Throws (`requires an active run`) | Suspends the run durably until answered |
| `run.stream.write(v)` / `run.stream.pipe(src)` | No-op | Writes to the active run stream |
| `run.abort(reason?)` | No-op | Aborts the active run |

### `feed`

| Member | Behavior |
| --- | --- |
| `feed.post({ title, caption?, artifact?, milestone?, ... })` | Emits a Feed entry for the active run (throws outside a run). `artifact` links an artifact (a declared artifact, or the `artifact` word for the run's own); `milestone: true` posts a milestone instead of a result. |
| `feed.log(...args)` / `.debug/.info/.warn/.error` | Logs to the active step/workflow run, falling back safely to host logging outside a run. |

---

## Triggers & Observers

All triggers and observers **must be exported** (`export const ...`) to register.

### `schedule`

```ts
export const weekdayMorning = schedule(release).at({
  hour: 9,
  minute: 0, // default 0
  weekday: ["mon", "tue", "wed", "thu", "fri"], // "sun".."sat" or omit for daily
});

export const periodic = schedule(deploy.with({ env: "staging" })).every("30m");
// Intervals: positive integer + "s" | "m" | "h" | "d"
```

### `monitor`

```ts
// File glob monitor (relative to workspace root; .retries(n) defaults to 3)
export const docsWatch = monitor("docs/**/*.md")
  .name("docs-watch") // one word, used with `marbles trigger docs-watch`
  .retries(3)         // handler retries before recording failure (default 3)
  .every("5m")        // default "1m"
  .do(release);

// HTTP monitor (redirects followed; 304 is no change; statuses outside 2xx/3xx fail the poll; .strict() skips the handler on bad status)
export const apiWatch = monitor("https://status.example.com/health")
  .name("api-health")
  .request(async () => ({ headers: { Authorization: `Bearer ${process.env.TOKEN}` } }))
  .strict() // omit .strict() if .do() should still inspect 4xx/5xx responses
  .retries(3)
  .every("5m")
  .do(async ({ change, response }) => {
    if (change.kind === "http" && response?.ok) {
      await run.enqueue(deploy, { env: "staging" });
    }
  });
```

### `observe`

Subscribe to workspace events emitted by `workflow`, `run`, `agent`, `artifact`,
`sandbox`, `workspace`, `worktree`, or `tasks`. Each handler takes one argument, a delivered
`MarblesEvent` with `{ id, type, timestamp, scope, data, signal, propagate }`
(`scope` is the workspace id where the event happened, domain fields without
`id`, `at`, or `type` live under `event.data`, `event.signal` is an
`AbortSignal` that aborts on timeout, and `await event.propagate()` adds the
nearest enclosing registered workspace by real path to the same delivery record
immediately, once per workspace, stopping when there is no observer of the
source or no outer workspace, and dropping undelivered offline receivers after
seven days).
Each observer runs independently over its own async generator, retrying throws
or timeouts up to `retries` times (default `1`) while stepping aside so events
behind it are not blocked, and deleting successful delivery records immediately
while keeping permanently failed records for seven days in `marbles workspaces`.
Observers run lightweight by default (`run.active === false`, `run.id === null`);
call `durable(...)`, `run.invoke(...)`, or `run.enqueue(...)` inside an observer
to start a durable run:

```ts
export const onRunChange = observe(
  run,
  (event) => {
    if (event.type === "run.completed") {
      feed.log("completed", event.data.runId);
    }
  },
  {
    name: "audit-runs",        // optional if exported as a named const
    types: ["run.completed"],  // optional event-type filter
    timeout: 5_000,            // optional ms timeout per invocation (aborts event.signal)
    retries: 1,                // optional retry count on throw or timeout (default 1)
    concurrency: 1,            // optional concurrent calls per observer (default 1)
  }
);
```

For `tasks` only, `tags: readonly string[]` runs the handler only
when a task gains one of the tags (created with it, or updated to have it), and
narrows `event.data.tasks` to those tasks. Other changes are not delivered to
that observer, do not fail, and are not retried. On any other source it is a
type error and a `TypeError`. `patterns.md` ("Task-driven outer loop") has an
example.

---

## Ambient Facades

### `tasks`

Workspace-scoped task graph (also observable via `observe(tasks, ...)`):

```ts
const epic = await tasks.create({ title: "Ship v1", tags: ["release"] });
const sub = await tasks.create({ title: "Verify", parentId: epic.id });
const dep = await tasks.create({
  title: "Publish",
  parentId: epic.id,
  dependsOn: [sub.id],
});

const { items: ready } = await tasks.ready({ tags: { all: ["release"] } });
await tasks.start(sub.id, { expectedRevision: sub.revision, requireReady: true });
await tasks.complete(sub.id);
const tree = await tasks.get(epic.id, { depth: 2 });
```

Other methods: `list(query?)`, `availability(id)`, `children(id, opts?)`,
`getWithRelations(id, opts?)`, `dependencies(id)`, `update(id, patch)`,
`move(id, parentId)`, `addDependency(id, depId)`, `removeDependency(id, depId)`,
`cancel(id)`, `reopen(id)`, `delete(id)`.

### `models`

```ts
const canClaude = models.available({ provider: "claude-code", model: "sonnet" });
const hasCodex = models.available("codex");
```

### `usage`

```ts
const accounts = usage.list();
const snapshots = await usage.query({ since: "7d" }); // or usage.query("claude", { since: "24h" })
const remaining = await usage.share("claude", "weekly"); // "hourly" | "weekly" | "monthly" | "custom"
const budget = await usage.budget("team-cap");
if (!usage.has("team-cap")) {
  usage.add({
    name: "team-cap",
    billing: {
      cap: 200,
      readSpend: async () => ({
        spent: 42.5,
        startsAt: new Date("2026-11-01"),
        resetsAt: new Date("2026-12-01"),
      }),
    },
  });
}
```

---

## Providers

Claude Code and Codex are available by default when installed. Enable opt-in
providers (`vercel`, `gateway`, `pi`) by importing each from
`@foundry.sh/marbles/providers/<name>` and listing it in `providers` in
`.foundry/marbles/index.ts`, as in [Workspace Config](#workspace-config-defineconfig).

To author a custom provider plugin, wrap it with `defineProvider` from
`@foundry.sh/marbles/providers` and include it in `providers: [...]`.

---

## CLI Reference

| Command | Purpose |
| --- | --- |
| `marbles` | Open interactive dashboard (starts background daemon if needed) |
| `marbles list [--json]` | Load and validate `.foundry/marbles/`, print steps, workflows, schedules, monitors, and observers without executing bodies |
| `marbles trigger <name-or-key> [--input '<json>']` | Run a step, workflow, schedule, or monitor and stream output |
| `marbles trigger <name> --async [--key <k>] [--input '<json>']` | Enqueue asynchronously and print its `runId` |
| `marbles watch <runId>` | Stream live output of a running execution |
| `marbles start` / `marbles stop` | Manage the shared background Marbles daemon |
| `marbles stop --workspace` | Detach only the current workspace so it stops running and will not auto-host on restart |
| `marbles mcp` | Serve this workspace over stdio for an MCP client (never starts the daemon) |
| `marbles settings [list \| get <key> \| set <key> <value> \| themes]` | View or update global CLI settings (such as `theme`) |
| `marbles runs` / `tasks` / `sessions` / `artifacts` / `sandboxes` / `workspaces` | Inspect workspace resources (`--json` supported) |
| `marbles artifacts get <id> --file <path>` | Write one artifact file's current content to stdout (`--json` gives `{ id, path, content }`) |
| `marbles artifacts get <id> --include blobs` | Add each file's on-disk blob path to the artifact's file list (`blob` in `--json`) |
| `--source <path>` | Override authoring folder or module (default: `./.foundry/marbles`) |
