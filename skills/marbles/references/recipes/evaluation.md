# Recipe: Evaluation Pipelines

> Generated for offline use from `apps/documentation/marbles/use-cases/evaluations/pipeline.md`. Do not edit this copy; edit the documentation and run `bun run --cwd apps/marbles knowledge:sync`.

## The problem

You compared two models once, picked one, and moved on. Since then the
provider changed its default model, someone edited the triage skill, and a
teammate added three cases to the suite. Nobody knows whether triage still
labels security reports correctly, because the comparison was a one-off
script whose output lives in a terminal scrollback.

A score you cannot reproduce is not a baseline. A model judge that grades
everything, including what a string comparison could check, hides real
failures behind its own variance.

## The outcome

Once this runs, every night:

- The same versioned case suite runs against each subject variant, in fresh
  sessions, with a capped number of trials.
- Code scores every trial first. A model judge from a different provider
  rates only what code cannot check, and its scores stay in their own fields.
- Each run writes a results artifact with the suite digest, the subject
  configuration, every trial, and the run's usage.
- The results are compared with the last baseline a person approved. A
  regression past an explicit threshold posts to the Feed and opens one
  regression task.
- A new baseline is adopted only through an approval.

## Primitives used

| Primitive | Its job here |
| --- | --- |
| [`step`](https://francois-esquire.github.io/foundry/marbles/core/workflows/steps) | Scores one variant on one split; guards the budget; approves and writes a baseline. |
| [`workflow`](https://francois-esquire.github.io/foundry/marbles/core/workflows) | The nightly pipeline body and the two-stage promotion chain. |
| [`run.invoke`](https://francois-esquire.github.io/foundry/marbles/core/workflows#run-enqueue-or-nest) | Runs the guard and each variant's scoring as durable child frames. |
| [`agent`](https://francois-esquire.github.io/foundry/marbles/core/agents) | The subject under test and a separately routed judge, both with structured output. |
| [`workspace`](https://francois-esquire.github.io/foundry/marbles/core/environments/workspaces) | Reads the suite and skill from the repository, and held-out cases from a second directory. |
| [`artifact`](https://francois-esquire.github.io/foundry/marbles/core/artifacts) | `triage-eval-results` for every run, `triage-eval-baseline` for approved baselines. |
| [`durable`](../operations.md#durable--bail) | Writes results and files the task once per run, even if the body replays. |
| [`usage`](https://francois-esquire.github.io/foundry/marbles/concepts/budgets-and-routing) | Stops the run before it starts when a provider is low on headroom. |
| [`bail`](../operations.md#bail) | Fails the budget guard without retrying it. |
| [`feed`](https://francois-esquire.github.io/foundry/marbles/core/runtime/feed) | Posts the nightly summary and the promotion milestone. |
| [`tasks`](https://francois-esquire.github.io/foundry/marbles/core/tasks) | Opens or updates one `eval-regression` task. |
| [`run.ask.approval`](../operations.md#approvals--questions) | Gates every new baseline. |
| [`schedule`](https://francois-esquire.github.io/foundry/marbles/core/triggers/schedules), [`monitor`](https://francois-esquire.github.io/foundry/marbles/core/triggers/monitors) | Runs nightly, and again when the suite or skill changes. |

## How it is composed

```text
schedule (02:30) ─┐
monitor (suite,   ├─▶ triage-eval
skill changes)  ──┘     ├─ budget guard ── usage.share per provider
                        ├─ for each variant: run.invoke(triage-eval-score)
                        │     ├─ subject agent, fresh session per trial
                        │     ├─ exact label and severity in code
                        │     └─ judge (other provider) on exact passes only
                        ├─ write triage-eval-results
                        ├─ compare with triage-eval-baseline (latest or pinned)
                        └─ feed.post, open or update eval-regression task

marbles trigger triage-eval-promote ─▶ approve ─▶ write triage-eval-baseline
```

The example evaluates an issue-triage agent: given an issue, it returns a
label, a severity, and a one-sentence summary. Label and severity have exact
expected answers. Whether the summary invents facts does not, so that is the
judge's job. Swap in your own subject; the shape stays the same.

### The suite

Keep cases in the repository, so a suite change is a reviewed commit and the
suite digest changes with it. Save `evals/triage/cases.json`:

```json
{
  "version": "2026-12-01",
  "cases": [
    {
      "id": "token-in-logs",
      "issue": "The deploy log prints the full API token on every run.",
      "label": "security",
      "severity": "critical",
      "applies": true,
      "critical": true
    },
    {
      "id": "dark-mode",
      "issue": "Please add a dark theme to the settings page.",
      "label": "feature",
      "severity": "none",
      "applies": false,
      "critical": false
    }
  ]
}
```

`applies` marks whether the triage skill's escalation rules should change the
answer. Cases where it should not apply measure restraint. `critical` marks
cases that must never regress.

The subject's skill is `skills/triage/SKILL.md`:

```md
---
name: triage
description: Label and rank incoming issues.
---

Label leaked credentials, injection, and permission bypasses as security.
A security issue that exposes a secret is critical. Feature requests and
questions have severity none. Do not escalate an issue that only mentions
security words without describing a weakness.
```

Held-out cases live in a separate directory, `../triage-held-out/cases.json`,
with the same shape. The [skill evolution](skill-evolution.md)
solution uses them; this nightly pipeline scores only the regression split.

### The scoring step

Save `.foundry/marbles/_evals/score.ts`. The leading underscore keeps the
folder out of discovery; the pipeline module re-exports the step.

```ts
import { createHash } from "node:crypto";
import { agent, run, step, workspace } from "@foundry.sh/marbles";
import { z } from "zod";

const labels = z.enum(["bug", "feature", "question", "security"]);
const severities = z.enum(["none", "low", "high", "critical"]);
const suiteSchema = z.object({
  cases: z
    .array(
      z.object({
        applies: z.boolean(),
        critical: z.boolean(),
        id: z.string(),
        issue: z.string(),
        label: labels,
        severity: severities,
      })
    )
    .min(1),
  version: z.string(),
});
const triage = z.object({
  label: labels,
  severity: severities,
  summary: z.string(),
});
const verdict = z.object({
  faithful: z.boolean(),
  reason: z.string(),
  score: z.number().int().min(1).max(5),
});
const heldOut = workspace({ path: "../triage-held-out" });

export const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

export const variantSchema = z.object({
  model: z.string().min(1).optional(),
  name: z.string().min(1),
  provider: z.enum(["claude-code", "codex"]),
  skill: z.string(),
});

export interface Trial {
  case: string;
  error: string | null;
  exact: boolean;
  judge: z.infer<typeof verdict> | null;
  output: z.infer<typeof triage> | null;
  trial: number;
}

export interface VariantScore {
  critical: string[];
  failed: string[];
  judgeMean: number | null;
  passRate: number;
  passed: string[];
  restraint: number;
  skillDigest: string | null;
  suiteDigest: string;
  suiteVersion: string;
  trials: Trial[];
}

export const scoreVariant = step("triage-eval-score")
  .input(
    z.object({
      split: z.enum(["held-out", "regression"]),
      trials: z.number().int().min(1).max(3),
      variant: variantSchema,
    })
  )
  .config({ timeout: "30m" })
  .do(async ({ split, trials, variant }): Promise<VariantScore> => {
    const source =
      split === "regression"
        ? await workspace.readText("evals/triage/cases.json")
        : await heldOut.readText("cases.json");
    if (!source) {
      throw new Error(`No ${split} cases were found.`);
    }
    const suite = suiteSchema.parse(JSON.parse(source));
    const subject = agent({
      model: variant.model,
      name: `triage-${digest(JSON.stringify(variant)).slice(0, 16)}`,
      prompt:
        "Triage the issue. Pick one label and one severity, and summarize it in one sentence using only facts stated in the issue. Do not use tools or edit files.",
      provider: variant.provider,
      skills: variant.skill ? [{ manifest: variant.skill }] : [],
    });
    const judge = agent({
      name: `triage-judge-for-${variant.provider}`,
      prompt:
        "Decide whether the summary states only facts present in the issue, then rate its clarity from 1 to 5. Do not use tools or edit files.",
      provider: variant.provider === "codex" ? "claude-code" : "codex",
    });
    const results: Trial[] = [];
    for (const item of suite.cases) {
      for (let trial = 1; trial <= trials; trial += 1) {
        try {
          const { output } = await subject.generate(item.issue, {
            output: triage,
          });
          const exact =
            output.label === item.label && output.severity === item.severity;
          const judged = exact
            ? await judge
                .generate(
                  `Issue:\n${item.issue}\n\nSummary:\n${output.summary}`,
                  {
                    output: verdict,
                  }
                )
                .catch(() => null)
            : null;
          results.push({
            case: item.id,
            error: null,
            exact,
            judge: judged?.output ?? null,
            output,
            trial,
          });
        } catch (error) {
          if (run.signal?.aborted) {
            throw error;
          }
          results.push({
            case: item.id,
            error: String(error),
            exact: false,
            judge: null,
            output: null,
            trial,
          });
        }
      }
    }
    const passes = (id: string) =>
      results.filter((t) => t.case === id).every((t) => t.exact);
    const outOfScope = suite.cases.filter((c) => !c.applies);
    const scores = results.flatMap((t) => (t.judge ? [t.judge.score] : []));
    return {
      critical: suite.cases.filter((c) => c.critical).map((c) => c.id),
      failed: suite.cases.filter((c) => !passes(c.id)).map((c) => c.id),
      judgeMean: scores.length
        ? scores.reduce((sum, score) => sum + score, 0) / scores.length
        : null,
      passRate: results.filter((t) => t.exact).length / results.length,
      passed: suite.cases.filter((c) => passes(c.id)).map((c) => c.id),
      restraint: outOfScope.length
        ? outOfScope.filter((c) => passes(c.id)).length / outOfScope.length
        : 1,
      skillDigest: variant.skill ? digest(variant.skill) : null,
      suiteDigest: digest(source),
      suiteVersion: suite.version,
      trials: results,
    };
  });
```

Each `subject.generate(...)` opens a fresh session, so no trial sees another
trial's conversation. The skill is passed as an inline manifest, so the step
scores exactly the text it was given. `passRate` and `passed` come only from
the exact comparison. The judge runs only on trials that already passed in
code, and a judge failure leaves `judge` empty instead of failing the trial.
An errored trial stays in the denominator as a failure.

A case passes only when every trial passes. `restraint` is the pass rate on
the cases where the skill should not apply.

### Results and baselines

Save `.foundry/marbles/_evals/results.ts`. It declares both artifacts and
holds the comparison rules, so the nightly pipeline and the promotion
workflow read results the same way.

```ts
import { artifact } from "@foundry.sh/marbles";
import type { VariantScore } from "./score";

export const limits = { headroom: 0.15, judgeDrop: 0.3, passRateDrop: 0.02 };
export const results = artifact({
  name: "triage-eval-results",
  type: "application/json",
});
export const baseline = artifact({
  name: "triage-eval-baseline",
  type: "application/json",
});
export const pct = (value: number) => `${Math.round(value * 100)}%`;

export interface Summary {
  scores: Record<string, VariantScore>;
  suiteDigest: string;
}

export interface Accepted {
  id: string;
  summary: Summary;
}

export async function readVersion(versionId: string): Promise<Summary> {
  const file = await artifact.readFile(versionId, "results.json");
  if (!file) {
    throw new Error(`Version ${versionId} has no results.json.`);
  }
  return JSON.parse(new TextDecoder().decode(file.blob)) as Summary;
}

export async function accepted(pinned?: string): Promise<Accepted | null> {
  if (pinned) {
    return { id: pinned, summary: await readVersion(pinned) };
  }
  const latest = await baseline.latest();
  const text = await latest?.text("results.json");
  if (!(latest && text)) {
    return null;
  }
  return { id: latest.version.id, summary: JSON.parse(text) as Summary };
}

export function regressions(now: Summary, before: Summary): string[] {
  const found: string[] = [];
  for (const [name, score] of Object.entries(now.scores)) {
    const prior = before.scores[name];
    if (!prior) {
      continue;
    }
    for (const id of score.failed) {
      if (score.critical.includes(id) && prior.passed.includes(id)) {
        found.push(`${name}: critical case ${id} now fails`);
      }
    }
    if (prior.passRate - score.passRate > limits.passRateDrop) {
      found.push(
        `${name}: exact ${pct(prior.passRate)} to ${pct(score.passRate)}`
      );
    }
    if (
      prior.judgeMean !== null &&
      score.judgeMean !== null &&
      prior.judgeMean - score.judgeMean > limits.judgeDrop
    ) {
      found.push(
        `${name}: judge mean ${prior.judgeMean.toFixed(2)} to ${score.judgeMean.toFixed(2)} (model-judged)`
      );
    }
  }
  return found;
}
```

`results` gets a new version every run. `baseline` gets one only when a
person approves a promotion, so `baseline.latest()` is always the last
accepted baseline, never last night's run. A pinned version id is read with
`artifact.readFile(versionId, path)`, whose `blob` is bytes.

### The nightly pipeline

Save `.foundry/marbles/triage-eval.ts`:

```ts
import {
  bail,
  durable,
  feed,
  monitor,
  run,
  schedule,
  step,
  tasks,
  usage,
  workflow,
  workspace,
} from "@foundry.sh/marbles";
import { z } from "zod";
import { accepted, limits, pct, regressions, results } from "./_evals/results";
import { scoreVariant, type VariantScore } from "./_evals/score";

export { scoreVariant };

const variants = [
  { model: "sonnet", name: "claude-sonnet", provider: "claude-code" },
  { name: "codex-default", provider: "codex" },
] as const;
const skillPath = "skills/triage/SKILL.md";

async function fileRegression(resultsVersion: string, findings: string[]) {
  const { items } = await tasks.list({
    metadata: { suite: "triage" },
    status: "open",
    tags: { all: ["eval-regression"] },
  });
  const open = items[0];
  if (open) {
    await tasks.update(open.id, { metadata: { findings, resultsVersion } });
    return open.id;
  }
  const task = await tasks.create({
    description: findings.join("\n"),
    metadata: { findings, resultsVersion, suite: "triage" },
    tags: ["eval-regression"],
    title: "Triage evaluation regressed",
  });
  return task.id;
}

const budgetGuard = step("triage-eval-budget").do(async () => {
  for (const { provider } of variants) {
    const share = await usage.share(provider);
    if (share !== undefined && share < limits.headroom) {
      return bail(`${provider} has ${pct(share)} weekly headroom left.`);
    }
  }
  return { checked: variants.length };
});

export const evalPipeline = workflow("triage-eval")
  .input(
    z.object({
      baselineVersion: z.string().optional(),
      trials: z.number().int().min(1).max(3),
    })
  )
  .do(async ({ baselineVersion, trials }) => {
    await run.invoke(budgetGuard);
    const skill = (await workspace.readText(skillPath)) ?? "";
    const scores: Record<string, VariantScore> = {};
    for (const variant of variants) {
      scores[variant.name] = await run.invoke(scoreVariant, {
        split: "regression",
        trials,
        variant: { ...variant, skill },
      });
    }
    const digests = [
      ...new Set(Object.values(scores).map((s) => s.suiteDigest)),
    ];
    if (digests.length !== 1) {
      throw new Error(
        `Variants scored different suites: ${digests.join(", ")}.`
      );
    }
    const [suiteDigest = ""] = digests;
    const summary = { scores, suiteDigest };
    const version = await durable(
      "triage-eval-write",
      () =>
        results.write(
          {
            "results.json": JSON.stringify(summary, null, 2),
            "subjects.json": JSON.stringify({ skillPath, variants }, null, 2),
            "usage.json": JSON.stringify(run.stats, null, 2),
          },
          { metadata: { runId: run.id, suiteDigest, trials } }
        ),
      [run.id]
    );
    const prior = await accepted(baselineVersion);
    const comparable = prior?.summary.suiteDigest === suiteDigest;
    const findings =
      prior && comparable ? regressions(summary, prior.summary) : [];
    const lines = Object.entries(scores).map(
      ([name, score]) =>
        `- ${name}: exact ${pct(score.passRate)}, restraint ${pct(score.restraint)}, judge ${score.judgeMean?.toFixed(2) ?? "n/a"}`
    );
    if (!prior) {
      lines.push("No approved baseline yet.");
    } else if (!comparable) {
      lines.push(`The suite changed since baseline ${prior.id}.`);
    }
    lines.push(`Results version ${version.id}.`);
    await feed.post({
      artifact: version,
      caption: [...lines, ...findings.map((f) => `- ${f}`)].join("\n"),
      title: findings.length
        ? `Triage eval: ${findings.length} regressions`
        : "Triage eval: no regressions",
    });
    const task = findings.length
      ? await durable(
          "triage-eval-task",
          () => fileRegression(version.id, findings),
          [run.id]
        )
      : null;
    return { findings, resultsVersion: version.id, task };
  });

export const nightly = schedule(evalPipeline.with({ trials: 2 })).at({
  hour: 2,
  minute: 30,
});

export const suiteWatch = monitor("{evals,skills}/triage/**")
  .name("triage-suite")
  .every("5m")
  .do(evalPipeline.with({ trials: 1 }));
```

The pipeline runs variants in a bounded `for` loop instead of `.parallel`.
Variants share provider quota, and a sequential loop keeps the run's peak
usage predictable. Each `run.invoke(scoreVariant, ...)` is a durable child
frame, so a variant that already finished is not scored again if the body
replays.

Every variant must have scored the same suite. Each scoring frame reads
`cases.json` itself, so an edit that lands between two variants would leave
them scored against different cases. The pipeline collects every variant's
`suiteDigest` and fails the run if they differ, before it writes results or
compares anything. The monitor's next poll queues a run for the edited suite.

`results.write(...)` and `fileRegression(...)` sit inside `durable(...)` keyed
by `run.id`. A replay of the same run reuses the recorded version and task.
The next night's run has a new id and does its own work.

The comparison runs only when the suite digest matches the baseline's. A
changed suite is not a regression; it is a new suite, and the Feed entry says
so until a person promotes a baseline for it.

### Promotion

Save `.foundry/marbles/triage-eval-promote.ts`:

```ts
import { artifact, feed, run, step, workflow } from "@foundry.sh/marbles";
import { z } from "zod";
import { baseline, pct, readVersion } from "./_evals/results";

const promoteInput = z.object({ resultsVersion: z.string() });

const approvePromotion = step("triage-eval-approve")
  .input(promoteInput)
  .do(async ({ resultsVersion }) => {
    const summary = await readVersion(resultsVersion);
    const content = await artifact.getContent(resultsVersion);
    const table = Object.entries(summary.scores)
      .map(
        ([name, s]) =>
          `- ${name}: exact ${pct(s.passRate)}, restraint ${pct(s.restraint)}, failed ${s.failed.join(", ") || "none"}`
      )
      .join("\n");
    const answer = await run.ask.approval({
      body: `${table}\n\nSuite ${summary.suiteDigest.slice(0, 12)}, results digest ${content?.digest ?? "unknown"}.`,
      title: `Adopt results ${resultsVersion} as the triage baseline?`,
    });
    return {
      approved: answer.approved,
      note: answer.note ?? "",
      resultsVersion,
    };
  });

const writeBaseline = step("triage-eval-baseline")
  .input(promoteInput.extend({ approved: z.boolean(), note: z.string() }))
  .do(async ({ approved, note, resultsVersion }) => {
    if (!approved) {
      await feed.post({ caption: note, title: "Triage baseline unchanged" });
      return { promoted: false };
    }
    const summary = await readVersion(resultsVersion);
    const version = await baseline.write(
      { "results.json": JSON.stringify(summary, null, 2) },
      { metadata: { note, promotedFrom: resultsVersion } }
    );
    await feed.post({
      artifact: version,
      milestone: true,
      title: "New triage baseline",
    });
    return { promoted: true, version: version.id };
  });

export const promoteBaseline = workflow("triage-eval-promote")
  .input(promoteInput)
  .next(approvePromotion)
  .next(writeBaseline);
```

Promotion is its own workflow so the nightly run never waits on a person.
The approval sits in its own step and the write follows it, so a replay
after the answer does not write twice.

## Observing it

Every run posts one Feed entry with each variant's exact pass rate,
restraint, and judge mean, followed by any regressions. Open the linked
`triage-eval-results` version for the full record:

- `results.json`: per-variant scores and every trial, including errors and
  judge verdicts in their own `judge` field.
- `subjects.json`: the variants and skill path the run used.
- `usage.json`: `run.stats` for the run, including turns, tokens, and cost
  when the provider reports it.

The version's metadata holds the run id, suite digest, and trial count.

Run `marbles list` to see `triage-eval`, `triage-eval-score`,
`triage-eval-promote`, the nightly schedule, and the `triage-suite` monitor.
Open `marbles` for the dashboard: each pipeline run shows the budget guard
and one child frame per variant. From code, `run.list(...)` and `run.get(id)` read the history, and an
observer such as `observe(run, handler, { types: ["run.failed"] })` can react
to a failed pipeline.

`marbles tasks list --tag eval-regression` shows the open regression task.
The pipeline updates that task on later failing nights instead of opening a
new one, so it always points at the latest failing results.

## Where people decide

The nightly run never asks anyone anything. It reports. People decide in two
places:

- **Adopting a baseline.** `triage-eval-promote` shows each variant's exact
  pass rate, restraint, failed cases, the suite digest, and the results
  version's content digest, then waits on `run.ask.approval`. Approving writes
  that exact version's `results.json` to `triage-eval-baseline`. Rejecting
  posts the note and leaves the baseline unchanged.
- **Acting on a regression.** The `eval-regression` task is for a person: roll
  back the skill, pin a model, or accept the new behavior by promoting a new
  baseline. Complete the task once you have decided.

A model judge's score is evidence, not a verdict. Check a sample of its
`reason` fields against your own reading before you let a judge-only drop
block anything.

## Failure and recovery

- **Low quota.** The budget guard returns `bail(...)` when a provider reports
  less than 15% weekly headroom. The run fails at once, without retries, and
  no trials run. `usage.share` returns `undefined` when it cannot read an
  account; the guard lets that run proceed.
- **A failing trial.** Provider errors and timeouts are recorded as failed
  trials, not retried. A retry would hide the difference between a flaky
  setup and a correct one. Abort is the exception: if the run is cancelled,
  the step rethrows.
- **A failing step.** The scoring step has a 30-minute timeout and no retry
  policy. If it fails, the pipeline run fails; check the run in the
  dashboard and trigger it again. The next scheduled run is unaffected.
- **Durable suspension.** A promotion waiting on approval survives
  `marbles stop`, restarts, and module reloads. Answer it in the dashboard
  Feed whenever you get to it.
- **A suite edited mid-run.** If the variants' suite digests differ, the run
  fails with "Variants scored different suites" and writes nothing. The
  monitor's next poll queues a run that scores every variant against the new
  suite.
- **Overlap.** A schedule skips an occurrence while the previous one is still
  running. A file change during a run launches another run through the
  monitor; it compares against the same baseline.

When the regression task stays open for more than a few days, the suite or
the thresholds probably need a person's attention, not another run.

## Run and adapt it

You need Marbles with both the `claude-code` and `codex` providers signed in.
The two variants use one each, and each variant's judge uses the other.
You also need `zod`, the suite file, and `skills/triage/SKILL.md`. To run with
one provider, drop the other variant and route the judge to a different
model on the same provider; say so in your reports, since the judge is then
less independent.

```sh
marbles trigger triage-eval --input '{"trials":1}'
marbles trigger triage-eval-promote --input '{"resultsVersion":"<version id>"}'
marbles start
```

The first run reports "No approved baseline yet." Its Feed entry ends with
the results version id. Promote that version, then later runs compare against it. To compare with an older
baseline, pin it with `--input '{"trials":2,"baselineVersion":"<version id>"}'`.
`marbles start` keeps the schedule and monitor running.

Ways to adapt it:

- **Evaluate a workflow, not an agent.** Replace the `subject.generate(...)`
  call with `await run.invoke(yourWorkflow, item.input)` and compare its
  result in code. The rest of the pipeline is unchanged.
- **Score code changes.** For subjects that edit files, run each trial in a
  `worktree.create(...)` or a [sandbox](https://francois-esquire.github.io/foundry/marbles/core/environments/sandboxes)
  and score with `wt.exec(["bun", "run", "test"])` exit codes.
- **Tighten the gate.** Lower `passRateDrop` to `0`, or treat any judge-only
  drop as a note rather than a regression by removing that check.
- **Add a variant.** Append to `variants`. Its first night has no prior score,
  so it shows up in the Feed but cannot regress until a baseline includes it.
- **Route regressions to the factory.** Tag the task `factory` as well as
  `eval-regression` so the [software factory](software-factory.md#software-factory)
  picks it up.

Related: [the evaluation loop](https://francois-esquire.github.io/foundry/marbles/use-cases/evaluations),
[model and harness comparisons](https://francois-esquire.github.io/foundry/marbles/use-cases/evaluations/compare),
[test a skill](https://francois-esquire.github.io/foundry/marbles/use-cases/evaluations/skills),
[run checks when files change](https://francois-esquire.github.io/foundry/marbles/use-cases/evaluations/watch), and
[skill evolution](skill-evolution.md), which reuses
`triage-eval-score` to test proposed skill changes.
