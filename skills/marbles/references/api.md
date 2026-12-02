# Marbles Authoring API Reference

Complete reference for `@foundry.sh/marbles`, workspace config, step context,
triggers, observers, ambient facades, providers, and CLI commands.

## Contents

1. [Exports & Subpaths](#exports--subpaths)
2. [Workspace Config (`defineConfig`)](#workspace-config-defineconfig)
3. [Resources (`agent`, `prompt`, `skills`, `workspace`, `sandbox`, `artifact`)](#resources)
4. [Steps, Workflows & Locking (`step`, `workflow`, `bail`, `durable`)](#steps-workflows--locking)
5. [Ambient Runtime (`run` & `feed`)](#ambient-runtime-run--feed)
6. [Triggers & Observers (`schedule`, `monitor`, `observe`)](#triggers--observers)
7. [Ambient Facades (`tasks`, `models`, `usage`)](#ambient-facades)
8. [Providers (`@foundry.sh/marbles/providers/*`)](#providers)
9. [CLI Reference](#cli-reference)

---

## Exports & Subpaths

### Top-level authoring entry (`@foundry.sh/marbles`)

Portable, Web-standard entry point (19 runtime exports + companion TypeScript types):

```ts
import {
  agent,
  artifact,
  bail,
  defineConfig,
  durable,
  feed,
  models,
  monitor,
  observe,
  prompt,
  run,
  sandbox,
  schedule,
  skills,
  step,
  tasks,
  usage,
  workflow,
  workspace,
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
- `reviewer.generate(input, options?)` — single turn on a fresh session; returns `{ text, output, usage, result? }`.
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
const files = await workspace.current.files();      // active workspace handle
const loaded = await workspace.load({ path: "../docs" });
```

Instance operations: `root`, `files()`, `entries()`, `read(fileId)`,
`save({ fileId, text, expectedDigest? })`, `createFile({ path, text })`,
`refresh()`, `scan()`, `summary()`, `git` (`status`, `diff`, `hasBranch`,
`withWorktree`, `worktree`, etc.).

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
Static helpers: `sandbox.start(defOrSpec)` and `sandbox.open(id)`. `image` is
optional and defaults to `@foundry/sandbox`'s default container image.

### `artifact`

```ts
export const weeklyReport = artifact({
  name: "weekly-report",
  type: "text/markdown",
});
```

Instance operations & static helpers:
- `await weeklyReport.write({ "report.md": "# ..." }, { metadata?, replace? })` — appends a version.
- `const latest = await weeklyReport.latest()` — `{ version, text(path), bytes(path) }` or `undefined`.
- Static helpers: `artifact.create(...)`, `artifact.get(ref)`, `artifact.latest(ref)`, `artifact.listContents(ref)`, `artifact.getContent(versionId)`, `artifact.readFile(versionId, path)`, `artifact.readRoot(versionId)`, `artifact.write(def, files, opts?)`.

---

## Steps, Workflows & Locking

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
      check: false,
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
  .exec("bun add $pkg", { check: true });
```

- `bail(error)` — return from `.do()` to fail the step immediately without retrying (skips output schema validation).
- `durable([name,] work, deps?)` — retain a durable call's successful JSON value across retries, scheduled executions, and engine generations under a durable key derived from the owning callback, optional name, callback source, and `deps`.
- Direct execution: `await run.invoke(build, { target: "marbles" })` or `await build.run({ target: "marbles" })`.
- Queueing: `await run.enqueue(build, { target: "marbles" }, { key? })`, `await build.enqueue(...)`, or `await step.enqueue("build", ...)`.

### `workflow` and locking

```ts
// Static trees: children first, literal input second
export const release = workflow(
  "release",
  publish.parallel({
    findings: review({}, { target: "packages" }),
    build: build({}, { target: "marbles" }),
  })
);

// Dynamic/parameterized setup with per-workflow execution environment config
export const deploy = workflow("deploy")
  .describe("Deploy to an environment")
  .config({
    workspace: apiRepo,                               // optional target workspace (default: workspace.current)
    worktree: { base: "main", cleanup: "on-success" }, // ephemeral git worktree (boolean or policy)
    sandbox: box,                                     // true | false | SandboxSpec | SandboxInstance | box.persistent()
  })
  .input(z.object({ env: z.enum(["staging", "prod"]) }))
  .do((input) => push({ build: build({}, { target: input.env }) }));
```

- Ambient workflow properties (read from the active workflow run, `null`/empty outside a workflow):
  - `workflow.id` (`string | null`), `workflow.name` (`string | null`), `workflow.input` (`Record<string, unknown> | null`).
  - `workflow.workspace` (`WorkspaceHandle | null`), `workflow.worktree` (`WorkspaceWorktree | null`), `await workflow.sandbox()` (`Promise<SandboxHandle | null>`).
  - `workflow.results.get(stepDef)` — typed latest completed output for `stepDef` (durable across crash/replay).
  - `workflow.results.all(stepDef)` — typed array of all completed outputs when `stepDef` ran multiple times.
  - `workflow.results.byName(name)` and `workflow.results.entries()`.
  - `workflow.sessions` — real-time durable session registry across steps and nested workflows: `.list()`, `.get(id)`, `.byAgent(agentOrId)`, `.active()`. Each entry exposes `{ id, agentId, kind, ref, status, stats, stepPath, createdAt, updatedAt }`.
  - `workflow.stats` — live rollup `{ sessions: { total, running, idle, waiting, closed }, agents: { count, ids }, turns, tokens, costUsd?, durationMs }`.
- Default call `parent({ a: x(), b: y() })` runs children in **series** (`.series(...)`); `parent.parallel({ ... })` runs children concurrently.
- A workflow can be locked as a child inside another workflow (`$workflow` is a reserved child key; cycles are rejected).
- Running / queueing: `await run.invoke(release)`, `await release.run()`, `await run.enqueue(deploy, { env: "prod" }, { key: "prod-1" })`.

---

## Ambient Runtime (`run` & `feed`)

Callbacks take only their own data (`step().do(input)`, `workflow().do(input)`, `schedule(...).do()`, `monitor().do({ change, files, response })`, `observe(src, (event, ctx) => ...)`). Use `run` and `feed` anywhere inside steps, schedules, monitors, `durable()` blocks, or shared helper functions.

### `run`

| Member | Outside a run | Inside a run |
| --- | --- | --- |
| `run.active` | `false` | `true` |
| `run.id`, `run.path`, `run.signal`, `run.session`, `run.cwd`, `run.workspace`, `run.worktree` | `null` (failsafe; `fetch(url, { signal: run.signal })` works directly) | Live active run/frame metadata (`run.cwd` and `run.workspace` follow active worktree/workspace) |
| `await run.sandbox()` | `null` | Shared sandbox handle for the active run (lazily booted) |
| `run.sessions` / `run.stats` | Empty collection / zeroed stats | Real-time tracked sessions (`.list()`, `.get(id)`, `.byAgent(...)`, `.active()`) and live token/agent/session stats |
| `run.invoke(targetOrName, input?)` | Starts a fresh run on the active host | Runs as a durable child frame under the current run |
| `run.enqueue(targetOrName, input?, opts?)` | Enqueues a background run | Enqueues a background run linked to the current run |
| `run.get(runId)` / `run.list(query?)` | Queries run history | Queries run history |
| `run.exec(argv, opts?)` | Throws (`requires an active run`) | Runs tracked command (`{ check?, cwd?, environment?, sandbox? }`; auto-drills active run sandbox, pass `sandbox: false` to opt out) |
| `run.ask.question(...)` / `run.ask.approval(...)` | Throws (`requires an active run`) | Suspends the run durably until answered |
| `run.stream.write(v)` / `run.stream.pipe(src)` | No-op | Writes to the active run stream |
| `run.abort(reason?)` | No-op | Aborts the active run |

### `feed`

| Member | Behavior |
| --- | --- |
| `feed.milestone(entry)` | Emits a Feed milestone entry for the active run (throws outside a run). |
| `feed.result(entry)` | Emits a Feed result entry for the active run (throws outside a run). |
| `feed.artifact(def, files, entry?)` | Writes an artifact version and posts a linked Feed result entry (throws outside a run). |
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

export const periodic = schedule(deploy({}, { env: "staging" })).every("30m");
// Intervals: positive integer + "s" | "m" | "h" | "d"
```

### `monitor`

```ts
// File glob monitor (relative to workspace root)
export const docsWatch = monitor("docs/**/*.md")
  .name("docs-watch") // one word, used with `marbles trigger docs-watch`
  .every("5m")        // default "1m"
  .do(({ files }) => {
    if (files?.modified.length) return release(); // returning a childless locked node launches it
  });

// HTTP monitor (fires when response hash or non-2xx status changes)
export const apiWatch = monitor("https://status.example.com/health")
  .name("api-health")
  .request(async () => ({ headers: { Authorization: `Bearer ${process.env.TOKEN}` } }))
  .every("5m")
  .do(({ change, response }) => {
    if (change.kind === "http" && response?.status !== 200) {
      return deploy({}, { env: "staging" });
    }
  });
```

### `observe`

Subscribe to workspace events emitted by `workflow`, `run`, `agent`, `artifact`,
`sandbox`, `workspace`, or `tasks`. Observers run lightweight by default
(`run.active === false`, `run.id === null`); call `durable(...)`, `run.invoke(...)`,
or `run.enqueue(...)` inside an observer to start a durable run. Handlers receive `(fact, ctx)` where `ctx` is an `ObserveContext`
(`{ workspace: { id, root, name }, source, position, runId, propagated, propagate() }`).
`ctx.workspace` is the origin workspace where the fact originally committed and
`ctx.runId` is the committing run in that origin workspace (or `null`), while
`ctx.position` is the fact's position in the receiving workspace's change log
(not the origin position):

```ts
export const onRunChange = observe(
  run,
  async (event, ctx) => {
    if (event.type === "run.completed") {
      feed.log("completed", event.runId, "in", ctx.workspace.name);
      await ctx.propagate(); // forward one orbit outward to nearest ancestor workspace
    }
  },
  {
    name: "audit-runs",        // optional if exported as a named const
    types: ["run.completed"],  // optional event-type filter
    from: "local",             // "local" (default) | "inner" | "all"
    timeout: 5_000,            // optional ms timeout per invocation
  }
);
```

Outer workspaces receive propagated facts only when their observers opt in via
`{ from: "inner" }` (propagated facts only) or `{ from: "all" }` (local and
propagated). A workspace excluded by the state-directory acceptance check is
skipped so propagation targets the next accepted registered ancestor.
`await ctx.propagate()` appends atomically only when that nearest outer
workspace has at least one live observer opted in for that source (`"inner"` or
`"all"`, with `seenAt` within the target log's retention window—seven days by
default, persisted when delivery starts); otherwise it appends nothing and
resolves to `{ propagated: false, reason: "no-listener" }` without skipping to
a farther ancestor (a removed listener expires back to `"no-listener"` once its
liveness passes the target log's retention). With no outer orbit, it resolves to
`{ propagated: false, reason: "no-outer-orbit" }`. Propagating a fact whose row
in the propagating workspace's own change log has already been compacted (for
multi-hop, the intermediate workspace's own row), or calling `propagate()` from
a stopped delivery, rejects with an `Error` naming the workspace and position
without appending. Deduplication keys outlive outer log compaction and are
reclaimed only once the origin workspace compacts past the origin row and no
other workspace retains a propagated copy (keys from an origin workspace that
never compacts again are not reclaimed), so redelivery after outer compaction
resolves to `{ propagated: true, target, position, deduplicated: true }` without
appending a duplicate row. Each appended propagation also prunes up to a small
bounded batch (64 rows) of expired rows in the target log under the target log's
own retention policy so an unhosted outer workspace with a recently seen
listener cannot accumulate rows indefinitely. A newly declared observer starts
at the current head (no backlog replay), and changing `from` on an existing
observer keeps its stored position without replaying passed rows.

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
providers (`vercel`, `gateway`, `pi`) in `.foundry/marbles/index.ts`:

```ts
import { defineConfig } from "@foundry.sh/marbles";
import { gateway } from "@foundry.sh/marbles/providers/gateway";
import { pi } from "@foundry.sh/marbles/providers/pi";
import { vercel } from "@foundry.sh/marbles/providers/vercel";

export default defineConfig({
  providers: [vercel, gateway, pi],
  // Execution environment defaults for every run (workflows, standalone steps, schedules):
  sandbox: true, // true | SandboxSpec | SandboxInstance | box.persistent() | false (CI kill-switch)
  worktree: { base: "HEAD", cleanup: "always", ifNotGit: "skip" }, // or boolean
});
```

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
| `marbles runs` / `tasks` / `sessions` / `artifacts` / `sandboxes` / `workspaces` | Inspect workspace resources (`--json` supported) |
| `--source <path>` | Override authoring folder or module (default: `./.foundry/marbles`) |
