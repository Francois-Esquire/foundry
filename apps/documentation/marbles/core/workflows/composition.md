---
title: Composition
description: Compose Marbles steps in sequence or in parallel, nest workflows, share execution environments, and read workflow state inside a step.
---

`workflow` names a tree of locked steps (and nested workflows), validates its
launch input, optionally provisions a shared execution environment, and exposes
ambient access to results, sessions, and stats across the run.

## Series and parallel trees

Calling a step definition locks it as a node. Children run in **series** by
default (`.series(...)`) or concurrently with `.parallel(...)`:

```ts
import { step, workflow } from "@foundry.sh/marbles";
import { z } from "zod";

const exit = z.object({ exitCode: z.number() });
const lint = step("lint").exec("bun run lint", { check: false });
const tests = step("tests").exec("bun test", { check: false });

const verdict = step("verdict")
  .input(z.object({ lint: exit, tests: exit }))
  .do(({ lint, tests }) => lint.exitCode === 0 && tests.exitCode === 0);

export const checks = workflow(
  "checks",
  verdict.parallel({ lint: lint(), tests: tests() })
);
```

- `verdict({ a: a(), b: b() })` and `verdict.series(...)` run children in key
  order.
- `verdict.parallel(...)` runs children concurrently. If one parallel child
  fails, Marbles aborts its siblings and waits for them to settle before
  reporting the failure. A child that suspends on `run.ask` suspends the parent
  while siblings finish.
- Data flows strictly from children to their parent, never between siblings. If
  two siblings need the same value, compute it in an outer step and pass it into
  a nested workflow as literal input, or read a completed upstream step's
  output via [`workflow.results`](#read-upstream-results).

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
  .do((input) => build({}, { env: input.env }));
```

`.config({ workspace?, worktree?, sandbox? })` sets the shared environment for
every step and nested workflow in the run; see
[Environments](/marbles/core/environments).

**Keep `.do()` setup pure.** Workflow setup runs again whenever Marbles
rebuilds a suspended run after a restart or hot reload. Do no side effects
inside `workflow().do()`; put all work inside steps.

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
