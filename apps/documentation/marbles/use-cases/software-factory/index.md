---
title: Marbles Software Factory
description: Build a human-supervised software factory in Marbles that carries tasks from intake through worktrees, verification, and PR approvals.
sidebar:
  label: The factory floor
date: 2026-11-12
lastModified: 2027-01-01
---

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

## The stages

| Stage | Marbles | Page |
| --- | --- | --- |
| Intake | `tasks.create`, `observe(tasks)`, `run.enqueue` with a key | [Take work in](/marbles/use-cases/software-factory/intake) |
| Plan and build | `worktree.create`, an agent session | [Plan and build](/marbles/use-cases/software-factory/build) |
| Parallel verify | A nested `workflow`, `.parallel`, structured output, `artifact.write`, `feed.post` | [Verify in parallel](/marbles/use-cases/software-factory/verify) |
| Human gate and deliver | `run.ask.approval`, a later step that pushes | [Approve and deliver](/marbles/use-cases/software-factory/deliver) |
| Revision loop | Task status, metadata, `observe(run)`, `run.get` | [Close the loop](/marbles/use-cases/software-factory/revise) |

The task is the work record. Its description holds the request and
acceptance criteria. Its metadata holds what the stages learned: attempts,
the last findings, the reviewer's session reference, and the pull request.
Each run carries the task id as input, so any run can be traced back to its
task with `run.get(id)`.

## The files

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

## Before you start

Complete [Make it automatic](/marbles/get-started/outer-loop). The factory
needs:

- A Git repository with at least one commit and an `origin` remote.
- An authenticated [GitHub CLI](https://cli.github.com/) (`gh auth status`).
- An authenticated agent CLI: Claude Code, Codex, or Pi, with its
  [provider adapter](/marbles/get-started/installation#install-a-provider-adapter) installed alongside Marbles.
- Bun and a `bun test` suite. Change the commands in `verify.ts` for
  another toolchain.
- `zod` installed in the project for step and structured-output schemas.

Work in a test repository. The builder and the verification commands run
before you approve delivery. A worktree gives the builder a separate checkout
with shared Git metadata. For untrusted issues or code,
[sandbox the agent sessions and test commands](/marbles/concepts/security)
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
[Concurrency pools](/marbles/core/configuration#concurrency-pools).

## Watch it, decide, recover

- **Observe.** Each task shows its status, attempts, last findings, and pull
  request in the dashboard. Every verification writes the **Factory
  verification** artifact and posts a Feed entry naming the task and commit.
  `run.get(id)` traces any run back to its task through its input.
- **Decide.** A person makes two decisions: what goes into the backlog, and
  whether a verified commit ships. The [delivery
  approval](/marbles/use-cases/software-factory/deliver) names the branch, the
  commit, and the evidence version, and the ship step refuses to push if the
  branch moved after approval. Declining sends the task back with your note.
- **Recover.** Failed verification sends the task back with its findings, up
  to three attempts; after that it is tagged `needs-owner` for a person. A run
  that fails or is cancelled is flagged the same way by `factory-failures`.
  Keys on `run.enqueue` mean a retried observer never starts the same attempt
  or delivery twice, and a pending approval survives restarts. See
  [Close the loop](/marbles/use-cases/software-factory/revise).

## Compared with the Field Notes ranch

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

## Where to grow it

The factory is a starting point. Add a [docs drift
watcher](/marbles/use-cases/docs-drift) or a [release
patrol](/marbles/use-cases/release-patrol) that tags its tasks `factory`.
Run [evaluations](/marbles/use-cases/evaluations) before changing the
builder's or reviewer's prompts and skills. Keep separate records for an
issue, a review, and an evaluation trial, and link them by task id, commit,
and artifact version.

Start with [taking work in](/marbles/use-cases/software-factory/intake).
