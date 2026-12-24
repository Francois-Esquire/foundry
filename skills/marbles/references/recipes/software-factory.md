# Recipe: Software Factory

> Generated for offline use from `apps/documentation/marbles/use-cases/software-factory/index.md`, `apps/documentation/marbles/use-cases/software-factory/intake.md`, `apps/documentation/marbles/use-cases/software-factory/build.md`, `apps/documentation/marbles/use-cases/software-factory/verify.md`, `apps/documentation/marbles/use-cases/software-factory/deliver.md`, `apps/documentation/marbles/use-cases/software-factory/revise.md`. Do not edit this copy; edit the documentation and run `bun run --cwd apps/marbles knowledge:sync`.

## Software Factory

> This factory will not solve your engineering woes. Agents can do
> substantial work, but this guide keeps a person responsible for scope,
> judgment, and what ships. Review the code and its evidence. Loosen that
> supervision only when your own evaluations justify it.

The Software Factory takes a task from intake to a reviewed pull request.
It introduces nothing new. Every piece is a marble from the earlier pages:
a task backlog, an observer that dispatches ready work, steps that run in
a worktree, a parallel check, an artifact of evidence, and an approval that
suspends until a person answers.

The factory is built from smaller factories. `factory-verify` is a whole
workflow you can run on its own, and `factory-change` runs it after the
build, so one run takes a task from a plan to a verdict. Delivery is a
separate run, because it waits on a person.

```text
          ┌──────────── revision loop: findings back on the task ────────────┐
          ▼                                                                  │
intake ─▶ task ─▶ factory-change: build ─▶ factory-verify (tests ∥ review) ─▶ verdict
 (gh)    (ready)  (one run per attempt)                                       │
                                                                              ▼
                                       factory-deliver: approve ─▶ ship (push, PR)
                                       (its own run, once per commit)
```

### The stages

| Stage | Marbles | Page |
| --- | --- | --- |
| Intake | `tasks.create`, `observe(tasks)`, `run.enqueue` with a key | [Take work in](#take-work-in) |
| Plan and build | `worktree.create`, an agent session | [Plan and build](#plan-and-build) |
| Parallel verify | A nested `workflow`, `.parallel`, structured output, `artifact.write`, `feed.post` | [Verify in parallel](#verify-in-parallel) |
| Human gate and deliver | `run.ask.approval`, a later step that pushes | [Approve and deliver](#approve-and-deliver) |
| Revision loop | Task status, metadata, `observe(run)`, `run.get` | [Close the loop](#close-the-loop) |

The task is the work record. Its description holds the request and
acceptance criteria. Its metadata holds what the stages learned: attempts,
the last findings, the reviewer's session reference, and the pull request.
Each run carries the task id as input, so any run can be traced back to its
task with `run.get(id)`.

### The files

The factory is one discovered module and five helpers, about 370 lines in
all:

```text
.foundry/marbles/
  factory.ts          intake step, factory-change, and the dispatcher
  _factory/work.ts    input schemas, the branch name, and the task brief
  _factory/build.ts   plan and build in a worktree
  _factory/verify.ts  tests and review in parallel, then a verdict
  _factory/deliver.ts approval, push, and pull request
  _factory/revise.ts  send work back, and flag failed runs
```

Names starting with `_` are excluded from discovery, so the helpers load only
through `factory.ts`. Because `factory.ts` re-exports each stage, you can
trigger `factory-build`, `factory-verify`, or `factory-deliver` directly with
`marbles trigger` while debugging.

### Before you start

Complete [Make it automatic](https://francois-esquire.github.io/foundry/marbles/get-started/outer-loop). The factory
needs:

- A Git repository with at least one commit and an `origin` remote.
- An authenticated [GitHub CLI](https://cli.github.com/) (`gh auth status`).
- An authenticated agent CLI: Claude Code, Codex, or Pi, with its
  [provider adapter](https://francois-esquire.github.io/foundry/marbles/get-started/installation#install-a-provider-adapter) installed alongside Marbles.
- Bun and a `bun test` suite. Change the commands in `verify.ts` for
  another toolchain.
- `zod` installed in the project for step and structured-output schemas.

Work in a test repository. The builder and the verification commands run
before you approve delivery. A worktree gives the builder a separate checkout
with shared Git metadata. For untrusted issues or code,
[sandbox the agent sessions and test commands](https://francois-esquire.github.io/foundry/marbles/concepts/security)
before running the workflow.

A hosted workspace runs up to four runs at once, so four tasks can be on
the floor together, each with its own agent session. Each build holds an
agent for up to 30 minutes. To keep fewer going, set the pool limit in
`.foundry/marbles/index.ts`:

```ts
import { defineConfig } from "@foundry.sh/marbles";

export default defineConfig({ pools: { default: 2 } });
```

A delivery suspended on its approval releases its pool slot until resumed. See
[Concurrency pools](../configuration.md#concurrency-pools).

### Watch it, decide, recover

- **Observe.** Each task shows its status, attempts, last findings, and pull
  request in the dashboard. Every verification writes the **Factory
  verification** artifact and posts a Feed entry naming the task and commit.
  `run.get(id)` traces any run back to its task through its input.
- **Decide.** A person makes two decisions: what goes into the backlog, and
  whether a verified commit ships. The [delivery
  approval](#approve-and-deliver) names the branch, the
  commit, and the evidence version, and the ship step refuses to push if the
  branch moved after approval. Declining sends the task back with your note.
- **Recover.** Failed verification sends the task back with its findings, up
  to three attempts; after that it is tagged `needs-owner` for a person. A run
  that fails or is cancelled is flagged the same way by `factory-failures`.
  Keys on `run.enqueue` mean a retried observer never starts the same attempt
  or delivery twice, and a pending approval survives restarts. See
  [Close the loop](#close-the-loop).

### Compared with the Field Notes ranch

The [Field Notes](https://foundry.sh/field-notes/) handbook builds the same
pipeline one decision at a time and calls it a ranch. Its finished version is
stricter than this guide in four places. Make the same changes here once the
basic factory works:

| Field Notes | This guide | To match it |
| --- | --- | --- |
| Lint, typecheck, and tests run in order on the commit, and a failure means no model is called. | Tests and review run in parallel. | Run the tests first in `factory-verify` and call the reviewer only when they pass. |
| Two reviewers from two vendors review what passed the checks. | One reviewer. | Add a second reviewer with another `provider` and keep only findings on files the commit changed. |
| The dispatcher caps changes in flight at four, and builds run in their own pool of two. | The pool limit caps concurrent runs. | Count `active` tasks before dispatching, and set `.config({ pool })` on the change workflow. |
| The dispatcher claims a task, then enqueues with the claimed revision in the key. | It enqueues, then claims. | Claim first and enqueue only when the claim succeeds. |

### Where to grow it

The factory is a starting point. Add a [docs drift
watcher](https://francois-esquire.github.io/foundry/marbles/use-cases/docs-drift) or a [release
patrol](https://francois-esquire.github.io/foundry/marbles/use-cases/release-patrol) that tags its tasks `factory`.
Run [evaluations](https://francois-esquire.github.io/foundry/marbles/use-cases/evaluations) before changing the
builder's or reviewer's prompts and skills. Keep separate records for an
issue, a review, and an evaluation trial, and link them by task id, commit,
and artifact version.

Start with [taking work in](#take-work-in).

## Take work in

Work enters the factory as a task tagged `factory`. You can create one by
hand, import a GitHub issue, or let a monitor or an MCP client add one. A
dispatcher observes the backlog and enqueues `factory-change`, the build
and its verification, for each task that is ready.

### Shared inputs

Every stage takes the task id as input, and the later stages add the
branch and commit. `branchOf` names the task's branch, `factory/<task id>`.
`brief` turns a task into the text the agents read, including findings
from an earlier attempt. Save it as
`.foundry/marbles/_factory/work.ts`:

```ts
import { tasks } from "@foundry.sh/marbles";
import { z } from "zod";

export const workInput = z.object({ task: z.string() });
export const branchOf = (task: string): string => `factory/${task}`;

export const changeInput = workInput.extend({
  branch: z.string(),
  commit: z.string(),
});

export async function brief(id: string): Promise<string> {
  const task = await tasks.get(id);
  if (!task) {
    throw new Error(`Task ${id} no longer exists.`);
  }
  const { findings } = task.metadata;
  return [
    `# ${task.title}`,
    task.description ?? "",
    typeof findings === "string" ? `## Findings to address\n\n${findings}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
```

### The intake step, the line, and the dispatcher

Save this as `.foundry/marbles/factory.ts`:

```ts
import { observe, run, step, tasks, workflow } from "@foundry.sh/marbles";
import { TaskError } from "@foundry.sh/marbles/lib";
import { z } from "zod";
import { build as buildStep } from "./_factory/build";
import { deliver as deliverWorkflow } from "./_factory/deliver";
import { factoryFailures as failureObserver } from "./_factory/revise";
import { verify as verifyWorkflow } from "./_factory/verify";
import { branchOf, workInput } from "./_factory/work";

export const build = buildStep;
export const verify = verifyWorkflow;
export const deliver = deliverWorkflow;
export const factoryFailures = failureObserver;

const issue = z.object({
  body: z.string(),
  title: z.string(),
  url: z.string(),
});

async function findByIssue(issueNumber: number): Promise<string | undefined> {
  let cursor: number | undefined;
  do {
    const page = await tasks.list({
      ...(cursor === undefined ? {} : { cursor }),
      tags: { all: ["factory"] },
    });
    const existing = page.items.find(
      (candidate) => candidate.metadata.issue === issueNumber
    );
    if (existing) {
      return existing.id;
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
}

export const factoryImport = step("factory-import")
  .input(z.object({ issue: z.number().int().positive() }))
  .do(async ({ issue: issueNumber }) => {
    const existing = await findByIssue(issueNumber);
    if (existing) {
      return { task: existing };
    }
    const view = await run.exec([
      "gh",
      "issue",
      "view",
      String(issueNumber),
      "--json",
      "title,body,url",
    ]);
    const { body, title, url } = issue.parse(JSON.parse(view.stdout));
    const task = await tasks.create({
      description: `${body}\n\n${url}`,
      metadata: { issue: issueNumber },
      tags: ["factory"],
      title,
    });
    return { task: task.id };
  });

export const change = workflow("factory-change")
  .input(workInput)
  .do(async ({ task }) => {
    const commit = await run.invoke(build, { task });
    return run.invoke(verify, { branch: branchOf(task), commit, task });
  });

async function claim(id: string, revision: number): Promise<void> {
  try {
    await tasks.start(id, {
      expectedRevision: revision,
      requireReady: true,
    });
  } catch (error) {
    if (
      error instanceof TaskError &&
      ["revision_conflict", "not_ready"].includes(error.code)
    ) {
      return;
    }
    throw error;
  }
}

export const dispatchFactory = observe(tasks, async () => {
  const ready = await tasks.ready({ tags: { all: ["factory"] } });
  for (const task of ready.items) {
    const attempt = Number(task.metadata.attempts ?? 0);
    await run.enqueue(
      change,
      { task: task.id },
      { key: `factory-change:${task.id}:attempt-${attempt}` }
    );
    await claim(task.id, task.revision);
  }
});
```

`factory-import` reads an issue with `gh` and creates a task. Its
description keeps the issue body and URL, and its metadata keeps the issue
number, so importing the same issue twice returns the existing task.

`factory-change` is the line one task runs down. Its body invokes the
build, then invokes `factory-verify` with the commit the build returned, so
the build runs first and verification starts from that commit. [Verify in
parallel](#the-tree) shows the
whole tree.

`dispatchFactory` is the same dispatcher as in [the outer
loop](https://francois-esquire.github.io/foundry/marbles/get-started/outer-loop#write-the-loop). On every task change
it asks for ready `factory` tasks, enqueues `factory-change` for each one,
and then claims it. The key, `factory-change:<task id>:attempt-<n>`, makes
one run per attempt. A redelivered change, a second pass, or a second
engine on the same workspace gets that run back instead of starting
another. `n` is the task's `attempts` metadata, which goes up each time
the task comes back, so a revision gets a fresh run. Dependencies work as
they do anywhere else: a task that depends on another waits until that one
settles.

If `run.enqueue` rejects, the dispatcher has not claimed the task yet,
so it stays `open` and the next pass tries again. Once a run has started,
a failure goes to the [revision
loop](#flag-failed-runs) instead.

### Write acceptance criteria into the task

The builder and the reviewer read the task's title and description. Write
what "done" means there:

```sh
marbles tasks create "Add --json to marbles workspaces" --tag factory \
  --description "Acceptance: \`marbles workspaces --json\` prints one JSON object. Existing text output is unchanged. A test covers both."
```

Or import an issue whose body has the criteria:

```sh
marbles trigger factory-import --input '{"issue":42}'
```

A task that says "fix the bug" gets a builder that guesses. If the criteria
are missing, leave the task untagged until a person adds them.

### Run it

`factory.ts` imports the build and verify stages, which import the rest,
so the module loads only once all six files exist. Save the files from the
next four pages before attaching the workspace. Then open `marbles`, create
a task, and watch `factory-change` appear in the Runs panel, with the
build as its `commit` step and verification under `$workflow`.

Next: [Plan and build](#plan-and-build).

## Plan and build

The build stage gives each task its own branch, `factory/<task id>`, and
works in a throwaway worktree so your checkout is never touched. An agent
plans against the task's criteria, implements, and commits. The stage
returns the commit, and `factory-change` hands it to verification.

Save this as `.foundry/marbles/_factory/build.ts`:

```ts
import { agent, step, worktree } from "@foundry.sh/marbles";
import { branchOf, brief, workInput } from "./work";

const builder = agent({
  name: "factory-builder",
  prompt:
    "Plan the change against the task and its acceptance criteria, then implement it with focused tests. Address every finding from the last attempt. Follow the repository's instructions. Commit your work. Do not push.",
});

export const build = step("factory-build")
  .input(workInput)
  .config({ timeout: "30m" })
  .do(async ({ task }) => {
    await using wt = await worktree.create({
      branch: branchOf(task),
      reuse: true,
    });
    const start = await wt.git.head();
    const session = await builder.session({ cwd: wt.root });
    await session.generate(await brief(task));
    const head = await wt.git.head();
    if (head === start || (await wt.git.isDirty())) {
      throw new Error("Expected a new commit and a clean checkout.");
    }
    return head;
  });
```

### What the step does

- **Picks the branch.** A first attempt creates the branch from `HEAD`. A
  revision checks out the existing branch, so the builder adds a commit on
  top of its earlier work.
- **Works in a worktree.** `worktree.create` returns a handle to a separate
  checkout, and the agent session opens with `cwd: wt.root`. `await using`
  removes the checkout when the step body ends; the branch and its commits
  stay.
- **Checks the result.** The builder must leave a new commit and a clean
  checkout. Anything else fails the step, and the failure is flagged on the
  task by the [revision loop](#close-the-loop).
- **Returns the commit.** The step's result is the commit SHA, plain JSON
  that the next stage can check out. It enqueues nothing. In
  `factory-change` it is the `commit` child of `factory-verify`, so its
  result becomes verification's input in the same run.

The step has a 30-minute timeout and no `retry`. A retry would run the
whole body again with a fresh agent turn, starting from whatever the
failed attempt had already committed on the branch. A failed build fails the run
instead, and the [revision loop](#close-the-loop)
flags it for a person.

### One agent or two

This builder plans and implements in one session. To review the plan
before any code is written, split it: a `factory-plan` step whose agent
writes the plan to task metadata, then `run.ask.approval` on the plan in its
own step, then the build. The [approval
pattern](#why-two-steps) is the
same one delivery uses.

To route the builder by quota, declare it with a function and read
[`usage`](https://francois-esquire.github.io/foundry/marbles/core/agents/models-and-usage#route-an-agent-by-remaining-allowance).

### Try the stage alone

With the dispatcher not yet attached, you can run one build directly. Claim
a task first, since the dispatcher normally does:

```sh
marbles tasks start <task id>
marbles trigger factory-build --input '{"task":"<task id>"}'
```

The build stops at its commit and starts no verification. To run the whole
line for that task, run `factory-change` with the same input instead.

Next: [Verify in parallel](#verify-in-parallel).

## Verify in parallel

Verification checks the exact commit the build produced. Tests and review
run at the same time, each in its own worktree at that commit. A verdict
step reads both, saves the evidence as an artifact, and either
enqueues delivery or sends the task back.

Save this as `.foundry/marbles/_factory/verify.ts`:

```ts
import {
  agent,
  artifact,
  feed,
  run,
  type SessionRef,
  step,
  tasks,
  workflow,
  worktree,
} from "@foundry.sh/marbles";
import { z } from "zod";
import { deliver } from "./deliver";
import { sendBack } from "./revise";
import { brief, changeInput } from "./work";

const findings = z.object({
  blockers: z.array(z.object({ file: z.string(), problem: z.string() })),
});
const checked = z.object({ exitCode: z.number(), output: z.string() });

const tests = step("factory-tests")
  .input(changeInput)
  .do(async ({ commit }) => {
    await using wt = await worktree.create({ base: commit });
    const install = await wt.exec(["bun", "install", "--frozen-lockfile"], {
      throwOnError: false,
    });
    const result =
      install.exitCode === 0
        ? await wt.exec(["bun", "test"], { throwOnError: false })
        : install;
    return {
      exitCode: result.exitCode,
      output: `${result.stdout}${result.stderr}`.slice(-4000),
    };
  });

const reviewer = agent({
  name: "factory-reviewer",
  prompt:
    "Review the checked-out commit against the task and its acceptance criteria. Compare it with your earlier findings. Each blocker names a file and the problem. Separate defects from preferences. Do not edit files.",
});

const review = step("factory-review")
  .input(changeInput)
  .do(async ({ commit, task }) => {
    await using wt = await worktree.create({ base: commit });
    const earlier = (await tasks.get(task))?.metadata.reviewer as
      | SessionRef
      | undefined;
    const session = await reviewer.session({
      cwd: wt.root,
      ...(earlier ? { session: earlier } : {}),
    });
    const reply = await session.generate(
      `${await brief(task)}\n\nReview ${commit}.`,
      { output: findings }
    );
    await tasks.update(task, {
      metadata: { reviewer: session.ref },
    });
    return reply.output;
  });

const evidence = artifact({
  name: "Factory verification",
  type: "text/markdown",
});

const verdict = step("factory-verdict")
  .input(changeInput.extend({ review: findings, tests: checked }))
  .do(
    async ({
      branch,
      commit,
      review: reviewResult,
      task,
      tests: testResult,
    }) => {
      const passed =
        testResult.exitCode === 0 && reviewResult.blockers.length === 0;
      const body = [
        `Tests exited ${testResult.exitCode}.`,
        ...reviewResult.blockers.map(
          (blocker) => `- ${blocker.file}: ${blocker.problem}`
        ),
      ].join("\n");
      const version = await artifact.write(evidence, {
        "tests.txt": testResult.output,
        "verdict.md": body,
      });
      await feed.post({
        artifact: evidence,
        caption: body,
        title: `${task} ${passed ? "verified" : "needs changes"} at ${commit.slice(0, 8)}`,
      });
      if (passed) {
        await run.enqueue(
          deliver,
          { branch, commit, evidence: version.id, task },
          { key: `factory-deliver:${commit}` }
        );
      } else {
        await sendBack(task, body);
      }
      return { evidence: version.id, passed };
    }
  );

export const verify = workflow("factory-verify")
  .parallel({ review, tests })
  .next(verdict);
```

### The tree

`factory-verify` is a workflow whose root is `verdict` with two parallel
children. `factory-change`, in `factory.ts`, invokes it after the build and
passes it the commit the build returned:

```text
factory-change
├─ factory-build     agent session in a worktree, returns the SHA
└─ factory-verify    factory-verdict, the nested tree
   ├─ tests          bun install, bun test in a worktree at the commit
   └─ review         agent session in a worktree at the commit
```

The build runs first. Marbles then checks its SHA, with the task id from the
workflow input and the branch from `branchOf`, against `factory-verify`'s
input schema, and runs the workflow. Both siblings receive that input, so
both check out the same commit.

It all stays one run. The dashboard shows the verification steps under
`$workflow`, and cancelling `factory-change` stops a review in progress.
`factory-verify` still runs on its own, for a commit you already have:

```sh
marbles trigger factory-verify --input '{"task":"<task id>","branch":"factory/<task id>","commit":"<sha>"}'
```

If one child throws, Marbles aborts the other and fails the run. A failed
test suite is not a throw: `throwOnError: false` turns it into an exit code the
verdict reads.

### The review

The reviewer returns structured output, a list of blockers that each name
a file and a problem. Marbles validates the reply against the schema, so
the verdict can count blockers instead of parsing prose. The reviewer's
session continues across attempts; see [keep the reviewer's
memory](#keep-the-reviewers-memory).

### The verdict

The commit passes when the tests exit 0 and the review has no blockers.
Either way, `artifact.write` saves the test output and the verdict to
**Factory verification**, and `feed.post` posts the summary to the Feed.

- **Passed.** `run.enqueue(deliver, ...)` starts the delivery run with the
  version id that write returned, so the approval names the evidence for
  this commit.
  Its key, `factory-deliver:<commit>`, asks for one approval per commit.
  Verifying the same commit again, from `marbles trigger factory-verify` or a
  second engine, gets the existing delivery back.
- **Needs changes.** `sendBack` puts the findings on the task, counts the
  attempt, and reopens it. The dispatcher sees a ready task and enqueues
  another `factory-change` under the next attempt's key.

Delivery is enqueued rather than nested. It parks on an approval that can
wait for days, and as its own run it does that without holding the
verification run open. The verdict keeps only the id, so it finishes at
once.

Next: [Approve and deliver](#approve-and-deliver).

## Approve and deliver

Nothing leaves your machine until a person approves. Delivery is a
two-step workflow: the first step asks, the second pushes the approved
commit and opens or updates its pull request.

Save this as `.foundry/marbles/_factory/deliver.ts`:

```ts
import { run, step, tasks, workflow } from "@foundry.sh/marbles";
import { z } from "zod";
import { sendBack } from "./revise";
import { changeInput } from "./work";

const candidate = changeInput.extend({ evidence: z.string() });
const decided = candidate.extend({ approved: z.boolean(), note: z.string() });

const approve = step("factory-approve")
  .input(candidate)
  .do(async ({ branch, commit, evidence, task: taskId }) => {
    const task = await tasks.get(taskId);
    const answer = await run.ask.approval({
      body: `Branch ${branch}, verified in artifact version ${evidence}. Approval pushes this commit and opens or updates its pull request.`,
      title: `Ship "${task?.title ?? taskId}" at ${commit.slice(0, 8)}?`,
    });
    return { approved: answer.approved, note: answer.note ?? "" };
  });

const ship = step("factory-ship")
  .input(decided)
  .do(async ({ approved, branch, commit, note, task }) => {
    if (!approved) {
      await sendBack(task, `Declined at review: ${note}`);
      return { shipped: false };
    }
    const destination = `refs/heads/${branch}`;
    const head = (
      await run.exec(["git", "rev-parse", destination])
    ).stdout.trim();
    if (head !== commit) {
      throw new Error("The branch moved after approval.");
    }
    await run.exec(["git", "push", "origin", `${commit}:${destination}`]);
    const open = await run.exec(
      ["gh", "pr", "view", branch, "--json", "url", "--jq", ".url"],
      { throwOnError: false }
    );
    const title = (await tasks.get(task))?.title ?? branch;
    const url =
      open.exitCode === 0
        ? open.stdout.trim()
        : (
            await run.exec([
              "gh",
              "pr",
              "create",
              "--head",
              branch,
              "--title",
              title,
              "--body",
              `Verified at ${commit}.`,
            ])
          ).stdout.trim();
    await tasks.update(task, { metadata: { pullRequest: url } });
    await tasks.complete(task);
    return { pullRequest: url, shipped: true };
  });

export const deliver = workflow("factory-deliver")
  .input(candidate)
  .next(approve)
  .next(ship);
```

### Answer the approval

When verification passes, `factory-deliver` starts and parks on
`run.ask.approval`. Open `marbles`, press `Shift+F` for Activity, and read the
request. It names the branch, the commit, and the artifact version holding
the test output and review. The verification report sits beside it in
Activity. Choose approve or decline, with an optional note.

The parked run waits as long as it needs to. Quitting the dashboard,
`marbles stop`, or a crash leaves it parked, and the next dashboard shows it
again.

### Why two steps

When the answer arrives, the approval step's body runs again from the top
and reads the recorded answer. Anything before `run.ask.approval` in that body
runs twice. Keeping the push in a later step means it runs once, after the
answer, and never on replay. [Approvals](../operations.md#approvals--questions)
explains the rule.

`factory-ship` stops if the local branch has moved since approval. It pushes
the approved commit ID directly to the remote branch, so a later local edit
can't change what ships. Git rejects a non-fast-forward update.

### On approval and decline

- **Approved.** The step pushes the branch, reuses an open pull request for
  it or creates one, stores the URL on the task, and completes the task.
- **Declined.** `sendBack` records the note as findings and reopens the
  task, so the builder addresses the note on its next attempt.

Merging stays with you and your repository's review rules.

Next: [Close the loop](#close-the-loop).

## Close the loop

A factory that only moves forward stalls on the first blocker. The revision
loop sends findings back to the builder, keeps the reviewer's conversation
across attempts, and hands the task to a person when the loop stops making
progress.

Save this as `.foundry/marbles/_factory/revise.ts`:

```ts
import { observe, run, tasks } from "@foundry.sh/marbles";

const maxAttempts = 3;

export async function sendBack(id: string, findings: string): Promise<void> {
  const task = await tasks.get(id);
  if (!task) {
    return;
  }
  const attempts = Number(task.metadata.attempts ?? 0) + 1;
  if (attempts >= maxAttempts) {
    await tasks.update(id, {
      metadata: { attempts, findings },
      tags: ["needs-owner"],
    });
    return;
  }
  await tasks.update(id, {
    metadata: { attempts, findings },
    status: "open",
  });
}

export const factoryFailures = observe(
  run,
  async (event) => {
    const { runId } = event.data;
    const view = await run.get(runId);
    const input = view?.input as { task?: string } | undefined;
    const task = input?.task ? await tasks.get(input.task) : null;
    if (!(view?.name.startsWith("factory-") && task)) {
      return;
    }
    if (task.metadata.failedRun === runId) {
      return;
    }
    await tasks.update(task.id, {
      metadata: {
        attempts: Number(task.metadata.attempts ?? 0) + 1,
        failedRun: runId,
        failure: `${view.name}: ${view.error ?? "failed"}`,
      },
      tags: ["needs-owner"],
    });
  },
  { types: ["run.cancelled", "run.failed"] }
);
```

### Send work back

`sendBack` is called by the verdict when a commit needs changes, and by the
ship step when a person declines. It writes the findings and the attempt
count to the task's metadata and reopens the task in one atomic batch. The
reopened task is ready again, so the dispatcher enqueues another
`factory-change`. The builder reads the findings through `brief` and
commits on the same branch.

The attempt count is also part of the dispatcher's enqueue key. A run
enqueued under `factory-change:<task id>:attempt-2` is the run for that
key for as long as its record is kept, so the count only goes up.
`sendBack` adds one, and so does `factoryFailures` below for a failed or
cancelled run.

After three attempts, `sendBack` stops reopening. It retags the task
`needs-owner`, which takes it out of the dispatcher's query. A person reads
the findings and changes the task or the code. To resume, restore the tag
and reopen the task:

```sh
marbles tasks update <task id> --status open --tag factory
```

Each reopen past the cap buys one more attempt. Do not reset `attempts` to
zero. The next enqueue would reuse the first attempt's key and get that old
run back, and the task would sit `active` with nothing building. For the
same reason, raise `attempts` yourself before reopening a task whose run
ended some other way, such as `interrupted` after the Marbles process
stopped mid-body.

Or close it with `marbles tasks cancel <task id>`.

### Keep the reviewer's memory

The review step stores its `session.ref` on the task. On the next attempt
it continues that session, so the reviewer remembers its earlier findings
and can say which ones the new commit resolved. Each review is a new run
continuing an old conversation; it does not resume the earlier run.

The reference pins the conversation to the provider instance that opened
it. If you change the reviewer's provider, clear `reviewer` from the task's
metadata to start a fresh conversation:

```sh
marbles tasks update <task id> --metadata '{"reviewer":null}'
```

### Flag failed runs

`factoryFailures` observes runs and receives only `run.failed` and
`run.cancelled` events. It reads the run with `run.get(event.data.runId)`. Every
factory run carries the task id in its input, so the observer finds the
task without a lookup table, even when the run failed before writing
anything. It records the stage and error on the task, counts the failure
as an attempt, and retags it `needs-owner`. It does not reopen the task: a
failed build may have left commits on the branch, so a person looks before
the factory builds on them. A retried event is skipped on the second
attempt, since the task already names that run in `failedRun`. Resume the
task the same way once the cause is fixed, and the next enqueue has a new
key.

`marbles tasks list --tag needs-owner --json` is the factory's inbox. The
[release patrol's digest](https://francois-esquire.github.io/foundry/marbles/use-cases/release-patrol#make-it-yours)
lists these tasks every weekday.

### What you have

The whole factory is five stages of ordinary marbles. Each stage runs on
its own with `marbles trigger`, every run is visible in the dashboard, and the
factory waits on a person for approval and to recover failed builds.
Start supervised, and read every diff the factory ships until you trust it.
