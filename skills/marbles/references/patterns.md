# Marbles Authoring Patterns

Focused, real-world patterns for composing Marbles automations. Every top-level
declaration meant for Marbles to register uses `export const` (or
`export default defineConfig(...)` for config).

## Contents

1. [Workspace layout with `.foundry/marbles/index.ts`](#workspace-layout-with-foundrymarblesindexts)
2. [Passing a branch + commit SHA between steps](#passing-a-branch--commit-sha-between-steps)
3. [Versioned artifacts and Feed reports](#versioned-artifacts-and-feed-reports)
4. [Ask-first human approvals](#ask-first-human-approvals)
5. [Continuing an agent session across steps or runs](#continuing-an-agent-session-across-steps-or-runs)
6. [Structured outputs with `ai`'s `Output`](#structured-outputs-with-ais-output)
7. [Monitors that launch workflows](#monitors-that-launch-workflows)
8. [Task-driven outer loop (`tasks` + `observe` + `runs`)](#task-driven-outer-loop-tasks--observe--runs)
9. [Dynamic routing with `models` and `usage`](#dynamic-routing-with-models-and-usage)
10. [Sandboxed verification](#sandboxed-verification)
11. [Anti-patterns](#anti-patterns)

---

## Workspace layout with `.foundry/marbles/index.ts`

Keep workspace-wide settings in `index.ts`, reusable non-registered helpers in
`_shared/`, and domain automations in sibling files:

```text
.foundry/marbles/
├── index.ts          # export default defineConfig({ pools, providers, include, exclude })
├── _shared/
│   └── agents.ts     # imported helpers (underscore prefix skips auto-discovery)
├── review.ts         # export default defineConfig({ pool: "review" }) + exported workflows/triggers
└── release.ts        # export default defineConfig({ pool: "deploy" }) + exported workflows/triggers
```

```ts
// .foundry/marbles/index.ts
import { defineConfig } from "@foundry.sh/marbles";
import { vercel } from "@foundry.sh/marbles/providers/vercel";

export default defineConfig({
  pools: { default: 4, review: 2, deploy: 1 },
  providers: [vercel],
  exclude: ["drafts/"],
});
```

---

## Passing a branch + commit SHA between steps

A worktree is removed when `withWorktree` returns. Pass a branch name **and**
its commit SHA to downstream steps so reviews and approvals pin an immutable
revision:

```ts
import { agent, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const implementer = agent({
  name: "implementer",
  prompt: "Implement the requested change cleanly and commit your work.",
});

export const implement = step("implement")
  .input(z.object({ task: z.string() }))
  .output(z.object({ branch: z.string(), revision: z.string() }))
  .do(({ input: { task }, agents, workspaces, exec, run }) => {
    const branch = `task/${run.id}`;
    return workspaces.current.git.withWorktree({ base: "main", branch }, async () => {
      // Sessions and exec inside withWorktree inherit the worktree as cwd
      const session = await agents.session(implementer);
      await session.generate(`${task}\n\nCommit when done.`);
      const revision = (await exec(["git", "rev-parse", "HEAD"])).stdout.trim();
      return { branch, revision };
    });
  });
```

---

## Versioned artifacts and Feed reports

Declare an `artifact` once so each run adds a new version. Use
`report.artifact(...)` to write the version and post it to the Feed in one call,
and `latest()` to read the previous run's output:

```ts
import { artifact, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const weeklyReport = artifact({
  name: "weekly-report",
  type: "text/markdown",
});

export const publish = step("publish")
  .input(z.object({ findings: z.string(), exitCode: z.number() }))
  .do(async ({ input: { findings, exitCode }, report }) => {
    const previous = await (await weeklyReport.latest())?.text("report.md");
    const body = `${findings}\n\nTests: ${exitCode}`;
    const version = await report.artifact(
      weeklyReport,
      { "report.md": body },
      { body, title: previous ? "Updated weekly report" : "Initial weekly report" }
    );
    return version.id;
  });
```

---

## Ask-first human approvals

Because step bodies replay from the top when resuming from `ask.*`, put the
approval first and keep non-repeatable effects in a separate downstream step (or
after the final `ask`):

```ts
import { step } from "@foundry.sh/marbles";
import { z } from "zod";

const reviewed = z.object({ revision: z.string(), findings: z.string() });

export const approve = step("approve")
  .input(z.object({ review: reviewed }))
  .output(z.object({ revision: z.string(), approved: z.boolean() }))
  .do(async ({ input: { review }, ask }) => {
    const decision = await ask.approval({
      title: `Ship ${review.revision}?`,
      body: review.findings,
    });
    return { revision: review.revision, approved: decision.approved };
  });
```

---

## Continuing an agent session across steps or runs

Return `session.ref` (serializable JSON) and pass it via `{ session }` in the
next step or next run:

```ts
import { agent, step, workflow } from "@foundry.sh/marbles";
import { z } from "zod";

const sessionRef = z.object({
  id: z.string(),
  model: z.string().optional(),
  provider: z.string().optional(),
});

export const writer = agent({
  name: "writer",
  prompt: "Draft clear technical prose.",
});

export const draft = step("draft")
  .input(z.object({ brief: z.string() }))
  .do(async ({ input: { brief }, agents }) => {
    const session = await agents.session(writer);
    const { text } = await session.generate(brief);
    return { draft: text, session: session.ref };
  });

export const revise = step("revise")
  .input(z.object({ first: z.object({ draft: z.string(), session: sessionRef }) }))
  .do(async ({ input: { first }, agents }) => {
    const session = await agents.session(writer, { session: first.session });
    return (await session.generate("Tighten it by a third.")).text;
  });

export const write = workflow("write", revise({ first: draft({}, { brief: "Release notes" }) }));
```

---

## Structured outputs with `ai`'s `Output`

Import `Output` from `"ai"` and pass it in `agent({ settings: { output } })` or
per-turn `generate(prompt, { output })`:

```ts
import { agent, step } from "@foundry.sh/marbles";
import { Output } from "ai";
import { z } from "zod";

const findingsSchema = z.object({
  blockers: z.array(z.object({ file: z.string(), problem: z.string() })),
});

export const auditor = agent({
  name: "auditor",
  prompt: "List concrete blockers only. Do not edit files.",
  settings: { output: Output.object({ schema: findingsSchema }) },
});

export const audit = step("audit").do(async () => {
  const reply = await auditor.generate("Audit recent changes.");
  return reply.output.blockers;
});
```

---

## Monitors that launch workflows

Always export the monitor (`export const ...`) and return a **childless locked
node** from `.do(...)` to trigger a run:

```ts
import { monitor, step, workflow } from "@foundry.sh/marbles";
import { z } from "zod";

export const indexDocs = step("index-docs")
  .input(z.object({ paths: z.array(z.string()) }))
  .do(({ input, log }) => {
    log("indexing", input.paths.length, "files");
    return input.paths.length;
  });

export const docsWatcher = monitor("docs/**/*.md")
  .name("docs-watch")
  .every("5m")
  .do(({ change }) => {
    if (change.kind !== "files" || change.added.length === 0) return;
    return indexDocs({}, { paths: change.added.map((f) => f.path) });
  });
```

---

## Task-driven outer loop (`tasks` + `observe` + `runs`)

Use `observe(tasks, ...)` to react to task changes, check `runs.list(...)` to
avoid overlapping work, and claim a task with `tasks.start(...)` before
enqueueing `workTask`. If `workTask.enqueue(...)` rejects (for example while
the engine is stopping), reopen the claimed task at `started.revision` so
`tasks.ready()` can select it again. Inside the step, complete the task only
when verification succeeds; on failure, record diagnostics, reopen the task
without the `"auto"` tag (preventing an immediate retry loop while leaving it
recoverable), and `bail(...)` the step:

```ts
import { bail, observe, runs, step, tasks, workflow } from "@foundry.sh/marbles";
import { z } from "zod";

export const handleTask = step("handle-task")
  .input(z.object({ taskId: z.string() }))
  .do(async ({ input: { taskId }, exec }) => {
    const res = await exec(["bun", "run", "test"], { check: false });
    if (res.exitCode !== 0) {
      const current = await tasks.get(taskId);
      await tasks.update(taskId, {
        metadata: { exitCode: res.exitCode },
        status: "open",
        ...(current
          ? {
              tags: [
                ...new Set([
                  ...current.tags.filter((tag) => tag !== "auto"),
                  "failed",
                ]),
              ],
            }
          : {}),
      });
      return bail({ exitCode: res.exitCode, reason: "tests-failed" });
    }
    await tasks.update(taskId, { metadata: { exitCode: 0 } });
    await tasks.complete(taskId);
    return { exitCode: 0 };
  });

export const workTask = workflow("work-task")
  .input(z.object({ taskId: z.string() }))
  .do(({ input }) => handleTask({}, { taskId: input.taskId }));

export const dispatchReady = observe(tasks, async () => {
  const inFlight = await runs.list({
    name: "work-task",
    status: ["queued", "running"],
  });
  if (inFlight.length > 0) return;

  const { items } = await tasks.ready({ tags: { all: ["auto"] } });
  const next = items[0];
  if (!next) return;

  const started = await tasks.start(next.id, {
    expectedRevision: next.revision,
    requireReady: true,
  });
  try {
    await workTask.enqueue({ taskId: started.id }, { key: `task-${started.id}` });
  } catch (error) {
    await tasks.reopen(started.id, { expectedRevision: started.revision });
    throw error;
  }
});
```

---

## Dynamic routing with `models` and `usage`

Check provider availability and remaining quota before choosing a route:

```ts
import { agent, models, step, usage } from "@foundry.sh/marbles";

export const coder = agent({
  name: "coder",
  prompt: "Fix the failing test.",
});

export const fix = step("fix").do(async () => {
  const claudeHeadroom = usage.has("claude")
    ? (await usage.share("claude", "weekly")) ?? 1
    : 0;
  const provider =
    models.available("claude-code") && claudeHeadroom > 0.1
      ? "claude-code"
      : models.available("codex")
        ? "codex"
        : undefined;

  const reply = await coder.extend({ provider }).generate("Fix the failing test.");
  return reply.text;
});
```

---

## Sandboxed verification

Return command outputs, never the live `SandboxHandle`:

```ts
import { sandbox, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const bunBox = sandbox({
  image: "docker.io/oven/bun:1-slim",
  mount: ".",
  executable: true,
});

export const testInSandbox = step("test-in-sandbox")
  .output(z.number())
  .do(async ({ sandboxes, stream }) => {
    const env = await sandboxes.start(bunBox);
    const result = await env.exec(["bun", "test"]);
    stream.write(result.stdout);
    return result.exitCode;
  });
```

---

## Anti-patterns

- **Forgetting `export const` on triggers/observers/workflows.** Bare
  `schedule(...)`, `monitor(...).do(...)`, and `observe(...)` statements are not
  registered and emit a load warning.
- **Putting `include` / `exclude` outside `.foundry/marbles/index.ts`.**
  Workspace filtering is rejected in any loaded non-index module (excluded
  siblings are never imported).
- **Returning live handles or non-JSON values.** Never return a `Session`,
  `SandboxHandle`, worktree directory path, `Date`, or `Map` from a step.
- **Side effects before `ask.*`.** Code before `ask.*` runs again on replay; put
  non-repeatable effects after the ask or in a child step.
- **Branching on live values around managed calls.** Changing the call order of
  `agents.session`, `sandboxes.start`, or `ask.*` based on `Date.now()` or live
  state breaks replay. Branch on recorded `input` instead.
- **Doing work inside `workflow().do(...)`.** Workflow setup is not durable and
  runs on every resume — only build and return the locked tree there.
- **Scheduling a tree with children directly.** Wrap it in an exported
  `workflow("name", tree)` first.
