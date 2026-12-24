# Primitives

> Generated for offline use from `apps/documentation/marbles/primitives.md`. Do not edit this copy; edit the documentation and run `bun run --cwd apps/marbles knowledge:sync`.

Marbles has a small set of primitives. Each one does one job, and an
automation is a TypeScript module that combines a few of them. This page
explains what each primitive is for and how they fit together. For every
option and return shape, see the [API reference](API.md).

All of them come from one import:

```ts
import { step, workflow } from "@foundry.sh/marbles";

export const lint = step("lint").exec("bun run lint");
export const tests = step("tests").exec("bun run test");

export const check = workflow("check").parallel({ lint, tests });
```

Save a module like this under `.foundry/marbles/`, and `marbles trigger check`
runs it. Everything else on this page builds on that pattern.

## The model in one picture

```text
                 Automation: schedule · monitor · observe
                         │  decides when work starts
                         ▼
 Composition: step · workflow  ──▶  Execution: run · durable · bail
   what the work is                  how a run behaves, pauses, and recovers
          │                                        │
          ├── Intelligence: agent · prompt · skills · models
          │     judgment where code runs out
          ├── Environments: workspace · worktree · sandbox · git
          │     where commands and agents run
          └── Coordination: tasks · feed · artifact
                what other runs and people see
                         ▲
 Economics and configuration: usage · budget · defineConfig
   how much may run, and with what defaults
```

Read it from the middle. A **step** or **workflow** describes the work. A
**run** is one execution of it, and Marbles records each step in the run so
the run can retry, pause for a person, and resume after a restart. Triggers
start runs without you. Agents supply judgment inside steps. Environments
decide where commands and agents run. Tasks, the Feed, and artifacts carry
results between runs and to the people responsible for them. Usage and budgets
decide how much may run.

Three rules hold for every primitive:

- **Export to register.** Marbles discovers what a module exports. An
  unexported step, trigger, or observer does not exist as far as
  `marbles list` is concerned.
- **Code owns the routine, agents own the judgment.** Use a command or plain
  code wherever a check can be written down, and an agent only where it can't.
- **The workflow decides what is done.** An exit code, a schema, or a person's
  approval ends a stage. An agent saying "done" does not.

| Family | Primitives | Answers |
| --- | --- | --- |
| [Composition](#composition) | [`step`](#step), [`workflow`](#workflow) | What is the work? |
| [Automation](#automation) | [`schedule`](#schedule), [`monitor`](#monitor), [`observe`](#observe) | When does it start? |
| [Execution](#execution) | [`run`](#run), [`durable`](#durable), [`bail`](#bail) | How does a run behave, wait, and recover? |
| [Intelligence](#intelligence) | [`agent`](#agent), [`prompt`](#prompt), [`skills`](#skills), [`models`](#models) | Where is judgment needed, and from whom? |
| [Environments](#environments) | [`workspace`](#workspace), [`worktree`](#worktree), [`sandbox`](#sandbox), [`git`](#git) | Where do commands and agents run? |
| [Coordination](#coordination) | [`tasks`](#tasks), [`feed`](#feed), [`artifact`](#artifact) | What do other runs and people see? |
| [Economics and configuration](#economics-and-configuration) | [`usage`](#usage), [`budget`](#budget), [`defineConfig`](#defineconfig) | How much may run, and with what defaults? |

## Composition

### `step`

A step is a named unit of work: a shell command, or a function with an
optional input schema. Marbles records each step's input and result, applies
its timeout and retry policy, and shows it in the dashboard. A step is the
smallest thing you can trigger, schedule, or retry on its own.

- **Use it when** you have one action worth a record: a check, a build, one
  agent turn, a push.
- **Composes with** `workflow` (as a stage), `schedule` and `monitor` (as a
  target), and `run.invoke` or `run.enqueue` (to call it from code).

```ts
import { step } from "@foundry.sh/marbles";
import { z } from "zod";

export const changed = step("changed-files")
  .input(z.object({ base: z.string() }))
  .config({ timeout: "30s" })
  .exec("git diff --name-only $base");

export const count = step("count-changed")
  .input(z.object({ files: z.array(z.string()) }))
  .do(({ files }) => files.length);
```

`.exec` splits the command into arguments without a shell and fills `$base`
from the validated input. A nonzero exit fails the step.
[Steps guide](https://francois-esquire.github.io/foundry/marbles/core/workflows/steps) ·
[API](API.md#step)

### `workflow`

A workflow joins steps and other workflows into one run, either as a chain of
stages (`.parallel`, `.next`) or as one function body that awaits steps. It
can give every step a shared environment with `.config({ worktree, sandbox })`.

- **Use it when** several steps make one result together, or you want them
  to share a checkout or sandbox.
- **Composes with** steps and nested workflows; `run.invoke` from a body;
  triggers that launch it.

```ts
import { step, workflow } from "@foundry.sh/marbles";

const lint = step("lint").exec("bun run lint");
const tests = step("tests").exec("bun run test");

export const verify = workflow("verify")
  .parallel({ lint, tests })
  .next(
    step("verdict", ({ lint, tests }) => ({
      passed: lint.exitCode === 0 && tests.exitCode === 0,
    }))
  );
```

Each `.parallel` branch runs at the same time, and the next stage receives
their results keyed by name. Define that next step inline in `.next(...)` so
TypeScript infers its input from the stage before it. Use a chain when the shape is fixed and a body
(`workflow(name).do(async (input) => ...)`) when the next step depends on a
result. [Workflows guide](https://francois-esquire.github.io/foundry/marbles/core/workflows) ·
[Composition](https://francois-esquire.github.io/foundry/marbles/core/workflows/composition) ·
[API](API.md#workflow)

## Automation

Triggers decide when work starts. They run while the workspace is hosted
(`marbles` or `marbles start`), and you can fire a schedule or monitor once by
hand with `marbles trigger <name>`.

### `schedule`

A schedule launches a step or workflow on an interval (`"30m"`) or at
calendar slots in local time.

- **Use it when** the work is routine and the clock is the right reason to do
  it: a morning report, a nightly health check, a weekly audit.
- **Composes with** any exported step or workflow, or `target.with({ ... })`
  to launch it with fixed input.

```ts
import { schedule, step } from "@foundry.sh/marbles";

export const health = step("repo-health").exec("bun run validate");

export const weekdays = schedule(health).at({
  hour: 9,
  weekday: ["mon", "tue", "wed", "thu", "fri"],
});
```

[Schedules guide](https://francois-esquire.github.io/foundry/marbles/core/triggers/schedules) ·
[API](API.md#schedule)

### `monitor`

A monitor polls a file glob or an HTTP URL and acts when it changes. File
monitors report which paths were added, modified, or removed; HTTP monitors
hand you the response.

- **Use it when** a change outside Marbles should start work: an edited
  manifest, a new upstream release, a status page.
- **Composes with** a target (`.do(step)`) for a fixed launch, or a handler
  that inspects the change and calls `run.enqueue`.

```ts
import { monitor, run, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const install = step("install")
  .input(z.object({ paths: z.array(z.string()) }))
  .exec("bun install");

export const manifests = monitor("**/package.json")
  .name("manifests")
  .every("5m")
  .do(async ({ files }) => {
    const paths = files ? files.modified.map((file) => file.path) : [];
    if (paths.length > 0) {
      await run.enqueue(install, { paths });
    }
  });
```

A handler's return value launches nothing; launch work with `run.enqueue`.
[Monitors guide](https://francois-esquire.github.io/foundry/marbles/core/triggers/monitors) ·
[API](API.md#monitor)

### `observe`

An observer reacts to events Marbles itself records: a task changed, a run
failed, an artifact was written, a session opened. Each observer has its own
delivery record, so it sees every matching event once, with retries.

- **Use it when** one piece of work should follow another: dispatch ready
  tasks, flag failed runs, react to a new artifact version.
- **Composes with** `tasks` and `run` (the most common sources), and keyed
  `run.enqueue` so a retried handler never launches the same run twice.

```ts
import { observe, run, tasks } from "@foundry.sh/marbles";

export const failures = observe(
  run,
  async (event) => {
    const view = await run.get(event.data.runId);
    await tasks.create({
      description: view?.error ?? "No error recorded.",
      tags: ["needs-owner"],
      title: `${view?.name ?? "A run"} failed`,
    });
  },
  { types: ["run.failed"] }
);
```

Observers run outside any run, so they should decide and dispatch, not do the
heavy work. [Observers guide](https://francois-esquire.github.io/foundry/marbles/core/triggers/observers) ·
[Continuous loops](https://francois-esquire.github.io/foundry/marbles/concepts/continuous-loops) ·
[API](API.md#observe)

## Execution

### `run`

`run` is the current execution. Inside a step it runs commands
(`run.exec`), calls other steps (`run.invoke`), queues new runs
(`run.enqueue`), and pauses for a person (`run.ask.approval`,
`run.ask.question`). Anywhere, it reads run history (`run.get`, `run.list`).

- **Use it when** a step needs to run a command, wait for a decision, or start
  other work.
- **Composes with** everything: it is how steps reach commands, people, and
  other runs.

```ts
import { run, step } from "@foundry.sh/marbles";

export const tagRelease = step("tag-release").do(async () => {
  const head = (await run.exec(["git", "rev-parse", "HEAD"])).stdout.trim();
  const answer = await run.ask.approval({
    body: "Approval tags this commit and pushes the tag.",
    title: `Tag ${head.slice(0, 8)} as v1.2.0?`,
  });
  if (!answer.approved) {
    return { tagged: false, note: answer.note ?? "" };
  }
  await run.exec(["git", "tag", "v1.2.0", head]);
  await run.exec(["git", "push", "origin", "v1.2.0"]);
  return { tagged: true, note: "" };
});
```

An approval suspends the run durably. It survives restarts, frees its
concurrency slot, and waits in the dashboard until someone answers.
[Execution](https://francois-esquire.github.io/foundry/marbles/core/runtime/execution) ·
[Approvals](operations.md#approvals--questions) ·
[API](API.md#run)

### `durable`

`durable` keeps the result of a piece of work inside a step, so a retry,
replay, or restart reuses it instead of doing the work again.

- **Use it when** a step does something slow, costly, or not repeatable (a
  model call, a large fetch, an external write) before a line that can fail.
- **Composes with** steps that have a `retry` policy, callback schedules, and
  observer handlers.

```ts
import { durable, run, step } from "@foundry.sh/marbles";

export const releaseNotes = step("release-notes")
  .config({ retry: { maxAttempts: 3 } })
  .do(async () => {
    const log = await durable(
      "git-log",
      async () => {
        const result = await run.exec(["git", "log", "--oneline", "-n", "50"]);
        return result.stdout;
      },
      [run.id]
    );
    await run.exec(["gh", "release", "create", "v1.2.0", "--notes", log]);
    return { lines: log.split("\n").length };
  });
```

The key is the step, the name, the function's source, and the `deps`
array. It does not include the run, so a later run of the same step reuses
the stored value. Put `run.id` in `deps` to keep a value for one run only, or
an input such as a tag to share it across runs. The result must be JSON.
[Durability](https://francois-esquire.github.io/foundry/marbles/concepts/durability) ·
[Runtime durability](operations.md#durable--bail) ·
[API](API.md#durable)

### `bail`

`return bail(reason)` fails a step at once, skipping its retry policy and
output validation.

- **Use it when** retrying cannot help: wrong branch, missing credentials, no
  budget left, a precondition a person must fix.
- **Composes with** `step(...).config({ retry })`, so retries are kept for
  failures that can pass on a second try.

```ts
import { bail, git, step } from "@foundry.sh/marbles";

export const deploy = step("deploy")
  .config({ retry: { maxAttempts: 5 } })
  .exec("bun run deploy");

export const cleanTree = step("clean-tree").do(async () => {
  if (await git.isDirty()) {
    return bail("Commit or stash your changes first.");
  }
  return git.head();
});
```

[API](API.md#bail)

## Intelligence

### `agent`

An agent is a configured coding agent: a prompt, an optional provider and
model, skills, and tools. `agent.generate` runs one turn on a fresh session;
`agent.session()` keeps a conversation across turns. Pass a zod schema as
`output` to get a typed object instead of prose.

- **Use it when** the work needs judgment that code cannot express: a review,
  a plan, an explanation of a failure, a draft.
- **Composes with** steps (each turn belongs to one), `worktree` and
  `sandbox` (where it works), `skills` and `prompt` (what it knows), and
  `usage` (which provider to route to).

```ts
import { agent, step } from "@foundry.sh/marbles";
import { z } from "zod";

const findings = z.object({
  bugs: z.array(
    z.object({ file: z.string(), line: z.number(), problem: z.string() })
  ),
});

export const reviewer = agent({
  name: "reviewer",
  prompt: "Report bugs by file and line. Do not edit files.",
});

export const review = step("review").do(async () => {
  const reply = await reviewer.generate("Review `git diff HEAD`.", {
    output: findings,
  });
  return reply.output.bugs;
});
```

Ask an agent only after the machine checks pass, and verify the parts of its
answer that can be verified. [Agents guide](https://francois-esquire.github.io/foundry/marbles/core/agents) ·
[Working with agents](https://francois-esquire.github.io/foundry/marbles/concepts/working-with-agents) ·
[API](API.md#agent)

### `prompt`

`prompt` is a tagged template for instructions that refer to skills, files,
and other agents. Marbles renders it in each harness's own syntax when a
session opens, so one prompt works across Claude Code, Codex, OpenCode, and
the rest.

- **Use it when** a prompt names a skill or another agent, or must work in
  more than one harness.
- **Composes with** `agent({ prompt })`, turn input, and `skills.define`.

```ts
import { agent, prompt, skills } from "@foundry.sh/marbles";

const checklist = skills.define({
  manifest: `---
name: review-checklist
description: Check diffs for regressions and missing tests
---
List high-severity issues first, with file paths.`,
});

export const reviewer = agent({
  name: "reviewer",
  prompt: prompt`Follow ${checklist}. Do not edit files.`,
  skills: skills.none().add(checklist),
});
```

[Prompts and skills](https://francois-esquire.github.io/foundry/marbles/core/agents/prompts-and-skills) ·
[Prompt language](https://francois-esquire.github.io/foundry/prompts) · [API](API.md#prompt)

### `skills`

`skills` builds the set of skills an agent may load: the ones installed on
your machine and in the repository (`skills.load()`), inline ones
(`skills.define`), or none. Sets are immutable; `.add` and `.pick` return new
ones.

- **Use it when** an agent should follow the same written rules in every
  harness, or a run should pin exactly which skills an agent sees.
- **Composes with** `agent({ skills })` and `prompt`.

```ts
import { agent, skills } from "@foundry.sh/marbles";

export const reviewer = agent({
  name: "reviewer",
  prompt: "Review the diff with the review skill. Do not edit files.",
  skills: skills.load().pick("review"),
});
```

Treat a skill change like a code change and test it before agents depend on
it; see [Skill evolution](recipes/skill-evolution.md).
[Prompts and skills](https://francois-esquire.github.io/foundry/marbles/core/agents/prompts-and-skills#skills-skills-and-promptskill) ·
[API](API.md#skills)

### `models`

`models.available(selection)` says whether a provider and model are
configured, from the local catalog, without a network call.

- **Use it when** a step should choose a model by what is installed, rather
  than fail when one is missing.
- **Composes with** `agent.extend({ provider, model })` and `usage`.

```ts
import { agent, models, step } from "@foundry.sh/marbles";

const reviewer = agent({ name: "reviewer", prompt: "Review the diff." });

export const review = step("review").do(async () => {
  const routed = models.available("codex/sol")
    ? reviewer.extend({ model: "sol", provider: "codex" })
    : reviewer;
  return (await routed.generate("Review `git diff HEAD`.")).text;
});
```

It returns `false` until an engine is running, so call it inside a step.
[Models and usage](https://francois-esquire.github.io/foundry/marbles/core/agents/models-and-usage) ·
[API](API.md#models)

## Environments

### `workspace`

The workspace is the project the automation belongs to: the folder holding
`.foundry/marbles/`. `workspace` reads and writes its files;
`workspace({ path })` declares another repository.

- **Use it when** a step reads project files, or a workflow works on a
  sibling repository.
- **Composes with** `workflow(...).config({ workspace })`, `sandbox({ mount })`,
  and agents, whose sessions start in it by default.

```ts
import { step, workspace } from "@foundry.sh/marbles";

export const inventory = step("inventory").do(async () => {
  const files = await workspace.files();
  const readme = await workspace.readText("README.md");
  return { files: files.length, hasReadme: Boolean(readme) };
});
```

[Workspaces guide](https://francois-esquire.github.io/foundry/marbles/core/environments/workspaces) ·
[API](API.md#workspace)

### `worktree`

`worktree.create` cuts a Git worktree, a separate checkout that shares the
repository's history. With `await using`, the worktree is removed when the
block ends, however it ends. Pass a body instead,
`worktree.create(options, async (wt) => ...)`, and agent sessions and
`run.exec` inside the body work in that checkout, not yours.

- **Use it when** an agent edits code, or checks must run on an exact commit
  in a clean checkout.
- **Composes with** `agent` (the builder edits inside it), `git` (read its
  head), and `run.ask.approval` (approve the exact commit it produced).

```ts
import { run, step, worktree } from "@foundry.sh/marbles";

export const checkCommit = step("check-commit").do(async () => {
  const head = (await run.exec(["git", "rev-parse", "HEAD"])).stdout.trim();
  await using wt = await worktree.create({ base: head });
  await wt.exec(["bun", "install", "--frozen-lockfile"]);
  const tests = await wt.exec(["bun", "run", "test"], { throwOnError: false });
  return { commit: head, passed: tests.exitCode === 0 };
});
```

[Workspaces and worktrees](https://francois-esquire.github.io/foundry/marbles/core/environments/workspaces) ·
[API](API.md#worktree)

### `sandbox`

A sandbox is a container for commands and agent sessions. It can mount the
workspace read-only, read-write, or copy-on-write, so you can try a change and
read the diff before anything touches your files.

- **Use it when** you run code or an agent you don't fully trust, need a
  fixed toolchain, or want to limit network access.
- **Composes with** `workflow(...).config({ sandbox })`, where `run.exec` and
  sessions in the run go into the container, and `defineConfig({ sandbox })`
  for a workspace default.

```ts
import { run, sandbox, workflow } from "@foundry.sh/marbles";

const isolated = sandbox({
  access: "copy-on-write",
  image: "docker.io/oven/bun:1-slim",
  mount: ".",
});

export const tryLintFix = workflow("try-lint-fix")
  .config({ sandbox: isolated })
  .do(async () => {
    await run.exec(["bun", "run", "lint:fix"]);
    const tests = await run.exec(["bun", "run", "test"], {
      throwOnError: false,
    });
    const diff = await sandbox.current?.diff?.();
    return {
      modified: diff?.modified ?? [],
      passed: tests.exitCode === 0,
    };
  });
```

Inside the workflow, `run.exec` runs in the container and `sandbox.current`
is that container; its `diff()` lists what the run changed without touching
your files. Network access is off unless you set `network`.
[Sandboxes guide](https://francois-esquire.github.io/foundry/marbles/core/environments/sandboxes) ·
[Security](https://francois-esquire.github.io/foundry/marbles/concepts/security) ·
[API](API.md#sandbox)

### `git`

`git` is the repository of the active workspace or worktree: `head()`,
`isDirty()`, `status()`, and `hasBranch(name)`.

- **Use it when** a step needs a precondition or a commit id without parsing
  command output.
- **Composes with** `bail` (refuse a dirty tree), `worktree` (inside one, `git`
  reads that checkout), and approvals (name the exact commit).

```ts
import { git, step } from "@foundry.sh/marbles";

export const snapshot = step("snapshot").do(async () => ({
  dirty: await git.isDirty(),
  head: await git.head(),
}));
```

[Environments](https://francois-esquire.github.io/foundry/marbles/core/environments) ·
[API](API.md#git)

## Coordination

### `tasks`

`tasks` is the workspace's backlog: tasks with status, tags, metadata,
parents, and dependencies, stored on disk. Runs, observers, people, and MCP
clients all read and write the same backlog.

- **Use it when** work should outlive one run: a queue of changes, findings
  to fix, anything a person or another loop picks up later.
- **Composes with** `observe(tasks, ...)` to dispatch ready work, task
  metadata to carry attempts and findings between runs, and the dashboard.

```ts
import { observe, run, TaskError, tasks } from "@foundry.sh/marbles";

const conflicts = ["revision_conflict", "not_ready"];

export const dispatch = observe(tasks, async () => {
  const ready = await tasks.ready({ tags: { all: ["review"] } });
  for (const task of ready.items) {
    try {
      const claimed = await tasks.start(task.id, {
        expectedRevision: task.revision,
        requireReady: true,
      });
      await run.enqueue(
        "review",
        { task: task.id },
        { key: `review:${task.id}:${claimed.revision}` }
      );
    } catch (error) {
      if (!(error instanceof TaskError && conflicts.includes(error.code))) {
        throw error;
      }
    }
  }
});
```

Claim the task first, so two observers never dispatch the same task, and put
the claimed revision in the key, so a reopened task gets a new run instead of
the old one.

The task is the record of the work. Keep what each run learned in its
metadata, and the request and acceptance criteria in its description.
[Tasks guide](https://francois-esquire.github.io/foundry/marbles/core/tasks) ·
[API](API.md#tasks)

### `feed`

The Feed is the run's notice board in the dashboard. `feed.post` publishes a
result or milestone, optionally linked to an artifact; `feed.log` writes to
the run's log stream.

- **Use it when** a person should notice an outcome without opening the run.
- **Composes with** `artifact` (link the evidence) and any step.

```ts
import { artifact, feed, step } from "@foundry.sh/marbles";

export const report = step("report").do(async () => {
  await artifact.write("summary.md", "# 3 checks passed");
  await feed.post({ artifact, title: "Nightly checks passed" });
  feed.log.info("Report posted.");
});
```

[Feed guide](https://francois-esquire.github.io/foundry/marbles/core/runtime/feed) ·
[API](API.md#feed)

### `artifact`

An artifact is a versioned set of files: evidence, reports, trial results,
drafts. Declare a named artifact to keep versions across runs, or use the
`artifact` word for the current run's own files.

- **Use it when** a result is bigger than a return value, must be compared
  with an earlier version, or is the evidence a person approves.
- **Composes with** `feed.post({ artifact })`, approvals that cite a version
  id, and `observe(artifact, ...)`.

```ts
import { artifact, step } from "@foundry.sh/marbles";

export const evidence = artifact({
  name: "verification",
  type: "text/markdown",
});

export const record = step("record").do(async () => {
  const previous = await evidence.latest();
  const before = (await previous?.text("verdict.md")) ?? "none";
  const version = await evidence.write({ "verdict.md": "Tests passed." });
  return { before, version: version.id };
});
```

[Artifacts guide](https://francois-esquire.github.io/foundry/marbles/core/artifacts) ·
[API](API.md#artifacts)

## Economics and configuration

### `usage`

`usage` reads how much of each account's allowance is left: subscription
quotas for signed-in harnesses and dollar budgets for metered ones. It reads
the numbers without spending tokens.

- **Use it when** a step should skip, defer, or reroute model calls when an
  allowance runs low.
- **Composes with** `bail` (stop early), `agent.extend` (route elsewhere), and
  `budget` (dollar caps).

```ts
import { agent, step, usage } from "@foundry.sh/marbles";

const reviewer = agent({ name: "reviewer", prompt: "Review the diff." });

export const review = step("review").do(async () => {
  const left = await usage.share("claude-code", "weekly");
  const routed =
    left !== undefined && left < 0.2
      ? reviewer.extend({ provider: "codex" })
      : reviewer;
  return (await routed.generate("Review `git diff HEAD`.")).text;
});
```

[Budgets and routing](https://francois-esquire.github.io/foundry/marbles/concepts/budgets-and-routing) ·
[Models and usage](https://francois-esquire.github.io/foundry/marbles/core/agents/models-and-usage) ·
[API](API.md#usage)

### `budget`

`budget(name, options)` declares a dollar budget, read from your gateway (a
LiteLLM-style endpoint) or from a function, and attaches it to the providers
it covers. Export it, or list it in `defineConfig({ budgets })`, and its spend
shows in `usage.budget(name)` and the dashboard.

- **Use it when** a team or gateway sets a spending cap that should bound
  every provider it covers.
- **Composes with** `usage.budget(name)` in steps, and provider usage in the
  dashboard's Economics view.

```ts
import { bail, budget, step, usage } from "@foundry.sh/marbles";

export const gateway = budget("team-gateway", {
  endpoint: {
    apiKey: "LITELLM_API_KEY",
    url: "https://litellm.example.com/key/info",
  },
  providers: ["claude-code", "codex"],
});

export const guard = step("budget-guard").do(async () => {
  const spend = await usage.budget("team-gateway");
  if (spend && spend.share < 0.1) {
    return bail("Less than 10% of the team budget is left.");
  }
  return { remaining: spend?.remaining ?? null };
});
```

`endpoint.apiKey` names an environment variable; Marbles reads it when it
queries the endpoint. An embedding host that registers accounts itself can
build the same account without declaring it, with
[`budgetAccount`](API.md#budgetaccount) and `usage.add`.
[API](API.md#budget)

### `defineConfig`

`defineConfig` sets workspace-wide defaults when it is the default export of
`.foundry/marbles/index.ts`: concurrency pools, providers, budgets, a default
sandbox or worktree policy, and which files to load. As the default export of
another module it sets that module's pool.

- **Use it when** you want to cap how much runs at once, register a gateway
  provider or budget, or give every run the same isolation.
- **Composes with** every run in the workspace.

```ts
import { defineConfig } from "@foundry.sh/marbles";

export default defineConfig({
  exclude: ["drafts/"],
  pools: { default: 2, review: 1 },
  worktree: { base: "HEAD", cleanup: "always" },
});
```

Cap the pools at what one person can review.
[Configuration guide](configuration.md#configuration) ·
[API](API.md#configuration)

## Put them together

The [Solutions](https://francois-esquire.github.io/foundry/marbles/use-cases) combine these primitives into complete
systems. The [Software factory](recipes/software-factory.md#software-factory), for
example, uses all seven families:

| Family | In the factory |
| --- | --- |
| Composition | `factory-change` and `factory-verify` workflows of named steps |
| Automation | `observe(tasks)` dispatches ready tasks; `observe(run)` flags failures |
| Execution | `run.enqueue` with a key per attempt; `run.ask.approval` before shipping |
| Intelligence | A builder and a reviewer agent with structured output |
| Environments | A worktree per build and per check |
| Coordination | The task carries attempts and findings; evidence goes in an artifact and the Feed |
| Economics and configuration | A pool limit of two caps the builds in flight |

Start with one step you run by hand, add a trigger once its results are
useful, and add an agent only where a check cannot be written down.
