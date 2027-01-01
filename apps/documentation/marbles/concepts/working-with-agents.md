---
title: Working with Agents in Marbles
description: Follow a coding agent in the Marbles Feed, steer a running session, and use approval gates when a step needs a human decision.
sidebar:
  label: Working with agents
date: 2026-12-04
lastModified: 2027-01-01
---

Most teams working with coding agents end up stuck between two bad habits.
Either you sit in front of a terminal clicking "Allow" forty times while the
agent edits files, or you disable every prompt and hope nothing goes sideways
while you grab coffee.

Marbles gives you a practical middle ground. Let deterministic steps and
bounded agents do the prep work on their own, surface clean evidence in one
place, and pause only at the decisions that warrant a human check.

## Draw the line where it actually matters

Choose the approval boundary based on reversibility. Local checks, test runs,
and draft reviews are cheap to rerun. Pushing a branch, opening a public pull
request, deploying, or sending external messages are harder to undo.

Put `run.ask.approval` right in front of the irreversible step, and pass the
exact commit SHA and artifact version ID into the prompt body so the reviewer
knows precisely what they are approving:

```ts
import { feed, run, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const approveAndPush = step("approve-and-push")
  .input(
    z.object({
      branch: z.string(),
      commit: z.string(),
      evidenceVersion: z.string(),
      summary: z.string(),
    })
  )
  .do(async ({ branch, commit, evidenceVersion, summary }) => {
    const decision = await run.ask.approval({
      title: `Push ${branch} at ${commit.slice(0, 8)}?`,
      body: `${summary}\n\nVerified in artifact version ${evidenceVersion}.`,
    });
    if (!decision.approved) {
      await feed.post({
        caption: decision.note,
        milestone: true,
        title: `Held ${branch}`,
      });
      return { pushed: false };
    }
    const head = (await run.exec(["git", "rev-parse", branch])).stdout.trim();
    if (head !== commit) {
      throw new Error("Branch moved after approval.");
    }
    await run.exec(["git", "push", "--set-upstream", "origin", branch]);
    return { pushed: true };
  });
```

Marbles does not infer the commit or artifact link for you; passing them
explicitly in `body` (and checking `git rev-parse` before pushing) keeps the
decision tied to verified evidence.

When execution reaches `run.ask.approval`, the run parks on disk, releases its
concurrency pool slot, and posts the prompt in the dashboard Feed. Answer five
minutes later or two days later, and the workflow picks right back up. Use
`run.ask.question` when one branch needs a choice or short answer without
blocking sibling branches in parallel.

## Review evidence, not raw logs

Scrolling through 800 lines of agent tool calls is a slow way to review work.
Pair [`artifact`](/marbles/core/artifacts) with [`feed`](/marbles/core/runtime/feed)
so automated runs leave behind both a short Feed summary (`feed.post`) and
the backing files (test logs, diffs, JSON findings) under a versioned artifact
ID.

## Step in when you want to

Automation does not lock you out once a run starts. From the live run inspector
in `marbles`:

- Press `s` to **steer** an active agent turn or send input to a running
  command without killing the workflow.
- Press `p` to **pause** a step, inspect its work, and resume with extra
  guidance.
- Press `k` to **cancel** a run and abort its active agent session or commands.

## Carry conversations across runs

A review often takes more than one round. Save `session.ref` in task metadata
or step output and pass `{ session: ref }` the next time the reviewer runs. The
agent keeps its earlier findings and checks whether the new commit addressed
them, inside a fresh tracked run.

See [Approvals and questions](/marbles/core/runtime/approvals) and
[Sessions](/marbles/core/agents/sessions) for the exact APIs.

Next: [Budgets and routing](/marbles/concepts/budgets-and-routing).
