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
| Intake | `tasks.create`, `observe(tasks)`, `run.enqueue` with a key | [Take work in](software-factory.md) |
| Plan and build | `worktree.create`, an agent session | [Plan and build](software-factory.md) |
| Parallel verify | A nested `workflow`, `.parallel`, structured output, `artifact.write`, `feed.post` | [Verify in parallel](software-factory.md) |
| Human gate and deliver | `run.ask.approval`, a later step that pushes | [Approve and deliver](software-factory.md) |
| Revision loop | Task status, metadata, `observe(run)`, `run.get` | [Close the loop](software-factory.md) |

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

### Where to grow it

The factory is a starting point. Add a [docs drift
watcher](https://francois-esquire.github.io/foundry/marbles/use-cases/docs-drift) or a [release
patrol](https://francois-esquire.github.io/foundry/marbles/use-cases/release-patrol) that tags its tasks `factory`.
Run [evaluations](evaluation.md) before changing the
builder's or reviewer's prompts and skills. Keep separate records for an
issue, a review, and an evaluation trial, and link them by task id, commit,
and artifact version.

Start with [taking work in](software-factory.md).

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

<include>/_shared/marbles/use-cases/software-factory/_factory/work.ts</include>

### The intake step, the line, and the dispatcher

Save this as `.foundry/marbles/factory.ts`:

<include>/_shared/marbles/use-cases/software-factory/factory.ts</include>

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

Next: [Plan and build](software-factory.md).

## Plan and build

The build stage gives each task its own branch, `factory/<task id>`, and
works in a throwaway worktree so your checkout is never touched. An agent
plans against the task's criteria, implements, and commits. The stage
returns the commit, and `factory-change` hands it to verification.

Save this as `.foundry/marbles/_factory/build.ts`:

<include>/_shared/marbles/use-cases/software-factory/_factory/build.ts</include>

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
  task by the [revision loop](software-factory.md).
- **Returns the commit.** The step's result is the commit SHA, plain JSON
  that the next stage can check out. It enqueues nothing. In
  `factory-change` it is the `commit` child of `factory-verify`, so its
  result becomes verification's input in the same run.

The step has a 30-minute timeout and no `retry`. A retry would run the
whole body again with a fresh agent turn, starting from whatever the
failed attempt had already committed on the branch. A failed build fails the run
instead, and the [revision loop](software-factory.md)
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

Next: [Verify in parallel](software-factory.md).

## Verify in parallel

Verification checks the exact commit the build produced. Tests and review
run at the same time, each in its own worktree at that commit. A verdict
step reads both, saves the evidence as an artifact, and either
enqueues delivery or sends the task back.

Save this as `.foundry/marbles/_factory/verify.ts`:

<include>/_shared/marbles/use-cases/software-factory/_factory/verify.ts</include>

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

Next: [Approve and deliver](software-factory.md).

## Approve and deliver

Nothing leaves your machine until a person approves. Delivery is a
two-step workflow: the first step asks, the second pushes the approved
commit and opens or updates its pull request.

Save this as `.foundry/marbles/_factory/deliver.ts`:

<include>/_shared/marbles/use-cases/software-factory/_factory/deliver.ts</include>

### Answer the approval

When verification passes, `factory-deliver` starts and parks on
`run.ask.approval`. Open `marbles`, press `Shift+F` for the Feed, and read the
request. It names the branch, the commit, and the artifact version holding
the test output and review. The verification report sits beside it in the
Feed. Choose approve or decline, with an optional note.

The parked run waits as long as it needs to. Quitting the dashboard,
`marbles stop`, or a crash leaves it parked, and the next dashboard shows it
again.

### Why two steps

When the answer arrives, the approval step's body runs again from the top
and reads the recorded answer. Anything before `run.ask.approval` in that body
runs twice. Keeping the push in a later step means it runs once, after the
answer, and never on replay. [Approvals](../operations.md)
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

Next: [Close the loop](software-factory.md).

## Close the loop

A factory that only moves forward stalls on the first blocker. The revision
loop sends findings back to the builder, keeps the reviewer's conversation
across attempts, and hands the task to a person when the loop stops making
progress.

Save this as `.foundry/marbles/_factory/revise.ts`:

<include>/_shared/marbles/use-cases/software-factory/_factory/revise.ts</include>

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
