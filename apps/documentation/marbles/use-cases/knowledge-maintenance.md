---
title: Knowledge maintenance
description: Find docs made untrue by code, dead links, and stale commands, capture lessons from finished work, and ship each fix as an approved, checked PR.
---

## The problem

Documentation goes wrong in three quiet ways. Code changes and the README
still describes the old flag. A link that worked last spring now returns 404,
and a documented command was renamed two releases ago. And the decision your
team made while fixing last week's bug lives only in a closed pull request, so
the next person makes the same mistake.

The [Docs drift](/marbles/use-cases/docs-drift) recipe covers the first. It
posts a report, and then someone still has to write the fix, check it, and
remember which reports they already dismissed.

## The outcome

Once this runs:

- a source change starts an audit that lists each documented statement it
  made untrue;
- every Monday, code checks every link in your docs and every `marbles` and
  `gh` subcommand in their shell examples;
- when a [Software Factory](/marbles/use-cases/software-factory) task
  completes, an agent decides whether it settled a decision or exposed a
  gotcha worth writing down;
- each finding becomes one task tagged `knowledge`, unless an open,
  in-progress, or rejected task already covers it;
- an editor agent fixes each task in its own worktree, your docs check must
  exit 0, and a person approves the exact commit before anything is pushed;
- a rejected proposal stays rejected: the same finding is not proposed again.

## Primitives used

| Primitive | Its job here |
| --- | --- |
| [`monitor`](/marbles/core/triggers/monitors) | Polls source files and queues a drift audit for each set of changes. |
| [`schedule`](/marbles/core/triggers/schedules) | Runs the link and command check every Monday. |
| [`observe`](/marbles/primitives#observe) | Queues a capture when factory work completes, dispatches ready proposals, and flags failed runs. |
| [`agent`](/marbles/core/agents) | Auditor and curator (read-only, structured output) and editor (in a worktree). |
| [`tasks`](/marbles/core/tasks) | One task per finding; metadata holds its fingerprint, rejection, and pull request. |
| [`run.exec`](/marbles/primitives#run) | Reads the diff, lists each CLI's subcommands, checks pull request state, and pushes the approved commit. |
| [`durable`](/marbles/core/runtime/durability#durable) | Keeps each link probe, so a retry does not fetch again. |
| [`worktree`](/marbles/core/environments/workspaces#git-worktrees-worktree) | Gives the editor its own checkout. |
| [`artifact`](/marbles/core/artifacts) and [`feed`](/marbles/core/runtime/feed) | Record each batch of findings and show what is new. |
| [`run.ask.approval`](/marbles/core/runtime/approvals) | Gates each push on a person who has seen the diff. |
| [`run.enqueue`](/marbles/core/workflows#enqueue-once-per-key) with a key | Launches each audit, capture, and proposal once. |

## How it is composed

```text
monitor (src/**)     ─▶ knowledge-drift ──────┐
schedule (Mon 07:00) ─▶ knowledge-references ─┼─▶ record: fingerprint ─▶ task [knowledge]
factory task done    ─▶ knowledge-capture ────┘    (skip if open, active,
                                                     or rejected)
                                                              │ ready
                                                              ▼
       knowledge-propose: edit in worktree ─▶ docs check ─▶ approve ─▶ ship (push, PR)
                                              (exit 0)      (person)  or cancel + record
```

Detection and proposal are separate runs joined by the task list. Detection
can run often and cheaply; a proposal holds an agent for minutes and waits on
a person.

### Recording findings

Save this as `.foundry/marbles/_knowledge/record.ts`. The leading underscore
keeps it out of discovery; the other modules import it.

```ts
import { createHash } from "node:crypto";
import { artifact, feed, run, type Task, tasks } from "@foundry.sh/marbles";

export interface Finding {
  readonly doc: string;
  readonly evidence: string;
  readonly fix: string;
  readonly kind: "capture" | "command" | "drift" | "link";
  readonly problem: string;
}

const report = artifact({
  name: "Knowledge findings",
  type: "application/json",
});

async function stillCovers(task: Task): Promise<boolean> {
  if (task.status !== "completed") {
    return true;
  }
  const url = task.metadata.pullRequest;
  if (typeof url !== "string") {
    return false;
  }
  const state = await run.exec(
    ["gh", "pr", "view", url, "--json", "state", "--jq", ".state"],
    { throwOnError: false }
  );
  return state.stdout.trim() === "OPEN";
}

export async function record(source: string, found: readonly Finding[]) {
  let recorded = 0;
  for (const item of found) {
    const key = createHash("sha256")
      .update(`${item.kind}\n${item.doc}\n${item.problem}`)
      .digest("hex")
      .slice(0, 16);
    const seen = await tasks.list({
      metadata: { finding: key },
      tags: { all: ["knowledge"] },
    });
    const covered = await Promise.all(seen.items.map(stillCovers));
    if (covered.includes(true)) {
      continue;
    }
    await tasks.create({
      description: `${item.problem}\n\nFix: ${item.fix}\n\nEvidence: ${item.evidence}`,
      metadata: { doc: item.doc, finding: key, kind: item.kind },
      tags: ["knowledge"],
      title: `${item.doc}: ${item.problem}`.slice(0, 120),
    });
    recorded += 1;
  }
  if (found.length > 0) {
    const version = await report.write({
      "findings.json": JSON.stringify(found, null, 2),
    });
    await feed.post({
      artifact: version,
      caption: `${recorded} new; ${found.length - recorded} already covered or rejected.`,
      title: `${source}: ${found.length} findings`,
    });
  }
  return { found: found.length, recorded };
}
```

`record` is where findings dedupe. It fingerprints each finding by kind,
document, and problem, and looks for `knowledge` tasks with that fingerprint
in their metadata. A finding is skipped while any of them still covers it:

- an open or in-progress task means someone is on it;
- a cancelled task means a person rejected it;
- a completed task whose pull request is still open means the fix is waiting
  for review.

A completed task whose pull request merged or closed lets the finding return,
because a link that broke, was fixed, and broke again is new work. Detection
reads your checkout, so pull after you merge or the next run reports the old
text again.

Fingerprints are exact for links and commands, which code produces. For drift
and capture, the agent quotes the stale statement as written, so the same
statement gives the same fingerprint across runs. A finding the model words
differently each time can still slip through; you see it as a near-duplicate
task and cancel it.

### Detection

Save this as `.foundry/marbles/_knowledge/findings.ts`:

```ts
import {
  agent,
  durable,
  run,
  step,
  tasks,
  workspace,
} from "@foundry.sh/marbles";
import { z } from "zod";
import { type Finding, record } from "./record";

const DOC = /^(README|AGENTS|CLAUDE)\.md$|^docs\/.+\.mdx?$/;
const LINK = /\]\((https?:\/\/[^)\s]+)\)/g;
const SHELL = /`{3}(?:sh|bash|shell)\n([\s\S]*?)`{3}/g;
const COMMAND = /^\s*(?:\$\s*)?(marbles|gh) ([a-z][\w-]*)/gm;
const CLIS = { gh: ["gh", "help"], marbles: ["marbles", "help"] } as const;
const finding = z.object({
  doc: z.string(),
  fix: z.string(),
  problem: z.string(),
});

const auditor = agent({
  name: "knowledge-auditor",
  prompt:
    "Compare the changed source with README.md, AGENTS.md, and docs/. For each documented statement the change made untrue, give the document path, the statement quoted exactly as written, and a one-line fix. Do not edit files.",
});

export const drift = step("knowledge-drift")
  .input(z.object({ paths: z.array(z.string()).min(1) }))
  .config({ profile: "read-only", timeout: "10m" })
  .do(async ({ paths }) => {
    const diff = await run.exec(["git", "diff", "HEAD", "--", ...paths], {
      throwOnError: false,
    });
    const reply = await auditor.generate(
      `Changed:\n${paths.map((path) => `- ${path}`).join("\n")}\n\nDiff:\n${diff.stdout.slice(0, 12_000)}`,
      { output: z.object({ stale: z.array(finding) }) }
    );
    const evidence = `Source change: ${paths.join(", ")}`;
    const kind = "drift" as const;
    return record(
      "Docs drift",
      reply.output.stale.map((item) => ({ ...item, evidence, kind }))
    );
  });

async function probe(url: string): Promise<number> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    return response.status;
  } catch {
    return 0;
  }
}

export const references = step("knowledge-references")
  .config({ retry: { maxAttempts: 2 }, timeout: "30m" })
  .do(async () => {
    const links = new Map<string, string>();
    const commands = new Map<string, { cli: keyof typeof CLIS; doc: string }>();
    for (const file of await workspace.files()) {
      const text = DOC.test(file.path)
        ? ((await workspace.readText(file.path)) ?? "")
        : "";
      for (const [, url] of text.matchAll(LINK)) {
        if (url && !links.has(url)) {
          links.set(url, file.path);
        }
      }
      for (const [, block = ""] of text.matchAll(SHELL)) {
        for (const [, cli, sub] of block.matchAll(COMMAND)) {
          if ((cli === "gh" || cli === "marbles") && sub) {
            commands.set(`${cli} ${sub}`, { cli, doc: file.path });
          }
        }
      }
    }
    const found: Finding[] = [];
    for (const [url, doc] of links) {
      const status = await durable(`knowledge-link:${url}`, () => probe(url), [
        run.id,
        url,
      ]);
      if (status === 0 || status >= 400) {
        const evidence = `GET ${url} returned ${status || "no response"}.`;
        const problem = `Broken link ${url}`;
        found.push({
          doc,
          evidence,
          fix: "Update or remove the link.",
          kind: "link",
          problem,
        });
      }
    }
    const listings = new Map<string, string>();
    for (const [cli, argv] of Object.entries(CLIS)) {
      listings.set(cli, (await run.exec(argv)).stdout);
    }
    for (const [command, { cli, doc }] of commands) {
      const sub = command.split(" ")[1] ?? "";
      const listed = (listings.get(cli) ?? "").split(/\W+/).includes(sub);
      if (!listed) {
        const evidence = `"${cli} help" does not list "${sub}".`;
        const problem = `Stale command "${command}"`;
        found.push({
          doc,
          evidence,
          fix: "Use the current command.",
          kind: "command",
          problem,
        });
      }
    }
    return record("Reference check", found);
  });

const curator = agent({
  name: "knowledge-curator",
  prompt:
    "Read the finished task and this repository's documentation. Decide whether the work settled a decision or exposed a gotcha that the next person needs and the docs do not already say. If it did, name the document, say in one sentence what is missing, and give the change. Do not edit files.",
});

export const capture = step("knowledge-capture")
  .input(z.object({ task: z.string() }))
  .config({ profile: "read-only", timeout: "10m" })
  .do(async ({ task: id }) => {
    const task = await tasks.get(id);
    if (!task) {
      return { found: 0, recorded: 0 };
    }
    const reply = await curator.generate(
      `# ${task.title}\n\n${task.description ?? ""}\n\n## What the work recorded\n\n${JSON.stringify(task.metadata, null, 2)}`,
      { output: finding.extend({ needed: z.boolean() }) }
    );
    const { needed, ...item } = reply.output;
    const kind = "capture" as const;
    const lessons = needed ? [{ ...item, evidence: `Task ${id}`, kind }] : [];
    return record("Knowledge capture", lessons);
  });
```

The reference check never runs a string it found in a document. It reads
shell blocks for lines that start with `marbles` or `gh`, takes the next word
as the subcommand, and checks that word against the output of `marbles help`
and `gh help`, the two fixed commands in `CLIS`. A renamed or removed
subcommand is missing from that output. A subcommand whose flags changed, or
whose name still appears somewhere else in the help text, is not caught.

Each link probe is stored with `durable` under this run's id. A stored result
belongs to the step's name, not to one run, so without `run.id` next week's
check would reuse this week's statuses. With it, a retry skips the links
already checked and every new run checks them all again.

### Proposals

Save this as `.foundry/marbles/_knowledge/propose.ts`:

```ts
import {
  agent,
  bail,
  run,
  step,
  tasks,
  type WorktreeHandle,
  workflow,
  worktree,
} from "@foundry.sh/marbles";
import { z } from "zod";

const DOCS = /^(README|AGENTS|CLAUDE)\.md$|^docs\//;
const INSTALL = ["bun", "install", "--frozen-lockfile"];
const DOCS_CHECK = ["bun", "run", "docs:build"];
const proposal = z.object({ task: z.string() });
const candidate = proposal.extend({
  branch: z.string(),
  commit: z.string(),
  diff: z.string(),
});

const editor = agent({
  name: "knowledge-editor",
  prompt:
    "Make the documentation change the task describes, and nothing else. Edit only README.md, AGENTS.md, CLAUDE.md, and files under docs/. Commit your work. Do not push.",
});

async function outsideDocs(wt: WorktreeHandle, start: string) {
  const changed = await wt.exec(["git", "diff", "--name-only", start]);
  const added = await wt.exec([
    "git",
    "ls-files",
    "--others",
    "--exclude-standard",
  ]);
  return `${changed.stdout}\n${added.stdout}`
    .split("\n")
    .filter((path) => path && !DOCS.test(path));
}

const edit = step("knowledge-edit")
  .input(proposal)
  .config({ timeout: "20m" })
  .do(async ({ task: id }) => {
    const task = await tasks.get(id);
    if (!task) {
      return bail({ reason: "task-missing", task: id });
    }
    const branch = `knowledge/${id}`;
    await using wt = await worktree.create({ branch, reuse: true });
    await wt.exec(INSTALL);
    const start = await wt.git.head();
    const session = await editor.session({ cwd: wt.root });
    await session.generate(`# ${task.title}\n\n${task.description ?? ""}`);
    let failure: string | null = null;
    for (let turn = 0; turn < 3; turn += 1) {
      if (failure !== null) {
        await session.generate(
          `The docs check failed. Fix it and commit.\n\n${failure}`
        );
      }
      const outside = await outsideDocs(wt, start);
      if (outside.length > 0) {
        return bail({ outside, reason: "edited-outside-docs", task: id });
      }
      const check = await wt.exec(DOCS_CHECK, { throwOnError: false });
      failure =
        check.exitCode === 0
          ? null
          : `${check.stdout}${check.stderr}`.slice(-4000);
      if (failure === null) {
        break;
      }
    }
    if (failure !== null) {
      throw new Error("The docs check still fails after three tries.");
    }
    const commit = await wt.git.head();
    if (commit === start || (await wt.git.isDirty())) {
      throw new Error("Expected a new commit and a clean checkout.");
    }
    const diff = await wt.exec(["git", "diff", `${start}..${commit}`]);
    return { branch, commit, diff: diff.stdout.slice(0, 8000), task: id };
  });

const approve = step("knowledge-approve")
  .input(candidate)
  .do(async (input) => {
    const task = await tasks.get(input.task);
    const answer = await run.ask.approval({
      body: `${task?.description ?? ""}\n\nThe docs check passed at ${input.commit}. Approval pushes this commit to ${input.branch} and opens a pull request.\n\n${input.diff.replace(/^/gm, "    ")}`,
      title: `Publish "${task?.title ?? input.task}" at ${input.commit.slice(0, 8)}?`,
    });
    return { ...input, approved: answer.approved, note: answer.note ?? "" };
  });

const ship = step("knowledge-ship")
  .input(candidate.extend({ approved: z.boolean(), note: z.string() }))
  .do(async ({ approved, branch, commit, note, task }) => {
    if (!approved) {
      await tasks.update(task, {
        metadata: { rejected: note || "Declined without a note." },
        status: "cancelled",
      });
      return { shipped: false };
    }
    const head = await run.exec(["git", "rev-parse", `refs/heads/${branch}`]);
    if (head.stdout.trim() !== commit) {
      throw new Error("The branch moved after approval.");
    }
    await run.exec(["git", "push", "origin", `${commit}:refs/heads/${branch}`]);
    const pr = await run.exec([
      "gh",
      "pr",
      "create",
      "--fill",
      "--head",
      branch,
    ]);
    await tasks.update(task, { metadata: { pullRequest: pr.stdout.trim() } });
    await tasks.complete(task);
    return { pullRequest: pr.stdout.trim(), shipped: true };
  });

export const propose = workflow("knowledge-propose")
  .input(proposal)
  .next(edit)
  .next(approve)
  .next(ship);
```

The editor works only in the `knowledge/<task>` worktree, never in your
checkout. Dependencies are installed before the editor starts, so a failing
install fails the run instead of being handed to the editor as a docs problem.

The docs check decides whether the work is done: `DOCS_CHECK` must exit 0,
and the editor gets two more turns to fix a failure with the check's output in
front of it. Replace `INSTALL` and `DOCS_CHECK` with your own install and docs
build or lint, such as a site build or `markdownlint-cli2`. Before each check
runs, code compares the worktree with where it started; any change outside
the docs, committed or not, returns `bail(...)`, so the check never runs code
the editor wrote. After the check passes, code confirms the editor committed
and left nothing uncommitted.

### The loop

Save this as `.foundry/marbles/knowledge.ts`. It is the only discovered file:
it declares what starts each part.

```ts
import { createHash } from "node:crypto";
import {
  monitor,
  observe,
  run,
  schedule,
  TaskError,
  tasks,
} from "@foundry.sh/marbles";
import { capture, drift, references } from "./_knowledge/findings";
import { propose } from "./_knowledge/propose";

const MAX_ACTIVE = 3;

export const knowledgeDrift = drift;
export const knowledgeReferences = references;
export const knowledgeCapture = capture;
export const knowledgePropose = propose;

export const sourceWatch = monitor("src/**/*.ts")
  .name("knowledge-source")
  .every("10m")
  .do(async ({ files }) => {
    const changed = files
      ? [...files.added, ...files.modified, ...files.removed]
      : [];
    if (changed.length === 0) {
      return;
    }
    const key = createHash("sha256")
      .update(
        changed
          .map((file) => `${file.path}:${file.checksum}`)
          .sort()
          .join("\n")
      )
      .digest("hex")
      .slice(0, 16);
    await run.enqueue(
      drift,
      { paths: changed.map((file) => file.path) },
      { key: `knowledge-drift:${key}` }
    );
  });

export const weeklyReferences = schedule(references).at({
  hour: 7,
  weekday: "mon",
});

export const captureKnowledge = observe(tasks, async (event) => {
  for (const { after, before } of event.data.tasks) {
    const finished =
      after?.status === "completed" && before?.status !== "completed";
    if (finished && after.tags.includes("factory")) {
      await run.enqueue(
        capture,
        { task: after.id },
        { key: `knowledge-capture:${after.id}` }
      );
    }
  }
});

export const dispatchProposals = observe(tasks, async () => {
  const active = await tasks.list({
    status: "active",
    tags: { all: ["knowledge"] },
  });
  const ready = await tasks.ready({ tags: { all: ["knowledge"] } });
  const room = Math.max(0, MAX_ACTIVE - active.items.length);
  for (const task of ready.items.slice(0, room)) {
    await run.enqueue(
      propose,
      { task: task.id },
      { key: `knowledge-propose:${task.id}:${task.revision}` }
    );
    try {
      await tasks.start(task.id, {
        expectedRevision: task.revision,
        requireReady: true,
      });
    } catch (error) {
      if (!(error instanceof TaskError)) {
        throw error;
      }
    }
  }
});

export const knowledgeFailures = observe(
  run,
  async (event) => {
    const view = await run.get(event.data.runId);
    const id = (view?.input as { task?: string } | undefined)?.task;
    const task = id ? await tasks.get(id) : null;
    if (
      view?.name !== "knowledge-propose" ||
      !task ||
      task.tags.includes("needs-owner")
    ) {
      return;
    }
    await tasks.update(task.id, {
      metadata: { failedRun: view.id, failure: view.error ?? "failed" },
      tags: [...task.tags, "needs-owner"],
    });
  },
  { types: ["run.failed"] }
);
```

The capture observer reacts only to a task that just moved to `completed` and
carries the `factory` tag. Knowledge tasks are tagged `knowledge`, so
completing one does not start another capture. Its key is the task id, so a
task completes into at most one capture.

The dispatcher starts at most three proposals at a time. Thirty broken links
should not become thirty editor sessions and thirty approvals at once; the
rest wait as ready tasks until a proposal ships or is declined. It keys each
proposal by task id and revision. Every task change
calls it again, and a ready task with the same revision gets back the run it
already has. It then starts the task, so the next call does not see it as
ready. When a person reopens a task, its revision has moved, and the next
proposal is a new run.

## Observing it

- **Feed.** Each detection run that finds something posts an entry like
  `Reference check: 4 findings`, captioned with how many are new and how many
  were already open or rejected. Approvals for proposals appear in the same
  Feed.
- **Artifact.** The **Knowledge findings** artifact keeps every batch as
  `findings.json`, including the ones `record` skipped, with the evidence for
  each: the source paths, the HTTP status, or the command's exit code and
  stderr.
- **Tasks.** `marbles tasks list` shows the backlog. A task's metadata holds
  its fingerprint, its kind, and later its pull request, rejection note, or
  failed run.
- **Dashboard.** `marbles` shows each run step by step. `knowledge-source`
  shows its last poll and any handler failure on its trigger row.
- **CLI and code.** `marbles list` shows the monitor, the schedule, the three
  observers, and the four runnable definitions. `run.list({ name:
  "knowledge-propose" })` returns recent proposals with their status.

## Where people decide

Detection writes tasks and reports, and touches no files. The one place
anything leaves your machine is `knowledge-approve`:

- **Title:** `Publish "<task title>" at <commit>?`
- **Body:** the finding with its evidence, the statement that the docs check
  passed at that commit, the branch it will push to, and the diff.

Open `marbles`, press `Shift+F`, read the diff, and answer.

- **Approved.** `knowledge-ship` checks that the branch still points at the
  approved commit, pushes that commit, opens a pull request, stores its URL,
  and completes the task. Merging stays with you.
- **Declined.** `knowledge-ship` cancels the task and stores your note as
  `rejected`. Because `record` skips cancelled fingerprints, the same finding
  is not proposed again. To change your mind, reopen the task.

The push is in a later step than the question, so it runs once, after the
answer. See [Approvals](/marbles/core/runtime/approvals).

## Failure and recovery

- **Flaky links.** `knowledge-references` retries once. Links already probed
  in this run come back from `durable` without another request.
- **A failing docs check.** The editor gets two more turns with the check's
  output. If the check still fails, the run fails and `knowledgeFailures`
  tags the task `needs-owner` with the run id and error.
- **Edits outside the docs.** `bail(...)` fails the run at once, without
  retrying. The task gets `needs-owner`.
- **Duplicates.** Monitor launches are keyed by the changed files' checksums,
  captures by task id, and proposals by task id and revision. Findings dedupe
  on their fingerprint in task metadata.
- **Waiting on a person.** A suspended approval survives `marbles stop`,
  restarts, and crashes, and releases its pool slot while it waits.
- **When it stops.** A failed proposal leaves its task active with
  `needs-owner`, and it keeps one of the three proposal slots until you act.
  Open the failed run in `marbles`, read the error, and fix the cause: an
  install or docs check that fails on `main` too, a missing `gh` login, or a
  task too vague to edit from. Then edit the task's description if needed,
  remove `needs-owner`, and set it back to `open`; the dispatcher queues a new
  proposal for the new revision. Or cancel the task with a note, and its
  finding stays quiet.

What this does not catch: a statement that is wrong but was never touched by a
change, a link that returns 200 with the wrong content, and a command that
still exists but whose flags changed. Links behind a login or a bot
wall can report `403` while working fine in a browser; cancel those tasks with
a note and they stay quiet.

## Run and adapt it

You need:

- An authenticated agent CLI for the auditor, curator, and editor.
- An authenticated [GitHub CLI](https://cli.github.com/) and an `origin`
  remote.
- A docs build or lint command for `DOCS_CHECK` that exits 0 on `main`.
- `zod` and `ai` installed in the project.

Run each part once by hand:

```sh
marbles list
marbles trigger knowledge-references
marbles trigger knowledge-source
marbles trigger knowledge-capture --input '{"task":"<finished factory task id>"}'
```

The first `knowledge-source` poll treats every matching file as added. Then
keep it running with `marbles start`; ready `knowledge` tasks start proposals
on their own.

Ways to adapt it:

- **Check more programs.** Add an entry to `CLIS` with the fixed command that
  lists its subcommands, and add its name to `COMMAND` and the `cli` check.
  Keep it a fixed list, never a pattern that matches any word.
- **Watch instructions too.** Add a monitor on `**/{AGENTS,CLAUDE}.md` that
  queues `knowledge-drift`, as the [Docs drift](/marbles/use-cases/docs-drift)
  recipe suggests.
- **Capture from more work.** Change the `factory` tag check in
  `captureKnowledge`, or observe `run` and capture after a named workflow
  completes.
- **Review before the person does.** Add a read-only reviewer step between
  `knowledge-edit` and `knowledge-approve`, the way the
  [Software Factory](/marbles/use-cases/software-factory/verify) verifies in
  parallel.
- **Contain the editor.** Run the editor's session in a
  [sandbox](/marbles/core/environments/sandboxes) when your docs build runs
  untrusted plugins.

Related: [Research pipelines](/marbles/use-cases/research-pipeline) publishes
briefs into `docs/research/` that this loop then keeps true.
