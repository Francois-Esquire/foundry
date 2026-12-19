---
title: Composition
description: Compose Marbles steps in sequence or in parallel, nest workflows, share execution environments, and read workflow state inside a step.
---

`workflow` names a tree of locked steps (and nested workflows), validates its
launch input, optionally provisions a shared execution environment, and exposes
ambient access to results, sessions, and stats across the run.

## Pipeline composition

Compose workflows declaratively by passing step (or sub-workflow) definitions
directly into `.parallel(...)` and `.next(...)` — without invoking them:

```ts
import { step, workflow } from "@foundry.sh/marbles";
import { z } from "zod";

const exit = z.object({ exitCode: z.number() });
const lint = step("lint").exec("bun run lint", { throwOnError: false });
const tests = step("tests").exec("bun test", { throwOnError: false });

const verdict = step("verdict")
  .input(z.object({ lint: exit, tests: exit }))
  .do(({ lint, tests }) => lint.exitCode === 0 && tests.exitCode === 0);

export const checks = workflow("checks")
  .parallel({ lint, tests })
  .next(verdict);
```

- **Keyed or tuple `.parallel(...)`.** Pass an object
  `.parallel({ lint, tests })` to produce a keyed result
  `{ lint: LintOut; tests: TestsOut }`, or pass an array
  `.parallel([lint, tests])` to infer an exact tuple `[LintOut, TestsOut]`. If
  one parallel branch fails, Marbles aborts its siblings and waits for them to
  settle before reporting the failure. A branch that suspends on `run.ask`
  suspends the parent while siblings finish.
- **Chaining with `.next(step, mapper?)` or `.next([a, b, ...])`.** Without a
  mapper, `.next(step)` feeds the previous stage's output (plus any unbound
  workflow input keys) directly into `step`. Pass a mapper
  `(results, input) => nextInput` when you want to reshape results or keep
  previous stage `results` and original workflow `input` as two separate
  parameters. Pass an array `.next([stepA, stepB, stepC])` to run steps in
  series in order, threading each step's output into the next and returning the
  last step's output. You can start a workflow with either `.parallel(...)` or
  `.next(...)` and chain multiple stages.
- **Binding arguments with `step.with(...)`.** Pre-bind static arguments
  (`buildPkg.with({ name: "core" })`) or derive them from workflow input
  (`runTests.with((input: { headSha: string }) => ({ commit: input.headSha }))`)
  without executing the step, then pass the bound step into `.parallel(...)` or
  `.next(...)`.
- **Bottom-up input inference.** Any input keys required by composed steps that
  are not already satisfied by a previous stage's output or `.with(...)` bubble
  up into the workflow's inferred input type and runtime schema automatically
  (exposed in `marbles trigger`, TUI forms, and MCP tool schemas). If two steps
  require the same key with incompatible types, TypeScript reports a compile-time
  error.
- **Inline durable step bodies with `.do(...)`.** Call
  `workflow("name").do(async (input) => ...)` to run a durable step body directly
  as a workflow (and optionally chain `.next(...)` / `.parallel(...)` / `.do(...)`
  after it), or chain `.do(async (results, input) => ...)` after `.parallel(...)`
  or `.next(...)` to run inline durable logic once all preceding stages finish.
- **Static tree and dynamic DAG builder.** The resulting pipeline is a
  standard `WorkflowDefinition` (discoverable by the catalog, runnable via
  `.run()` / `.enqueue()`, lockable, and inspectable as a static DAG). Use
  `workflow("name").build((input) => ...)` or `workflow("name", tree)`
  when you need dynamic branching or manual `LockedNode` construction.

## Parameterized workflows and shared environments

Use the builder form when a workflow takes launch input or configures a shared
execution environment:

```ts
import { sandbox, step, workflow, workspace } from "@foundry.sh/marbles";
import { z } from "zod";

const apiRepo = workspace({ path: "../api" });
const box = sandbox({ image: "docker.io/oven/bun:1-slim", mount: "." });

const build = step("build")
  .input(z.object({ env: z.string() }))
  .exec("bun run build");

export const deploy = workflow("deploy")
  .describe("Build and verify in an isolated worktree and sandbox")
  .config({
    workspace: apiRepo,
    worktree: { base: "main", cleanup: "on-success" },
    sandbox: box,
  })
  .input(z.object({ env: z.enum(["staging", "prod"]) }))
  .build((input) => build({}, { env: input.env }));
```

`.config({ workspace?, worktree?, sandbox? })` sets the shared environment for
every step and nested workflow in the run; see
[Environments](/marbles/core/environments).

`.config({ retry })` on a workflow retries the whole run after a failed
attempt or a dead process; see
[Retry a whole run](/marbles/concepts/durability#retry-a-whole-run).

**Keep `.build()` setup pure.** Workflow tree setup runs again whenever Marbles
rebuilds a suspended run after a restart or hot reload. Do no side effects
inside `workflow().build()`; put all work inside steps or `.do(...)` bodies.

## Nest a workflow

A workflow locks inside another tree the same way a step does. Save this module
as `.foundry/marbles/changed-checks.ts`:

<include>/_shared/marbles/core/workflows/changed-checks.ts</include>

Run `marbles trigger check-changed` in a Git repository with at least two
commits. The inner `checks-in` workflow still runs on its own with
`marbles trigger checks-in --input '{"dir":"."}'`.

1. **TypeScript checks the lock.** A child whose output does not fit the key it
   fills is a type error at the lock site.
2. **Children run first.** Their outputs and any literal input are validated
   against the nested workflow's `.input()` schema.
3. **Setup runs next.** Marbles builds the inner tree under the reserved path
   segment `$workflow` (e.g. `check-changed.$workflow.lint`).

Nested steps belong to the outer run: approvals, pause/resume, adoption after
restart, and cancellation reach them automatically. A cycle (locking a workflow
inside itself directly or indirectly) fails with the cycle chain; use
`run.invoke(...)` for bounded recursion.

## Ambient workflow properties

Inside any step running within a workflow, import `workflow` to read live
workflow state (each returns `null` or an empty collection outside a workflow):

| Property | Returns |
| --- | --- |
| `workflow.id` | Active workflow run ID (`string \| null`). |
| `workflow.name` | Registered workflow name (`string \| null`). |
| `workflow.input` | Validated launch input (`Record<string, unknown> \| null`). |
| `workflow.workspace` | Active `WorkspaceHandle \| null` for the workflow. |
| `workflow.worktree` | Active `WorkspaceWorktree \| null` when running in a worktree. |
| `await workflow.sandbox()` | Shared `SandboxHandle \| null` (lazily started on first access). |
| `workflow.results` | Typed durable outputs of completed steps in this workflow. |
| `workflow.sessions` | Live durable registry of agent sessions opened in this workflow. |
| `workflow.stats` | Live rollup of sessions, agents, turns, tokens, cost, and duration. |

### Read upstream results

`workflow.results` lets downstream steps read completed step outputs durably
across replays without threading every field through every intermediate schema:

```ts
const latest = workflow.results.get(review);      // typed latest output | undefined
const all = workflow.results.all(review);         // typed readonly array of outputs
const named = workflow.results.byName("review");  // unknown
const entries = workflow.results.entries();       // readonly [nameOrPath, value][]
```

### Track sessions and stats

`workflow.sessions` provides `.list()`, `.get(id)`, `.byAgent(agentOrId)`, and
`.active()`. `workflow.stats` returns live totals:
`{ sessions: { total, running, idle, waiting, closed }, agents: { count, ids }, turns, tokens, costUsd?, durationMs }`.

See [Sessions](/marbles/core/agents/sessions) for session tracking details and
[Triggers](/marbles/core/triggers) to run workflows automatically.
