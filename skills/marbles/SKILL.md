---
name: marbles
description: Write, structure, extend, review, or debug TypeScript workspace automations using @foundry.sh/marbles inside .foundry/marbles/ — including steps, workflows, agents, prompts, skills, artifacts, sandboxes, workspaces, schedules, monitors, reactive observers, tasks, runs, models, usage, and defineConfig. Use this skill whenever the user mentions Marbles, @foundry.sh/marbles, .foundry/marbles/, marbles.config.ts, or wants to author local automations that run on a schedule, watch files or HTTP endpoints, coordinate coding agents (Claude Code, Codex, Pi, Vercel, Gateway), manage a task backlog, pause for human approvals, or publish versioned artifacts — even if they don't say "skill" or "config".
---

# Authoring with Marbles

Marbles runs TypeScript workspace automations stored under `.foundry/marbles/`
using the portable authoring API from `@foundry.sh/marbles`.

Read `references/api.md` when you need exact signatures, context properties,
provider wiring, or CLI commands. Read `references/patterns.md` when composing
multi-step handoffs, approvals, sessions, sandboxes, or task/observer loops.

## The mental model

1. **Exports are registration.** Marbles has no side-effect global registry —
   modules are pure until the workspace catalog inspects their exports. **Export
   every top-level declaration you want Marbles to register**: `step`,
   `workflow`, `schedule`, `monitor`, `observe`, `agent`, and `export default
   defineConfig(...)`. Unexported schedules, monitors, observers, or standalone
   definitions are ignored and trigger a load warning.
2. **`.foundry/marbles/index.ts` is the workspace entry.** When present,
   `index.ts` loads first and its `export default defineConfig(...)` configures
   the whole workspace (`pools`, `providers`, `include`, `exclude`). Sibling
   files under `.foundry/marbles/` hold workflows, steps, agents, and triggers
   (and may optionally `export default defineConfig({ pool })` to route that
   file's runs to a named pool).
3. **Definitions describe defaults; nothing runs until used.** `agent`,
   `workspace`, `sandbox`, `artifact`, and `skills` declare reusable resources.
   Calling `reviewer.generate(...)` runs one turn; `reviewer.session()` runs a
   multi-turn conversation.
4. **Steps do the work; locking builds trees; workflows name trees.**
   `step("name").input(s).output(s).do(fn)` (or `.exec(cmd)`) defines a unit of
   work where `fn` receives **just `(input)`** — no `ctx` bag. Use top-level
   ambient `run` (`run.exec`, `run.ask`, `run.signal`, `run.invoke`, `run.get`,
   `run.list`, `run.stream`, `run.abort`), `feed` (`feed.milestone`,
   `feed.result`, `feed.artifact`, `feed.log`), and `workflow.results` anywhere
   inside a step or helper.
5. **Triggers and observers react automatically.** Export `schedule(...)`,
   `monitor(...)`, and `observe(...)` to drive work on a clock, on file/HTTP
   changes, or on workspace events (`workflow`, `run`, `agent`, `artifact`,
   `sandbox`, `workspace`, `tasks`). `observe` handlers run lightweight by
   default (`run.id === null`) — call `durable(...)` or `run.invoke(...)` /
   `run.enqueue(...)` inside an observer when you want durable execution.

## Top-level API (`@foundry.sh/marbles`)

All authoring imports come from one compact, portable entry point (19 exports):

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

- **Structured agent output:** import `Output` directly from `"ai"` (`Output.object({ schema })`), not from `@foundry.sh/marbles`.
- **Inline skills:** use `skills.define({ manifest, files? })` or `skills.load().add({ manifest, files? })`.
- **Providers:** import built-in plugins from `@foundry.sh/marbles/providers/<name>` (`vercel`, `gateway`, `pi`, `claude-code`, `codex`) and register them in `.foundry/marbles/index.ts` via `defineConfig({ providers: [...] })`. For a custom plugin, use `defineProvider` from `@foundry.sh/marbles/providers`.
- Use the provider’s documented environment variable in examples and set `apiKey` to a custom variable name only when the user or workspace specifies one.
- Select accounts with `plugin:id/model`. Set `apiKey` to the account’s key variable, or select a saved login with Claude Code’s `auth: "subscription"` or `oauthToken`, Codex’s `codexHome`, or Pi’s `agentDir`.
- Use `claude-code/sonnet` for the default Claude Code instance or `claude-code:<id>/sonnet` to select a configured instance by ID. The same syntax applies to every configured provider family.
- **Programmatic hosts / stores / errors:** `Engine`, `Catalog`, `collectCatalog`, `defineWorkspace`, `moduleSource`, `Tasks`, `MemoryTaskStore`, `TaskError`, `CommandError`, and `PromptError` live on `@foundry.sh/marbles/lib`.

## Export rules (what to export and why)

Because Marbles discovers declarations strictly from module exports:

| Declaration | Must export? | Naming behavior |
| --- | --- | --- |
| `defineConfig(...)` | **Yes (`export default`)** | Workspace-wide options (`pools`, `providers`, `include`, `exclude`) belong in `.foundry/marbles/index.ts`; per-file `pool` may appear in any module. |
| `workflow(...)` | **Yes (`export const`)** | Explicit string name wins; otherwise inferred from the export identifier. |
| `step(...)` | **Yes** if launchable, schedulable, or run by name | Explicit string name wins; otherwise inferred from export name. Internal helper steps locked inside an exported `workflow` do not have to be exported, though exporting makes them runnable directly. |
| `schedule(...)` | **Yes (`export const`)** | Unexported schedules never register and emit a warning. |
| `monitor(...).do(...)` | **Yes (`export const`)** | Unexported monitors never register and emit a warning. Use `.name("one-word")` for a readable CLI key. |
| `observe(...)` | **Yes (`export const`)** | Unexported observers never register. Observer name comes from `{ name }`, else the export identifier, else the handler's function name. |
| `agent(...)` | Recommended (`export const`) | Gives the agent a stable ID from `name` or the export identifier (approvals and triggers key off this ID). |
| `artifact` / `sandbox` / `workspace` | Optional | Exporting registers them in the catalog; private `const` instances used inside steps also work. |

## Authoring procedure

Work in this order so config, types, and exports stay clean:

1. **Set up `.foundry/marbles/index.ts` for workspace config.**
   Configure concurrency `pools`, opt-in `providers`, and optional `include` /
   `exclude` globs (relative to `.foundry/marbles/`). Leading-underscore files
   and directories (`_helpers.ts`, `_shared/`) are automatically excluded from
   discovery while staying importable.
2. **Clarify each automation in one sentence.**
   "Every Friday at 4pm, review `packages/` and publish a versioned report."
   Map each sentence to one named workflow/step and one exported trigger or
   observer. Start small if requirements are open-ended.
3. **Declare resources (`agent`, `prompt`, `skills`, `artifact`, `workspace`, `sandbox`).**
   Give each `agent` a clear role and boundary ("Review without editing.").
   Use `prompt\`...\`` when interpolating agents or `skills.define(...)`
   references so references stay typed and checked. Omit `provider` unless a
   specific provider is requested (default uses the first installed CLI, Claude
   Code before Codex), or gate dynamically with `models.available(...)` /
   `usage.share(...)`.
4. **Write focused steps with schemas before `.do()`.**
   Declare `.input(schema)` and `.output(schema)` (Zod or any Standard Schema)
   before `.do(fn)` so inputs, children, and dashboard launch forms are typed.
   Use `.exec("cmd $arg")` for single-command steps. Return plain JSON from
   steps (ISO strings for dates, never `Date` / `Map` / live handles).
5. **Compose trees with `workflow`.**
   Use `.parallel(...)` and `.next(...)` for declarative pipeline composition,
   `.do(async (results, input) => ...)` (or `workflow().do(async (input) => ...)`)
   for inline durable step bodies that run after preceding stages finish, or
   `.build((input) => tree)` (and `workflow("name", tree)`) for dynamic/manual
   DAG construction (`parent({ a: childA(), b: childB() })` for series,
   `parent.parallel({ ... })` for parallel). A workflow is lockable too and can
   be nested inside another workflow.
6. **Export triggers and observers.**
   Export `schedule(...)`, `monitor(...)`, and `observe(...)` constants at top
   level. Monitor handlers trigger a run by *returning* a childless locked node
   (e.g. `return weekly()` or `return deploy({}, { env: "staging" })`).
7. **Verify by loading with the CLI.**
   Run `marbles list` first — it loads `.foundry/marbles/`, validates every
   config, schema, tree, schedule, monitor, and observer, and prints every
   registered name and key **without executing step bodies**:

```sh
marbles list
marbles trigger <name-or-key> --input '{"target":"packages"}'
marbles trigger <name-or-key> --async --key my-dedupe-key
marbles watch <runId>
```

Check `marbles list` output for any `[source] warning: ... unexported` lines —
if you see one, you forgot `export const` on a declaration. Always get user
confirmation before running `marbles trigger` on workflows with side effects
(commits, external API calls, deployments, paid model calls).

## Rules that bite

Understanding *why* these rules exist helps you avoid load errors and replay bugs:

- **Never forget `export const` on triggers and observers.** Writing a bare
  `schedule(weekly).at(...)`, `monitor(...).do(...)`, or `observe(...)` without
  exporting it registers nothing because discovery reads module exports only.
- **`include` and `exclude` belong only in `.foundry/marbles/index.ts`.**
  Declaring them in any loaded non-index module (or standalone source file)
  fails at load so filtering rules always have one source of truth. Excluded
  siblings are not imported, and `index.ts` itself always loads even with
  `include: []`.
- **Children first, literal input second.** `review({ branch: impl({}, { task }) })`
  passes a child; `review({}, { target: "." })` passes literal input. A key in
  both, or a child key missing from the parent's `.input()` schema, fails at load.
- **Trigger targets must be named and childless.** `schedule(publish({ a: b() }))`
  fails — wrap trees with children in an exported `workflow("name", tree)`
  first. Monitor handlers must return a locked node (`nightly()`), not a bare
  definition (`nightly`).
- **Step bodies replay from the top after `run.ask` or pause.** Managed calls
  (`reviewer.session`, `sandbox.start`, `run.ask.*`, `feed.artifact`, one-shot
  `agent.generate`) match recorded results by call order. Keep their call order
  deterministic, branch only on recorded `input`, and place non-repeatable
  effects *after* the final `run.ask` or in a preceding child step.
- **Workflow setup (`.do`) is not durable.** It runs on every resume to rebuild
  the tree — do no side effects there; pass data into steps via input (and read
  completed step outputs inside downstream steps via `workflow.results.get(stepDef)`).
- **Step outputs must be plain JSON.** Never return a `Session`, `SandboxHandle`,
  worktree path, `Date`, or `Map`. Return `session.ref`, an artifact version
  ID, a branch name + commit SHA, or an ISO string.
- **Retries are opt-in and per-step.** Configure `.config({ retry: { maxAttempts: 3 }, timeout: "10m" })`.
  Return `bail(reason)` to fail a step immediately without retrying.
- **`run.ask.*` needs the dashboard.** Launch flows containing `run.ask.approval`
  or `run.ask.question` while the dashboard (`marbles`) is available to answer them.
- **Sandboxes only mount trusted roots.** `mount: "."` mounts the step's active
  working directory (including inside `withWorktree`); `mount: myWorkspace`
  mounts a declared `workspace(...)`. Use `sandbox({ files: { ... } })` for a
  mountless scratch container under `/workspace`.

## Complete example

```ts
// .foundry/marbles/index.ts
import { defineConfig } from "@foundry.sh/marbles";
import { vercel } from "@foundry.sh/marbles/providers/vercel";

export default defineConfig({
  pools: { default: 4, review: 2 },
  providers: [vercel],
  exclude: ["drafts/"],
});
```

```ts
// .foundry/marbles/weekly-review.ts
import {
  agent,
  artifact,
  defineConfig,
  feed,
  monitor,
  observe,
  prompt,
  run,
  schedule,
  skills,
  step,
  workflow,
} from "@foundry.sh/marbles";
import { z } from "zod";

export default defineConfig({ pool: "review" });

const reviewChecklist = skills.define({
  manifest: `---
name: review-checklist
description: Check diffs for regressions and missing tests
---
List high-severity issues first with file paths.`,
});

export const reviewer = agent({
  name: "reviewer",
  skills: skills.load().add(reviewChecklist).pick("review-checklist"),
  prompt: prompt`Follow ${reviewChecklist}. Review without editing files.`,
});

export const reviewReport = artifact({
  name: "Review report",
  type: "text/markdown",
});

export const review = step("review")
  .describe("Read-only review of a folder or branch.")
  .input(z.object({ target: z.string().default("."), branch: z.string().optional() }))
  .output(z.string())
  .config({ timeout: "10m", retry: { maxAttempts: 2 } })
  .do(async ({ target, branch }) => {
    feed.log("reviewing", branch ?? target);
    const session = await reviewer.session();
    const subject = branch ? `branch ${branch} against main` : target;
    return (await session.generate(`Review ${subject}.`)).text;
  });

export const publish = step("publish")
  .input(z.object({ findings: z.string() }))
  .do(async ({ findings }) => {
    const version = await feed.artifact(
      reviewReport,
      { "report.md": findings },
      { body: findings }
    );
    return version.id;
  });

export const weekly = workflow(
  "weekly",
  publish({ findings: review({}, { target: "packages" }) })
);

export const weeklySchedule = schedule(weekly).at({ weekday: "fri", hour: 16 });

export const srcWatch = monitor("src/**/*.ts")
  .name("src-watch")
  .every("10m")
  .do(({ files }) => {
    if (files?.modified.length) {
      feed.log(files.modified.length, "files modified");
    }
  });

export const auditRuns = observe(
  run,
  (event) => {
    if (event.type === "run.completed") {
      feed.log("completed", event.data.runId);
    }
  },
  { types: ["run.completed"] }
);
```

## Common load errors

| Error contains | Cause | Fix |
| --- | --- | --- |
| `unexported declaration(s) ... will not be registered` | Missing `export const` on a workflow, schedule, monitor, or observer | Add `export const <name> = ...` |
| `"include" and "exclude" are workspace-level options` | `include`/`exclude` set in a loaded non-index module (or standalone source file) | Move `include`/`exclude` into `.foundry/marbles/index.ts` |
| `a locked tree has children; wrap it in a named workflow first` | Tree with children passed directly to `schedule` or returned from `monitor` | Wrap in `export const w = workflow("name", tree)` and target `w` |
| `has no name; give it one` | Anonymous step/workflow passed to `schedule` | Name it (`step("name")`) or export it as a named constant |
| `child "x" is not a locked node` | Passed definition instead of calling it | Call it: `x({})` |
| `child "x" is not an input key` | Parent `.input()` schema omits child key `x` | Add `x` to parent `.input(...)` |
| `"x" is both a child and an input key` | Same key given in both child map and literal input | Keep it in only one |
| `unknown pool "x"` | File's `defineConfig({ pool: "x" })` names an undeclared pool | Declare `pools: { x: ... }` in `.foundry/marbles/index.ts` |
| `provider "x" is unavailable: this workspace does not define it` | Opt-in provider not listed in config | Import plugin from `@foundry.sh/marbles/providers/<x>` and add to `providers: [...]` in `.foundry/marbles/index.ts` |
| `agent "x" already declared ... with a different prompt` | Two distinct agents resolved to the same ID | Give each its own explicit `name` or distinct export name |
