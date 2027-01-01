---
title: "Software Factory: Approve & Deliver"
description: Gate software factory delivery on run.ask.approval in the Feed, then push the verified commit and open or update its pull request.
sidebar:
  label: Approve and deliver
date: 2026-11-24
lastModified: 2027-01-01
---

Nothing leaves your machine until a person approves. Delivery is a
two-step workflow: the first step asks, the second pushes the approved
commit and opens or updates its pull request.

Save this as `.foundry/marbles/_factory/deliver.ts`:

<include>/_shared/marbles/use-cases/software-factory/_factory/deliver.ts</include>

## Answer the approval

When verification passes, `factory-deliver` starts and parks on
`run.ask.approval`. Open `marbles`, press `Shift+F` for Activity, and read the
request. It names the branch, the commit, and the artifact version holding
the test output and review. The verification report sits beside it in
Activity. Choose approve or decline, with an optional note.

The parked run waits as long as it needs to. Quitting the dashboard,
`marbles stop`, or a crash leaves it parked, and the next dashboard shows it
again.

## Why two steps

When the answer arrives, the approval step's body runs again from the top
and reads the recorded answer. Anything before `run.ask.approval` in that body
runs twice. Keeping the push in a later step means it runs once, after the
answer, and never on replay. [Approvals](/marbles/core/runtime/approvals)
explains the rule.

`factory-ship` stops if the local branch has moved since approval. It pushes
the approved commit ID directly to the remote branch, so a later local edit
can't change what ships. Git rejects a non-fast-forward update.

## On approval and decline

- **Approved.** The step pushes the branch, reuses an open pull request for
  it or creates one, stores the URL on the task, and completes the task.
- **Declined.** `sendBack` records the note as findings and reopens the
  task, so the builder addresses the note on its next attempt.

Merging stays with you and your repository's review rules.

Next: [Close the loop](/marbles/use-cases/software-factory/revise).
