# Recipe: Skill Evolution

> Generated for offline use from `apps/documentation/marbles/use-cases/skill-evolution.md`. Do not edit this copy; edit the documentation and run `bun run --cwd apps/marbles knowledge:sync`.

## The problem

Your triage skill misses a class of issues. The regression task has been
open for a week. You could ask an agent to "fix the skill", but then you
have an edited file, no evidence that it helps, and no record of what it
replaced. If the agent edits the active skill directly, every session that
loads it is now running an untested change.

Letting agents rewrite their own instructions without a gate is how a
working setup drifts into one nobody understands.

## The outcome

Once this runs:

- Failure cases come from the evaluation suite and the open
  `eval-regression` task, not from someone's memory.
- An improver agent edits a copy of the skill on its own branch, in a
  worktree. The active skill in your checkout never changes during the run.
- Each candidate is scored against the regression suite and against
  held-out cases the improver is not shown, including cases where the skill
  should not apply.
- A candidate reaches a person only if it meets explicit numeric criteria.
- The person sees the diff, both score tables, and the candidate's content
  digest. Approval pushes that exact commit and opens a pull request.
- Every approved change is recorded with its digest and the previous
  version, so a rollback has a known target.
- Unsuccessful runs end after three attempts or a model-turn cap, with a
  `needs-owner` task.

There is no uncontrolled self-modification here. Agents propose and test.
A person adopts.

## Primitives used

| Primitive | Its job here |
| --- | --- |
| [`workflow`](https://francois-esquire.github.io/foundry/marbles/core/workflows) | The bounded attempt loop. |
| [`step`](https://francois-esquire.github.io/foundry/marbles/core/workflows/steps) | Propose, approve, and adopt, each its own durable frame. |
| [`worktree`](https://francois-esquire.github.io/foundry/marbles/core/environments/workspaces) | The only place the improver can edit. |
| [`agent`](https://francois-esquire.github.io/foundry/marbles/core/agents) | The improver; the scored subject and judge come from the shared scoring step. |
| [`run.invoke`](https://francois-esquire.github.io/foundry/marbles/core/workflows#run-enqueue-or-nest) | Reuses `triage-eval-score` from the [evaluation pipeline](evaluation.md). |
| [`run.exec`](https://francois-esquire.github.io/foundry/marbles/core/runtime/execution) | Reads the candidate's bytes from its commit, diffs, pushes, and opens the pull request. |
| [`run.ask.approval`](../operations.md#approvals--questions) | The single adoption gate. |
| [`artifact`](https://francois-esquire.github.io/foundry/marbles/core/artifacts) | `triage-skill-versions` records each approved skill and the one it replaced. |
| [`tasks`](https://francois-esquire.github.io/foundry/marbles/core/tasks) | Supplies regression notes; receives the `needs-owner` handoff. |
| [`durable`](../operations.md#durable--bail) | Pins the active skill text and the starting turn count, and files the handoff once per run. |
| [`feed`](https://francois-esquire.github.io/foundry/marbles/core/runtime/feed) | Posts the outcome of every run. |
| [`skills`](https://francois-esquire.github.io/foundry/marbles/core/agents/prompts-and-skills) | The candidate is scored as an inline skill manifest, not loaded from disk. |

## How it is composed

```text
skill-evolution
  ├─ score the active skill: regression + held-out   (triage-eval-score)
  ├─ no failing regression case? stop
  ├─ collect failures: failed regression cases + eval-regression task notes
  └─ up to 3 attempts, while attempt turns < 80
        ├─ propose   worktree on skill-evolution/<run>/<n>, improver commits
        │            only skills/triage/SKILL.md, or the attempt is discarded
        ├─ score     candidate bytes from `git show <commit>:SKILL.md`,
        │            regression + held-out
        └─ criteria  met?  ── no ──▶ record why, next attempt
                      │
                      yes
                      ▼
              approve (diff, scores, digest)  ──▶  adopt: re-check commit and
                                                   digest, push, open PR,
                                                   record version
  └─ attempts or turns exhausted ──▶ needs-owner task
```

This builds on the [evaluation pipeline](evaluation.md).
You need its suite, its held-out directory, and its scoring step at
`.foundry/marbles/_evals/score.ts`.

### Propose, approve, adopt

Save `.foundry/marbles/_skills/candidate.ts`:

```ts
import {
  agent,
  artifact,
  feed,
  run,
  step,
  worktree,
} from "@foundry.sh/marbles";
import { z } from "zod";
import { digest } from "../_evals/score";

export const skillPath = "skills/triage/SKILL.md";
const versions = artifact({
  name: "triage-skill-versions",
  type: "text/markdown",
});

const improver = agent({
  name: "triage-skill-improver",
  prompt: `Improve the triage skill in ${skillPath}. Edit only that file. Make the smallest change that fixes the listed failures without copying their wording into the skill. Do not open files under evals/. Commit once with a message naming the failures you addressed. Do not push.`,
});

export const propose = step("skill-evolution-propose")
  .input(z.object({ attempt: z.number().int(), brief: z.string() }))
  .config({ timeout: "20m" })
  .do(async ({ attempt, brief }) => {
    const branch = `skill-evolution/${run.id ?? "local"}/${attempt}`;
    await using wt = await worktree.create({ branch });
    const base = await wt.git.head();
    const session = await improver.session({ cwd: wt.root });
    await session.generate(brief);
    const commit = await wt.git.head();
    if (commit === base || (await wt.git.isDirty())) {
      return { base, branch, commit: null, reason: "no clean commit" };
    }
    const changed = (
      await wt.exec(["git", "diff", "--name-only", base, commit])
    ).stdout
      .split("\n")
      .filter(Boolean);
    if (changed.some((path) => path !== skillPath)) {
      return {
        base,
        branch,
        commit: null,
        reason: `edited ${changed.join(", ")}`,
      };
    }
    return { base, branch, commit, reason: "" };
  });

export const candidate = z.object({
  base: z.string(),
  branch: z.string(),
  commit: z.string(),
  diff: z.string(),
  digest: z.string(),
  report: z.string(),
});

export const approveSkill = step("skill-evolution-approve")
  .input(candidate)
  .do(async ({ branch, commit, diff, digest: candidateDigest, report }) => {
    const answer = await run.ask.approval({
      body: [
        report,
        `Candidate digest ${candidateDigest}, commit ${commit} on ${branch}.`,
        "Approval pushes this commit and opens a pull request. The active skill changes only when that pull request merges.",
        diff,
      ].join("\n\n"),
      title: `Adopt triage skill ${candidateDigest.slice(0, 12)}?`,
    });
    return { approved: answer.approved, note: answer.note ?? "" };
  });

export const adoptSkill = step("skill-evolution-adopt")
  .input(candidate.extend({ approved: z.boolean(), note: z.string() }))
  .do(
    async ({
      approved,
      base,
      branch,
      commit,
      digest: approvedDigest,
      note,
    }) => {
      if (!approved) {
        await feed.post({
          caption: note,
          title: `Triage skill candidate on ${branch} declined`,
        });
        return { adopted: false };
      }
      const head = (
        await run.exec(["git", "rev-parse", `refs/heads/${branch}`])
      ).stdout.trim();
      const text = (await run.exec(["git", "show", `${commit}:${skillPath}`]))
        .stdout;
      if (head !== commit || digest(text) !== approvedDigest) {
        throw new Error("The candidate changed after approval.");
      }
      const previous = await versions.latest();
      const replaced = (await run.exec(["git", "show", `${base}:${skillPath}`]))
        .stdout;
      await run.exec([
        "git",
        "push",
        "origin",
        `${commit}:refs/heads/${branch}`,
      ]);
      const pullRequest = (
        await run.exec([
          "gh",
          "pr",
          "create",
          "--head",
          branch,
          "--title",
          `Update triage skill (${approvedDigest.slice(0, 12)})`,
          "--body",
          note || `Approved at ${commit}.`,
        ])
      ).stdout.trim();
      const version = await versions.write(
        { "SKILL.md": text, "previous.md": replaced },
        {
          metadata: {
            commit,
            digest: approvedDigest,
            previousDigest: digest(replaced),
            previousVersion: previous?.version.id ?? null,
            pullRequest,
          },
        }
      );
      await feed.post({
        artifact: version,
        caption: pullRequest,
        milestone: true,
        title: "Triage skill change approved",
      });
      return { adopted: true, pullRequest, version: version.id };
    }
  );
```

`propose` is the only step that lets an agent edit anything, and it edits a
worktree on a new branch. The worktree is removed when the step returns; the
branch and its commit stay. An attempt that leaves no commit, leaves
uncommitted changes, or touches any file other than `SKILL.md` is discarded.

`approveSkill` holds only the approval, so a replay after the answer repeats
nothing expensive. `adoptSkill` checks that the branch still points at the
approved commit and that the bytes at that commit still have the approved
digest before it pushes. Both checks protect against someone moving the
branch while the approval waited. The `previous.md` it records is read from
the commit the candidate branch was cut from, not from your checkout, so it is
exactly what the pull request replaces even if your working tree has local
edits.

### Criteria and the failure brief

Save `.foundry/marbles/_skills/criteria.ts`. It turns two score sets into a
list of unmet criteria, renders the score table the reviewer sees, and
builds the improver's failure brief from failing regression cases and open
`eval-regression` tasks. Held-out cases never enter the brief.

```ts
import { tasks, workspace } from "@foundry.sh/marbles";
import type { VariantScore } from "../_evals/score";

const criteria = { heldOutDrop: 0, judgeDrop: 0.2, maxBroken: 0, minFixed: 1 };
const pct = (value: number) => `${Math.round(value * 100)}%`;

export interface Scores {
  heldOut: VariantScore;
  regression: VariantScore;
}

export function unmet(base: Scores, next: Scores): string[] {
  const misses: string[] = [];
  const broken = next.regression.failed.filter((id) =>
    base.regression.passed.includes(id)
  );
  const fixed = next.regression.passed.filter((id) =>
    base.regression.failed.includes(id)
  );
  if (broken.length > criteria.maxBroken) {
    misses.push(`broke ${broken.join(", ")}`);
  }
  if (fixed.length < criteria.minFixed) {
    misses.push("fixed no failing regression case");
  }
  if (base.heldOut.passRate - next.heldOut.passRate > criteria.heldOutDrop) {
    misses.push(
      `held-out exact ${pct(base.heldOut.passRate)} to ${pct(next.heldOut.passRate)}`
    );
  }
  for (const split of ["regression", "heldOut"] as const) {
    if (next[split].restraint < base[split].restraint) {
      misses.push(`${split} restraint dropped`);
    }
    const before = base[split].judgeMean;
    const after = next[split].judgeMean;
    if (
      before !== null &&
      after !== null &&
      before - after > criteria.judgeDrop
    ) {
      misses.push(`${split} judge mean dropped (model-judged)`);
    }
  }
  return misses;
}

export function report(base: Scores, next: Scores): string {
  const row = (name: string, s: Scores) =>
    `| ${name} | ${pct(s.regression.passRate)} | ${pct(s.heldOut.passRate)} | ${pct(Math.min(s.regression.restraint, s.heldOut.restraint))} | ${s.regression.judgeMean?.toFixed(2) ?? "n/a"} |`;
  return [
    "| Skill | Regression | Held-out | Restraint | Judge |",
    "| --- | --- | --- | --- | --- |",
    row("active", base),
    row("candidate", next),
  ].join("\n");
}

export async function failures(base: VariantScore): Promise<string[]> {
  const source = (await workspace.readText("evals/triage/cases.json")) ?? "";
  const { cases } = JSON.parse(source) as {
    cases: { id: string; issue: string; label: string; severity: string }[];
  };
  const listed = cases
    .filter((c) => base.failed.includes(c.id))
    .map((c) => {
      const seen = base.trials
        .filter((t) => t.case === c.id)
        .map((t) =>
          t.output ? `${t.output.label}/${t.output.severity}` : "error"
        );
      return `- ${c.id}: "${c.issue}" expected ${c.label}/${c.severity}, got ${seen.join(", ")}`;
    });
  const { items } = await tasks.list({
    status: "open",
    tags: { all: ["eval-regression"] },
  });
  const notes = items.flatMap((task) => {
    const found = task.metadata.findings;
    return Array.isArray(found)
      ? found.map((f) => `- regression: ${String(f)}`)
      : [];
  });
  return [...listed, ...notes];
}
```

### The loop

Save `.foundry/marbles/skill-evolution.ts`:

```ts
import {
  durable,
  feed,
  run,
  tasks,
  workflow,
  workspace,
} from "@foundry.sh/marbles";
import { z } from "zod";
import { digest, scoreVariant } from "./_evals/score";
import {
  adoptSkill,
  approveSkill,
  propose,
  skillPath,
} from "./_skills/candidate";
import { failures, report, unmet } from "./_skills/criteria";

const subject = { model: "sonnet", provider: "claude-code" } as const;
const caps = { attempts: 3, turns: 80 };

async function handoff(history: string[]) {
  const task = await tasks.create({
    description: history.join("\n"),
    metadata: { attempts: history.length, history },
    tags: ["needs-owner", "skill-evolution"],
    title: "Triage skill change needs an owner",
  });
  await feed.post({
    caption: history.join("\n"),
    title: "Skill evolution stopped without a candidate",
  });
  return task.id;
}

export const skillEvolution = workflow("skill-evolution")
  .input(z.object({ trials: z.number().int().min(1).max(3) }))
  .do(async ({ trials }) => {
    const score = async (skill: string, name: string) => {
      const variant = { ...subject, name, skill };
      return {
        heldOut: await run.invoke(scoreVariant, {
          split: "held-out",
          trials,
          variant,
        }),
        regression: await run.invoke(scoreVariant, {
          split: "regression",
          trials,
          variant,
        }),
      };
    };
    const active = await durable(
      "skill-evolution-active",
      async () => (await workspace.readText(skillPath)) ?? "",
      [run.id]
    );
    const base = await score(active, "active");
    if (base.regression.failed.length === 0) {
      await feed.post({ title: "Triage skill: no failing case to fix" });
      return { adopted: false };
    }
    const found = await durable(
      "skill-evolution-failures",
      () => failures(base.regression),
      [run.id]
    );
    const spent = await durable(
      "skill-evolution-spent",
      () => run.stats.turns,
      [run.id]
    );
    const history: string[] = [];
    for (let attempt = 1; attempt <= caps.attempts; attempt += 1) {
      const used = run.stats.turns - spent;
      if (used >= caps.turns) {
        history.push(
          `stopped before attempt ${attempt}: ${used} model turns used on attempts`
        );
        break;
      }
      const brief = [
        "Failures:",
        ...found,
        "Earlier attempts:",
        ...history,
      ].join("\n");
      const proposal = await run.invoke(propose, { attempt, brief });
      if (!proposal.commit) {
        history.push(`attempt ${attempt} discarded: ${proposal.reason}`);
        continue;
      }
      const text = (
        await run.exec(["git", "show", `${proposal.commit}:${skillPath}`])
      ).stdout;
      const next = await score(text, `candidate-${attempt}`);
      const misses = unmet(base, next);
      if (misses.length > 0) {
        history.push(
          `attempt ${attempt} on ${proposal.branch}: ${misses.join("; ")}`
        );
        continue;
      }
      const diff = (
        await run.exec([
          "git",
          "diff",
          proposal.base,
          proposal.commit,
          "--",
          skillPath,
        ])
      ).stdout;
      const chosen = {
        base: proposal.base,
        branch: proposal.branch,
        commit: proposal.commit,
        diff,
        digest: digest(text),
        report: report(base, next),
      };
      const decision = await run.invoke(approveSkill, chosen);
      return await run.invoke(adoptSkill, { ...chosen, ...decision });
    }
    const task = await durable(
      "skill-evolution-handoff",
      () => handoff(history),
      [run.id]
    );
    return { adopted: false, task };
  });
```

The candidate is scored from `git show <commit>:skills/triage/SKILL.md`, the
bytes in the commit, passed to the scoring step as an inline manifest. The
file in your checkout is never read for a candidate, and never written.

The active skill's text and the starting turn count are each read once, inside
`durable(...)` keyed by `run.id`. The workflow body replays from the top after
the approval suspends it. Without `durable`, a replay would read the skill
again, and if you edited it meanwhile, the baseline would be rescored against
different text. It would also read `run.stats.turns` again and reset the turn
cap.

The improver sees the failing regression cases and, on later attempts, why
earlier attempts were rejected. It never sees held-out cases. A rejection
reason names a held-out drop only as two percentages.

### Promotion criteria

A candidate goes to a person only when all of these hold, compared with the
active skill scored in the same run:

| Criterion | Value |
| --- | --- |
| Regression cases that passed before and fail now | 0 |
| Previously failing regression cases now passing | at least 1 |
| Held-out exact pass rate drop | 0 points |
| Restraint (cases where the skill should not apply), each split | no drop |
| Judge mean drop, each split | at most 0.2 |

The baseline is rescored in each run rather than read from an older
artifact, so both sides use the same provider, model, and day. Judge scores
are a separate criterion and never change an exact result.

A single fixed case at `trials: 1` is weak evidence; a model can pass a case
once by chance. Raise `trials` to 2 or 3 before you trust a one-case fix, and
read the trials in the score step's output, not just the pass rate.

## Observing it

Each run ends in one Feed entry: "no failing case to fix", a declined
candidate with the reviewer's note, an approved change with its pull
request, or a handoff listing every attempt and why it stopped.

Open `marbles` to follow a run. The run tree shows each `triage-eval-score`
frame, each `skill-evolution-propose` frame, and the approval while it waits.
`run.get(id)` returns the same record from code. Every rejected attempt
leaves its branch, `skill-evolution/<run id>/<attempt>`, so you can read
what the improver tried with `git log` and `git diff`.

The `triage-skill-versions` artifact holds one version per approved change.
A version means a person approved the candidate and a pull request was
opened. It does not mean the pull request merged; check `pullRequest` for
that.

- `SKILL.md`: the approved bytes.
- `previous.md`: the skill at the commit the candidate branch was cut from,
  which is what the pull request replaces.
- Metadata: `commit`, `digest`, `previousDigest`, `previousVersion` (the
  artifact version id of the prior approval), and `pullRequest`.

## Where people decide

There is one decision, and it is a person's. `skill-evolution-approve` shows:

- the score table for the active skill and the candidate on both splits,
- the candidate's content digest, commit, and branch,
- the full diff of `SKILL.md`.

Approving pushes that commit and opens a pull request. The skill becomes
active only when the pull request merges, which is a second human step in
your normal review. Declining posts your note and ends the run; the branch
stays for reference, and nothing is pushed.

To roll back an adopted change, revert its commit (the `commit` in the
version's metadata) in a new pull request, or restore `previous.md`. The
`previousVersion` id points at the record before it, so you can walk back
further. Rollback is not automated: it is a change to the active skill and
goes through the same review.

## Failure and recovery

- **Attempt cap.** Three attempts per run. A discarded attempt (no commit,
  dirty checkout, or an edit outside `SKILL.md`) counts.
- **Model-call cap.** The loop records `run.stats.turns` after scoring the
  active skill, in `durable(...)` so a replay keeps the same starting count,
  and before each attempt stops once attempts have used 80 turns since then. `run.stats` counts every session in the run, including
  the scoring child frames. One attempt costs one improver session plus, per
  split, a subject turn and up to one judge turn for each case and trial, so
  size the cap from your suite: with 20 cases, two splits, and `trials: 1`,
  one attempt is up to about 80 turns, so a cap of 80 allows one full
  attempt. Raise it to about 240 to allow all three.
- **Handoff.** When the loop ends without a candidate, it creates one task
  tagged `needs-owner` and `skill-evolution` with every attempt's reason in
  `history`. `durable(...)` keyed by `run.id` keeps a replay from filing it
  twice. Find these with `marbles tasks list --tag needs-owner`.
- **Durable approval.** The approval survives restarts. On replay, the
  recorded active skill text and turn count come back from `durable`, and the
  finished scoring and proposal frames return their recorded results.
- **Moved branch.** If the branch or the bytes no longer match what you
  approved, `skill-evolution-adopt` throws and nothing is pushed. Run the
  workflow again for a fresh candidate.
- **Partial adoption.** If `git push` succeeds and `gh pr create` fails, the
  step fails after the push. Open the pull request by hand for the recorded
  branch; the version record is not written in that case.

When the handoff task lands, read the attempts. Repeated "fixed no failing
regression case" usually means the failures need a code change or a better
case, not a skill change.

## Run and adapt it

You need the [evaluation pipeline](evaluation.md)'s
suite, held-out directory, and scoring module; Claude Code and Codex signed
in (the subject uses one, the judge the other); a Git remote you can push
to; and `gh` signed in.

```sh
marbles trigger skill-evolution --input '{"trials":1}'
```

Answer the approval in `marbles`. Run `marbles start` if you add a trigger.

Ways to adapt it:

- **Start from the regression task.** Observe `tasks` with
  `tags: ["eval-regression"]` and `run.enqueue(skillEvolution, { trials: 1 }, { key })`
  with a key built from the task id and its `resultsVersion`.
- **Stronger isolation.** The improver runs on the host, so it can read any
  path your user can, including the held-out directory, if it ignores its
  instructions. When the held-out set must stay secret, keep it where that
  user cannot read it, such as another machine, and run the held-out
  scoring there through the same `triage-eval-score` step.
- **Several skills.** Test the candidate together with the other skills you
  normally load by adding their manifests to `variantSchema` and the
  subject's `skills`, and include cases from their
  domains so a conflict shows up as a restraint drop.
- **Skills with files.** For a skill with scripts or references, score it
  with `skills.define({ manifest, files })` and digest every file, as
  [Test and improve skills](https://francois-esquire.github.io/foundry/marbles/use-cases/evaluations/skills#capture-the-skill-you-actually-tested)
  describes.
- **Tighter criteria.** Require `minFixed` of 2, or a held-out gain instead of
  no drop, once your suite is large enough for the difference to mean
  something.

Related: [test and improve skills](https://francois-esquire.github.io/foundry/marbles/use-cases/evaluations/skills),
[evaluation pipelines](evaluation.md),
[prompts and skills](https://francois-esquire.github.io/foundry/marbles/core/agents/prompts-and-skills), and the
[software factory](software-factory.md#software-factory), which uses the same
approve-then-push pattern for code.
