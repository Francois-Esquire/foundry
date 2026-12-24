# Recipe: Evaluation

> Generated for offline use from `apps/documentation/marbles/use-cases/evaluations/index.md`, `apps/documentation/marbles/use-cases/evaluations/compare.md`, `apps/documentation/marbles/use-cases/evaluations/watch.md`. Do not edit this copy; edit the documentation and run `bun run --cwd apps/marbles knowledge:sync`.

## Evaluations

An evaluation asks whether a specific change improves the work you need done.
Keep a baseline, run the candidate on the same cases, and preserve the evidence
for each result. Marbles supplies steps, sessions, artifacts, and triggers;
you supply the cases and the checks that judge them.

```text
record cases → run baseline and candidate → check results → inspect differences
                       ↑                                      │
                       └── propose one change and repeat ──────┘
```

### Prerequisites

Complete [the quickstart](https://francois-esquire.github.io/foundry/marbles/get-started/quickstart) and authenticate the
CLI providers you want to compare. Prepare cases with expected outcomes and
a fixed baseline. The [skill example](skill-evolution.md#run-a-small-review-check)
lists its dependencies and supplies two starting fixtures.

### Decide what you are testing

| Subject | What changes | What stays fixed |
| --- | --- | --- |
| Model | The model identifier. | Harness, tasks, instructions, tools, and settings where supported. |
| Harness | Tool access, context handling, or execution environment. | Model and task set where possible. |
| Skill | Instructions, supporting files, or a selected set of skills. | Model, harness, fixtures, and scoring rules. |

A harness is the software that runs the model's conversation and tools.
A trial is one candidate executing one case. A suite is the collection of
cases and scoring rules. Use these names in reports so a "pass" has a clear
meaning.

### Start with cases you can judge

Use real failures alongside normal tasks and cases where no action is needed.
Each case needs an input, a starting revision or fixture, expected results,
and a time or cost budget. Keep held-out cases out of the examples used to
revise prompts and skills.

Prefer executable checks for observable results. Code should compile and
pass relevant tests; a review should identify the seeded defect and avoid
inventing one in the clean fixture. Use a person or a calibrated model judge
for qualities those checks cannot establish. Keep that judgment separate
from command exit codes.

### Keep enough evidence to compare

Record the case and suite versions, model and provider, harness version,
prompt and skill contents, settings, tool permissions, environment, output,
test results, elapsed time, and reported usage. Mark unavailable values as
unknown. Start each independent trial in a fresh session and reset any
files the previous trial could change.

[Agents](https://github.com/Francois-Esquire/foundry/blob/main/packages/agents/README.md)
provides sessions; [Models](https://github.com/Francois-Esquire/foundry/blob/main/packages/models/README.md)
resolves their routes. [Artifacts](https://github.com/Francois-Esquire/foundry/blob/main/packages/artifacts/README.md)
keeps the trial records and comparisons.

Continue with [model and harness comparisons](#compare-models-and-harnesses),
then [test a skill](skill-evolution.md) and
[run checks when it changes](#run-checks-when-files-change).

## Compare models and harnesses

Start with a question you can answer, such as whether a candidate finds more
real review defects without increasing false alarms. Changing the model,
prompt, skill set, and tool permissions together tests the whole setup. It
does not tell you which change helped.

### Freeze the comparison

Select a baseline and candidate. Pin the fixture revision, suite, and scoring
rules before running either. Record provider and model settings; some providers
may not support equivalent settings. A CLI provider also brings its own
instructions and tools, so describe comparisons across providers as comparisons
of complete setups.

Use a fresh session per trial. For code-writing tasks, create a fresh checkout
or [sandbox](https://francois-esquire.github.io/foundry/marbles/core/environments/sandboxes) and run the same
verification commands afterward. Keep expected answers and the grader outside
the candidate's accessible files when testing whether it can solve a task.

### Score the work

| Evidence | What it answers |
| --- | --- |
| Tests and required commands | Did the candidate meet the checked requirements? |
| Defects found and false alarms | Did the reviewer identify real problems without inventing new ones? |
| Human assessment | Is the code maintainable and appropriate for the original intent? |
| Duration and reported usage | What did the result cost to obtain? |
| Errors and timeouts | Could the setup complete the task within its budget? |

Keep errors in the denominator. Distinguish a provider outage from a wrong
answer, but do not silently discard failed trials. A repair attempt is another
trial with its own cost; an automatic workflow retry can hide that distinction.
The [durability guide](https://francois-esquire.github.io/foundry/marbles/concepts/durability) explains retry and replay.

Repeat cases when responses vary. Compare per-case regressions as well as the
overall score. Save transcripts and candidate revisions so a person can
inspect why a score changed. If a model grades the output, record its version
and rubric and check a sample of its judgments against human decisions.

### Decide whether to adopt

Set the acceptance rule before reading candidate results. For example, require
no regressions on critical cases and fewer unsupported review findings across
the suite, within an agreed runtime budget. Record the sample size and the
remaining gaps alongside the decision.

Keep the previous setup available. Changing a provider's default model can
change results even when your code is unchanged; record the resolved model
when available and schedule a periodic comparison. An alias alone is not an
immutable version.

The [skill example](skill-evolution.md) runs a small local
comparison through the current CLI providers. Larger suites need their own
fixtures, isolated execution, and grading. Marbles does not include a model
leaderboard or automatic promotion policy.

## Run checks when files change

After the [manual skill check](skill-evolution.md) works,
replace `.foundry/marbles/skill-evals.ts` with this module. It watches the skill
file and launches the named evaluation step when its contents change.

```ts
import { feed, monitor, run } from "@foundry.sh/marbles";
import { evaluateSkill } from "./_eval/evaluate";

export { evaluateSkill };

export const skillWatch = monitor("skills/review/SKILL.md")
  .name("skill-watch")
  .every("1m")
  .do(async ({ files }) => {
    if (files?.removed.length) {
      feed.log.warn("Review skill removed; evaluation needs a skill.");
      return;
    }
    await run.enqueue(evaluateSkill, {
      variant: "candidate",
      provider: "codex",
    });
  });
```

The handler enqueues a named step with its input. Run `marbles list`, test the monitor with
`marbles trigger skill-watch`, then run `marbles start` (or open `marbles`) to
poll continuously. The first observation includes an existing file,
so it can launch the first check without an edit.
Each launch makes two model calls. Choose the polling cadence with that
usage in mind.

### Keep the observation and result distinct

The monitor detects a change. The evaluation reads the skill when its run
starts and records the digest of that snapshot. An edit between detection
and execution may mean it tests a newer version. Use the report's digest
when comparing results, and enqueue immutable snapshots if every intermediate
edit must be tested.

Keep reports outside the watched path so writing a result cannot trigger
another evaluation. For a larger skill, watch its scripts and references too.
For suite or prompt edits, extend the watched paths; editing the TypeScript
modules themselves starts the Marbles process's next engine generation on its own.

### Add recurrence deliberately

A scheduled trial can catch provider changes even when files stay the same.
Export `export const dailyEval = schedule(evaluateSkill.with({ variant: "candidate", provider: "codex" })).every("1d")`
to the module and import `schedule` when that recurring cost is useful. Rerun
the baseline under the same conditions before attributing a score change to
the skill.

Cap cases, per-step timeout, and improvement attempts. A monitor's polling
interval does not limit all manually or independently launched trials. Use
one dispatch path or coordinate claims before adding several producers.
A launch can be delivered twice; a failed trial is not automatically
relaunched just because its files are unchanged. See [Monitors](https://francois-esquire.github.io/foundry/marbles/core/triggers/monitors#launch-work-from-a-change).

This loop reports evidence. It does not rewrite the watched skill or adopt
an improvement automatically. Feed its failures into the
[reviewed improvement loop](skill-evolution.md#improve-a-skill-from-failures).
