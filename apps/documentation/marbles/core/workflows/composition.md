---
title: Marbles Workflow Composition
description: Compose Marbles steps in sequence or in parallel, nest workflows, share execution environments, and read workflow state inside a step.
sidebar:
  label: Composition
date: 2026-12-04
lastModified: 2027-01-01
---

`workflow` names a set of steps (and nested workflows), validates its
launch input, optionally provisions a shared execution environment, and exposes
ambient access to results, sessions, and stats across the run.

## Two ways to write a workflow

There are two ways to write a workflow: a chain of stages or one body. Both
forms register the same kind of definition. A step or a workflow is a plain
object and cannot be called.

### A chain of stages

Pass steps (or workflows) into `.next(...)` and `.parallel(...)` without
invoking them:

```ts
import { run, step, workflow } from "@foundry.sh/marbles";
import { z } from "zod";

export const prComment = workflow("pr-comment")
  .input(z.object({ pr: z.number().int() }))
  .next(
    step("Read diff", ({ pr }) => run.exec(["gh", "pr", "diff", String(pr)]))
  )
  .next(
    step("Post comment", (diff) => ({
      body: `Diff is ${diff.stdout.length} characters.`,
    }))
  );

export const checks = workflow("checks")
  .parallel({
    lint: step("Lint", () => run.exec(["bun", "run", "lint"])),
    tests: step("Tests")
      .config({ retry: { maxAttempts: 2 } })
      .do(() => run.exec(["bun", "run", "test"])),
  })
  .next(
    step("Verdict", ({ lint, tests }) => ({
      passed: lint.exitCode + tests.exitCode === 0,
    }))
  );
```

- **`.next(target)`.** Takes one argument: a step, a workflow, or a
  `.with(...)` binding. Call `.next(...)` once per stage. You can start a
  workflow with either `.next(...)` or `.parallel(...)` and chain multiple
  stages.
- **`.parallel({ key: target })`.** Takes a record of steps or workflows and
  produces a keyed result such as `{ lint: LintOut; tests: TestsOut }`. If one
  parallel branch fails, Marbles aborts its siblings and waits for them to
  settle before reporting the failure. A branch that suspends on `run.ask`
  suspends the parent while siblings finish.
- **`.parallel(a, b)`.** Takes the branches as arguments and keys the result
  by each branch's own name. Pass arguments when the step names are the keys
  you want, and use the record form to choose keys.

  ```ts
  workflow("checks")
    .parallel(
      step("Lint", () => run.exec(["bun", "run", "lint"])),
      step("Run tests", () => run.exec(["bun", "run", "test"]))
    )
    .next(
      step("Verdict", (results) => ({
        passed: results.Lint.exitCode + results["Run tests"].exitCode === 0,
      }))
    );
  ```
- **Binding arguments with `step.with(...)`.** Pre-bind static arguments
  (`buildPkg.with({ name: "core" })`) or derive them from workflow input
  (`runTests.with((input: { headSha: string }) => ({ commit: input.headSha }))`)
  without executing the step, then pass the bound step into `.parallel(...)` or
  `.next(...)`.

### What each stage receives

- **A step with no `.input(schema)`** receives the previous stage's result as
  its argument, typed with no annotation. For the first stage that is the
  workflow input. After `.parallel({ ... })` it is the record of branch
  results.
- **A step with `.input(schema)`** receives the keys its schema names, taken
  from the previous stage's output and from workflow input.
- **The original input.** A step with no schema after the first stage sees only
  the previous result. Read the launch input from `workflow.input` inside the
  step, or write the workflow as one body.
- **Bottom-up input inference.** Any input keys required by composed steps that
  are not already satisfied by a previous stage's output or `.with(...)` bubble
  up into the workflow's inferred input type and runtime schema automatically
  (exposed in `marbles trigger`, TUI forms, and MCP tool schemas). If two steps
  require the same key with incompatible types, TypeScript reports a compile-time
  error.

### One body

`workflow("name").input(schema).do(body)` runs the whole workflow as one body.
Inside a running workflow body or step body, awaiting a step runs it as a child
step, so branches and loops are ordinary TypeScript:

```ts
import { run, step, workflow } from "@foundry.sh/marbles";
import { z } from "zod";

export const prCommentBody = workflow("pr-comment-body")
  .input(z.object({ dryRun: z.boolean().default(false), pr: z.number().int() }))
  .do(async ({ dryRun, pr }) => {
    const diff = await step("Read diff", () =>
      run.exec(["gh", "pr", "diff", String(pr)])
    );
    const body = `Diff is ${diff.stdout.length} characters.`;
    if (dryRun) {
      return { posted: false };
    }
    await step("Post comment", () =>
      run.exec(["gh", "pr", "comment", String(pr), "--body", body])
    );
    return { posted: true };
  });
```

An awaited step runs with no input, so it reads what it needs from the
enclosing body. To run a step or workflow that takes input from a body, use
`await run.invoke(target, input)`.

A workflow with no input has a short form, as `step("Name", fn)` does for a
step. `workflow("name", body)` is the same as `workflow("name").do(body)`:

```ts
import { run, step, workflow } from "@foundry.sh/marbles";

export const lintThenTest = workflow("lint-then-test", async () => {
  const lint = await step("Lint", () => run.exec(["bun", "run", "lint"]));
  const tests = await step("Tests", () => run.exec(["bun", "run", "test"]));
  return { passed: lint.exitCode + tests.exitCode === 0 };
});
```

A chain or a body is a standard `WorkflowDefinition`: discoverable by the
catalog, runnable via `run.invoke(...)` / `run.enqueue(...)`, and usable
inside another workflow.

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
  .next(build);
```

`.config({ workspace?, worktree?, sandbox? })` sets the shared environment for
every step and nested workflow in the run; see
[Environments](/marbles/core/environments).

`.config({ retry })` on a workflow retries the whole run after a failed
attempt or a dead process; see
[Retry a whole run](/marbles/concepts/durability#retry-a-whole-run).

## Nest a workflow

In a chain, pass a workflow to `.next(...)` or `.parallel({ ... })` the same
way as a step. In a body, `await run.invoke(child, input)`. Save this module
as `.foundry/marbles/changed-checks.ts`:

<include>/_shared/marbles/core/workflows/changed-checks.ts</include>

Run `marbles trigger check-changed` in a Git repository with at least two
commits. The inner `checks-in` workflow still runs on its own with
`marbles trigger checks-in --input '{"dir":"."}'`.

1. **TypeScript checks the stage.** A previous stage whose output does not fit
   the key it fills is a type error at the `.next(...)` call.
2. **Earlier stages run first.** Their output is validated against the nested
   workflow's `.input()` schema.
3. **The nested workflow runs next.** Its steps run under the reserved path
   segment `$workflow` (e.g. `check-changed.$workflow.lint`).

Nested steps belong to the outer run: approvals, pause/resume, adoption after
restart, and cancellation reach them automatically. A cycle (nesting a workflow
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
