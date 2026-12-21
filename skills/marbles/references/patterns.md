# Marbles Authoring Patterns

Focused, real-world patterns for composing Marbles automations. Every top-level
declaration meant for Marbles to register uses `export const` (or
`export default defineConfig(...)` for config). For mistakes that cause load
errors and replay bugs, see "Rules that bite" in `SKILL.md`.

## Contents

1. [Workspace layout with `.foundry/marbles/index.ts`](#workspace-layout-with-foundrymarblesindexts)
2. [Writing a workflow as a chain or as one body](#writing-a-workflow-as-a-chain-or-as-one-body)
3. [Passing a branch + commit SHA between steps](#passing-a-branch--commit-sha-between-steps)
4. [Artifacts and Feed reports](#artifacts-and-feed-reports)
5. [Ask-first human approvals](#ask-first-human-approvals)
6. [Continuing an agent session across steps or runs](#continuing-an-agent-session-across-steps-or-runs)
7. [Structured outputs with `ai`'s `Output`](#structured-outputs-with-ais-output)
8. [Monitors that launch workflows](#monitors-that-launch-workflows)
9. [Task-driven outer loop (`tasks` + `observe` + `run`)](#task-driven-outer-loop-tasks--observe--run)
10. [Dynamic routing with `models` and `usage`](#dynamic-routing-with-models-and-usage)
11. [Sandboxed verification](#sandboxed-verification)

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

`api.md` ("Workspace Config") has the `index.ts` fields and an example.

---

## Writing a workflow as a chain or as one body

Use a chain when the stages are fixed. A step with no `.input(schema)` receives
the previous stage's result: the workflow input for the first stage, the record
of branch results after `.parallel({ ... })`.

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

Use one body when the flow branches or loops. Awaiting a step inside the body
runs it as a child step with no input, and the launch input stays in scope:

```ts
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

`api.md` ("`workflow` and composition") lists the full rules for what each stage
receives.

---

## Passing a branch + commit SHA between steps

A worktree is removed when the `worktree.create` body returns. Pass a branch name **and**
its commit SHA to downstream steps so reviews and approvals pin an immutable
revision:

```ts
import { agent, run, step, worktree } from "@foundry.sh/marbles";
import { z } from "zod";

export const implementer = agent({
  name: "implementer",
  prompt: "Implement the requested change cleanly and commit your work.",
});

export const implement = step("implement")
  .input(z.object({ task: z.string() }))
  .output(z.object({ branch: z.string(), revision: z.string() }))
  .do(({ task }) => {
    const branch = `task/${run.id}`;
    return worktree.create({ base: "main", branch }, async () => {
      const session = await implementer.session();
      await session.generate(`${task}\n\nCommit when done.`);
      const revision = (await run.exec(["git", "rev-parse", "HEAD"])).stdout.trim();
      return { branch, revision };
    });
  });
```

Sessions and `run.exec` inside the body use the worktree as their working
directory.

---

## Artifacts and Feed reports

Declare an `artifact` once so every run writes to the same one. Use
`artifact.write(...)` to write it, `feed.post(...)` to post it to the
Feed, and `latest()` to read the previous run's output:

```ts
import { artifact, feed, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const weeklyReport = artifact({
  name: "weekly-report",
  type: "text/markdown",
});

export const publish = step("publish")
  .input(z.object({ findings: z.string(), exitCode: z.number() }))
  .do(async ({ findings, exitCode }) => {
    const previous = await (await weeklyReport.latest())?.text("report.md");
    const body = `${findings}\n\nTests: ${exitCode}`;
    await artifact.write(weeklyReport, { "report.md": body });
    await feed.post({
      artifact: weeklyReport,
      caption: body,
      title: previous ? "Updated weekly report" : "Initial weekly report",
    });
  });
```

To verify what a run wrote, find the artifact with `marbles artifacts list`
and read the file with `marbles artifacts get <id> --file report.md`. Feed
posts are not in that list.

---

## Ask-first human approvals

Because step bodies replay from the top when resuming from `run.ask.*`, put the
approval first and keep non-repeatable effects in a separate downstream step (or
after the final `run.ask`):

```ts
import { run, step } from "@foundry.sh/marbles";
import { z } from "zod";

const reviewed = z.object({ revision: z.string(), findings: z.string() });

export const approve = step("approve")
  .input(z.object({ review: reviewed }))
  .output(z.object({ revision: z.string(), approved: z.boolean() }))
  .do(async ({ review }) => {
    const decision = await run.ask.approval({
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
  .do(async ({ brief }) => {
    const session = await writer.session();
    const { text } = await session.generate(brief);
    return { draft: text, session: session.ref };
  });

export const revise = step("revise")
  .input(z.object({ draft: z.string(), session: sessionRef }))
  .do(async ({ session: earlier }) => {
    const session = await writer.session({ session: earlier });
    return (await session.generate("Tighten it by a third.")).text;
  });

export const write = workflow("write")
  .next(draft.with({ brief: "Release notes" }))
  .next(revise);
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

Always export the monitor (`export const ...`). Pass `.do(...)` a step, a
workflow, or `target.with({ ...input })` to launch it on every change. When the
input depends on the change, pass a handler and launch with `run.enqueue(...)`:

```ts
import { feed, monitor, run, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const indexDocs = step("index-docs")
  .input(z.object({ paths: z.array(z.string()) }))
  .do(({ paths }) => {
    feed.log("indexing", paths.length, "files");
    return paths.length;
  });

export const docsWatcher = monitor("docs/**/*.md")
  .name("docs-watch")
  .every("5m")
  .do(async ({ change }) => {
    if (change.kind !== "files" || change.added.length === 0) return;
    await run.enqueue(indexDocs, { paths: change.added.map((f) => f.path) });
  });
```

---

## Task-driven outer loop (`tasks` + `observe` + `run`)

Use `observe(tasks, ...)` to react to task changes, check `run.list(...)` to
avoid overlapping work, and claim a task with `tasks.start(...)` before
enqueueing `workTask`. If `run.enqueue(...)` rejects (for example while
the engine is stopping), reopen the claimed task at `started.revision` so
`tasks.ready()` can select it again. Inside the step, complete the task only
when verification succeeds; on failure, record diagnostics, reopen the task
without the `"auto"` tag (preventing an immediate retry loop while leaving it
recoverable), and `bail(...)` the step:

```ts
import { bail, observe, run, step, tasks, workflow } from "@foundry.sh/marbles";
import { z } from "zod";

export const handleTask = step("handle-task")
  .input(z.object({ taskId: z.string() }))
  .do(async ({ taskId }) => {
    const res = await run.exec(["bun", "run", "test"], { throwOnError: false });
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
  .next(handleTask);

export const dispatchReady = observe(tasks, async () => {
  const inFlight = await run.list({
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
    await run.enqueue(workTask, { taskId: started.id }, { key: `task-${started.id}` });
  } catch (error) {
    await tasks.reopen(started.id, { expectedRevision: started.revision });
    throw error;
  }
});
```

`dispatchReady` observes every task change because finishing one task is what
frees the next. When a tag marks a stage and each task should start one run as
it enters that stage, pass `tags` instead of comparing `before.tags` and
`after.tags` by hand. The handler gets only the tasks that gained the tag:

```ts
export const startReview = observe(
  tasks,
  async (event) => {
    for (const { id } of event.data.tasks) {
      await run.enqueue("review", { task: id }, { key: `review:${id}` });
    }
  },
  { tags: ["review"] }
);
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
import { run, sandbox, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const bunBox = sandbox({
  image: "docker.io/oven/bun:1-slim",
  mount: ".",
  executable: true,
});

export const testInSandbox = step("test-in-sandbox")
  .output(z.number())
  .do(async () => {
    const env = await sandbox.start(bunBox);
    const result = await env.exec(["bun", "test"]);
    run.stream.write(result.stdout);
    return result.exitCode;
  });
```
