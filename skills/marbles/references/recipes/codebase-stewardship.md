# Recipe: Codebase Stewardship

> Generated for offline use from `apps/documentation/marbles/use-cases/codebase-stewardship.md`. Do not edit this copy; edit the documentation and run `bun run --cwd apps/marbles knowledge:sync`.

Codebase stewardship is a weekly measurement with a short memory. Your own
tools count what is wrong. Marbles compares the counts with the last run's
and keeps both. A model is consulted only when a number got worse, only to
explain it, and only to propose small tasks that the
[Software Factory](software-factory.md#software-factory) can carry out under a
person's approval.

## The problem

Nobody owns the slow decay. Dead exports pile up after refactors. A
dependency falls two majors behind and becomes a migration project. Type
errors creep into a package nobody typechecks locally. Each is cheap to fix
the week it appears and expensive six months later.

Asking an agent to "keep the codebase healthy" does not help. It has no
baseline, it will find something to change every time, and its suggestions
cannot be checked.

## The outcome

Once this runs:

- Every Monday, and whenever `package.json` or the lockfile changes, Marbles
  checks out `HEAD` in a throwaway worktree and runs four tools: `tsc`,
  `knip`, `npm outdated`, and your boundary check.
- The tools' output becomes numbers, stored with the commit in a versioned
  **Codebase health** artifact. Each version is compared with the one before
  it.
- When nothing got worse, the run records the numbers and ends without
  calling a model.
- When something got worse, a read-only architecture reviewer explains the
  regression from the tools' findings and proposes at most three tasks, each
  with checkable acceptance criteria.
- Proposals become `factory` tasks, at most one open task per metric. The
  factory builds them in worktrees, and a person approves each commit before
  it is pushed.

## Primitives used

| Primitive | Its job here |
| --- | --- |
| [`schedule`](https://francois-esquire.github.io/foundry/marbles/core/triggers/schedules) | Runs the steward every Monday at 07:00. |
| [`monitor`](https://francois-esquire.github.io/foundry/marbles/core/triggers/monitors) | Runs it again when `package.json` or `bun.lock` changes. |
| [`run.enqueue`](https://francois-esquire.github.io/foundry/marbles/core/runtime/execution) | Launches from the monitor with a key built from the changed files. |
| [`workflow`](https://francois-esquire.github.io/foundry/marbles/core/workflows) | A worktree at `HEAD`, an install, four probes in parallel, then comparison and triage. |
| [`step`](https://francois-esquire.github.io/foundry/marbles/core/workflows/steps) | `.exec(...)` steps for the tools, with `throwOnError: false`. |
| [`artifact`](https://francois-esquire.github.io/foundry/marbles/core/artifacts) | The declared **Codebase health** artifact; `latest()` gives the last run's numbers. |
| [`usage`](https://francois-esquire.github.io/foundry/marbles/core/agents/models-and-usage) | `usage.share("claude-code")` skips the model when quota is low. |
| [`agent`](https://francois-esquire.github.io/foundry/marbles/core/agents) | The read-only reviewer, with structured output. |
| [`durable`](../operations.md#durable--bail) | Keeps the reviewer's answer so a retry does not pay for it twice. |
| [`tasks`](https://francois-esquire.github.io/foundry/marbles/core/tasks) | Bounded maintenance tasks tagged `factory`, deduplicated by metadata. |
| [`feed`](https://francois-esquire.github.io/foundry/marbles/core/runtime/feed) | The numbers, and what the run filed or carried over. |

## How it is composed

```text
schedule (Mon 07:00) ─┐
monitor (manifests) ──┴─▶ codebase-steward, in a worktree at HEAD
                            install
                            tsc ∥ knip ∥ npm outdated ∥ boundaries
                            compare with health.latest()
                            nothing worse? record, stop.
                            quota low? record, carry the regressions over.
                            reviewer proposes ≤ 3 tasks ─▶ factory tasks
                            record                         (person approves
                                                            each commit)
```

It uses two files:

```text
.foundry/marbles/
  stewardship.ts           the workflow, the reviewer, and both triggers
  _stewardship/measure.ts  the probes, the numbers, and the comparison
```

### The measurements

Save this as `.foundry/marbles/_stewardship/measure.ts`. A tool that finds
problems exits nonzero, which is a measurement, not a failure. A tool that
exits nonzero and prints nothing has failed, and the run stops there.

```ts
import { type CommandResult, step } from "@foundry.sh/marbles";
import { z } from "zod";

const typeError = /error TS\d+:/g;
const quiet = { throwOnError: false };

const knipReport = z.object({
  issues: z.array(
    z.object({
      dependencies: z.array(z.unknown()).optional(),
      exports: z.array(z.unknown()).optional(),
      files: z.array(z.unknown()).optional(),
    })
  ),
});
const outdatedEntry = z.object({
  current: z.string().optional(),
  latest: z.string(),
});
const outdatedReport = z.record(
  z.string(),
  z.union([outdatedEntry, z.array(outdatedEntry)])
);

export const counts = [
  "majorsBehind",
  "outdated",
  "typeErrors",
  "unusedDependencies",
  "unusedExports",
  "unusedFiles",
] as const;
export const metricNames = [...counts, "boundaries"] as const;

export const metrics = z.object({
  boundaries: z.boolean(),
  majorsBehind: z.number(),
  outdated: z.number(),
  typeErrors: z.number(),
  unusedDependencies: z.number(),
  unusedExports: z.number(),
  unusedFiles: z.number(),
});
export type Metrics = z.infer<typeof metrics>;
export const stored = z.object({ metrics, pending: z.array(z.string()) });

export interface Probes {
  boundaries: CommandResult;
  deadCode: CommandResult;
  outdated: CommandResult;
  types: CommandResult;
}

export const install = step("steward-install").exec(
  "bun install --frozen-lockfile"
);

export const probes = {
  boundaries: step("steward-boundaries").exec(
    "bun run check:boundaries",
    quiet
  ),
  deadCode: step("steward-dead-code").exec("npx knip --reporter json", quiet),
  outdated: step("steward-outdated").exec("npm outdated --json", quiet),
  types: step("steward-types").exec("npx tsc --noEmit --pretty false", quiet),
};

function output(name: string, result: CommandResult, empty: string): string {
  const text = result.stdout.trim();
  if (text !== "") {
    return text;
  }
  if (result.exitCode === 0) {
    return empty;
  }
  throw new Error(
    `${name} exited ${result.exitCode} with no output: ${result.stderr.slice(0, 500)}`
  );
}

const total = (lists: (unknown[] | undefined)[]): number =>
  lists.reduce((sum, list) => sum + (list?.length ?? 0), 0);

const major = (version: string | undefined): number =>
  Number.parseInt(version ?? "0", 10);

export function measure(results: Probes): Metrics {
  const types = output("tsc", results.types, "");
  const { issues } = knipReport.parse(
    JSON.parse(output("knip", results.deadCode, '{"issues":[]}'))
  );
  const report = outdatedReport.parse(
    JSON.parse(output("npm outdated", results.outdated, "{}"))
  );
  const packages = Object.values(report).map((entry) => [entry].flat());
  return {
    boundaries: results.boundaries.exitCode === 0,
    majorsBehind: packages.filter((uses) =>
      uses.some((item) => major(item.latest) > major(item.current))
    ).length,
    outdated: packages.length,
    typeErrors: types.match(typeError)?.length ?? 0,
    unusedDependencies: total(issues.map((item) => item.dependencies)),
    unusedExports: total(issues.map((item) => item.exports)),
    unusedFiles: total(issues.map((item) => item.files)),
  };
}

export function regressions(before: Metrics, after: Metrics): string[] {
  const worse: string[] = counts.filter((name) => after[name] > before[name]);
  return before.boundaries && !after.boundaries
    ? [...worse, "boundaries"]
    : worse;
}
```

What each probe reads:

- **`tsc --pretty false`** prints one `error TSnnnn:` per error. The count
  is the number of matches. In a monorepo, swap in the command that
  typechecks every package.
- **`knip --reporter json`** prints an `issues` array with one entry per
  file, holding a list per issue type. The step counts unused files,
  exports, and dependencies. If the shape changes, `parse` throws and the
  run stops, instead of quietly reporting zero.
- **`npm outdated --json`** prints one entry per outdated package, or a list
  of entries when several workspace packages use it. A package whose latest
  major is above an installed major counts as a major behind. It reads the
  installed `node_modules`, so it works after `bun install`.
- **`check:boundaries`** is your own script, such as `dependency-cruiser` or
  a custom import test. Only its exit code is read.

The comparison is code too. `regressions` lists every count that went up,
and `boundaries` when it went from passing to failing.

### The steward

Save this as `.foundry/marbles/stewardship.ts`. The workflow runs in a
worktree cut from `HEAD`, so the numbers describe a commit, not whatever
happens to be uncommitted in your checkout. Its permission profile is
`read-only`, which applies to the reviewer's session: it can read files but
not change them. The tools themselves run as ordinary commands.

```ts
import { createHash } from "node:crypto";
import {
  agent,
  artifact,
  durable,
  feed,
  git,
  monitor,
  run,
  schedule,
  step,
  tasks,
  usage,
  workflow,
} from "@foundry.sh/marbles";
import { z } from "zod";
import {
  install,
  type Metrics,
  measure,
  metricNames,
  type Probes,
  probes,
  regressions,
  stored,
} from "./_stewardship/measure";

export const health = artifact({
  name: "Codebase health",
  type: "application/json",
});

const proposal = z.object({
  acceptance: z.array(z.string()),
  metric: z.enum(metricNames),
  title: z.string(),
  why: z.string(),
});
const dismissal = z.object({ metric: z.enum(metricNames), why: z.string() });
const review = z.object({
  dismissed: z.array(dismissal),
  proposals: z.array(proposal),
});

const architect = agent({
  name: "architecture-steward",
  prompt:
    "You are given measurements that got worse since the last run, with the tools' output. For each, open the files the tools named and find the cause. Propose at most one bounded maintenance task per metric: the metric, a title, why it matters, and acceptance criteria a command can check. When a regression needs no task, list it under dismissed with the reason. Propose nothing the measurements do not show. Do not edit files.",
});

interface Measured {
  current: Metrics;
  evidence: string;
  head: string;
  lines: string[];
  worse: string[];
}

async function record(found: Measured, pending: string[], notes: string[]) {
  const version = await health.write(
    { "health.json": JSON.stringify({ metrics: found.current, pending }) },
    { metadata: { head: found.head } }
  );
  await feed.post({
    artifact: version,
    caption: [...found.lines, ...notes].join("\n"),
    title: `Codebase health at ${found.head.slice(0, 8)}: ${found.worse.length} worse`,
  });
}

async function file(item: z.infer<typeof proposal>, head: string) {
  const known = await tasks.list({
    metadata: { metric: item.metric },
    tags: { all: ["stewardship"] },
  });
  if (known.items.some((task) => task.settledAt === null)) {
    return null;
  }
  return tasks.create({
    description: [
      item.why,
      "## Acceptance",
      ...item.acceptance.map((line) => `- ${line}`),
      `Measured at ${head}.`,
    ].join("\n\n"),
    metadata: { metric: item.metric },
    tags: ["factory", "stewardship"],
    title: item.title,
  });
}

export const steward = workflow("codebase-steward")
  .config({
    profile: "read-only",
    worktree: { base: "HEAD", cleanup: "always" },
  })
  .next(install)
  .parallel(probes)
  .next(
    step("steward-compare", async (results: Probes): Promise<Measured> => {
      const head = await git.head();
      const current = measure(results);
      const text = await (await health.latest())?.text("health.json");
      const last = text ? stored.parse(JSON.parse(text)) : null;
      const fresh = last ? regressions(last.metrics, current) : [];
      const worse = [...new Set([...fresh, ...(last?.pending ?? [])])];
      const lines = Object.entries(current).map(([name, value]) => {
        const before = last?.metrics[name as keyof Metrics] ?? "-";
        const mark = worse.includes(name) ? " (worse)" : "";
        return `${name}: ${before} → ${value}${mark}`;
      });
      const evidence = [
        `tsc:\n${results.types.stdout.slice(0, 4000)}`,
        `knip:\n${results.deadCode.stdout.slice(0, 6000)}`,
        `npm outdated:\n${results.outdated.stdout.slice(0, 4000)}`,
      ].join("\n\n");
      return { current, evidence, head, lines, worse };
    })
  )
  .next(
    step("steward-triage", async (found: Measured) => {
      if (found.worse.length === 0) {
        await record(found, [], []);
        return { filed: [], pending: [], skipped: "nothing got worse" };
      }
      const left = await usage.share("claude-code");
      if (left !== undefined && left < 0.25) {
        const note = `Review skipped at ${Math.round(left * 100)}% quota. Carried to the next run.`;
        await record(found, found.worse, [note]);
        return { filed: [], pending: found.worse, skipped: "low quota" };
      }
      const reviewed = await durable("steward-review", async () => {
        const reply = await architect.generate(
          `Measurements:\n${found.lines.join("\n")}\n\n${found.evidence}`,
          { output: review }
        );
        return reply.output;
      }, [found.head, found.worse]);
      const usable = reviewed.proposals
        .filter((item) => found.worse.includes(item.metric))
        .filter((item) => item.acceptance.length > 0);
      const covered = new Set<string>();
      const filed: string[] = [];
      for (const item of usable.slice(0, 3)) {
        const task = await file(item, found.head);
        covered.add(item.metric);
        if (task) {
          filed.push(task.id);
        }
      }
      const dismissed = reviewed.dismissed.filter(
        (item) => found.worse.includes(item.metric) && !covered.has(item.metric)
      );
      for (const item of dismissed) {
        covered.add(item.metric);
      }
      const pending = found.worse.filter((name) => !covered.has(name));
      await record(found, pending, [
        `Filed ${filed.length} task(s).`,
        ...dismissed.map((item) => `Dismissed ${item.metric}: ${item.why}`),
        ...(pending.length > 0 ? [`Still pending: ${pending.join(", ")}`] : []),
      ]);
      return { filed, pending, skipped: null };
    })
  );

export const weekly = schedule(steward).at({ hour: 7, weekday: "mon" });

export const manifests = monitor("{package.json,bun.lock}")
  .name("manifests")
  .every("15m")
  .do(async ({ files }) => {
    const changed = files
      ? [...files.added, ...files.modified, ...files.removed]
      : [];
    if (changed.length === 0) {
      return;
    }
    const digest = createHash("sha256")
      .update(changed.map((item) => `${item.path}:${item.checksum}`).join())
      .digest("hex")
      .slice(0, 16);
    await run.enqueue(steward, undefined, {
      key: `codebase-steward:${digest}`,
    });
  });
```

The first run has nothing to compare with, so it records a baseline and
files nothing.

The reviewer's answer is filtered by code. Its `metric` field is an enum of
the metric names, and a proposal must name a metric that got worse and carry
at least one acceptance criterion. Before filing, `file` looks for an
unsettled `stewardship` task with the same metric in its metadata. A
regression that persists for weeks produces one task, not one per week, and
the next task for that metric is filed only after the first is completed or
cancelled. At most three proposals are acted on per run, so a retry of the
step handles the same three.

A regression leaves `pending` only when it has a task, new or already open,
or when the reviewer dismisses it with a reason. Everything else, including
a fourth regression past the cap or one the reviewer skipped, stays in
`pending`. The next run adds it to that run's regressions. The review is
stored under the commit and the regressed metrics, so a run at the same
commit with the same regressions reuses the stored answer; a new commit or
a new regression gets a fresh review.

The monitor watches the root `package.json` and `bun.lock`. The lockfile
changes whenever a dependency of any workspace package changes. The monitor
sees edits in your working tree, but the run measures `HEAD`, so a change
counts once it is committed. Until then the run measures the previous
commit again.

## Observing it

- **Feed.** Each run posts the numbers, each with its previous value and a
  `(worse)` mark, linked to the new **Codebase health** version. The last
  lines say how many tasks were filed, which regressions the reviewer
  dismissed and why, and which are still pending, or that the review was
  skipped and carried over.
- **Artifact.** Every version of **Codebase health** holds `health.json`:
  the metrics, and any regressions that have neither a task nor a
  dismissal. Its metadata
  names the commit. The versions are your trend. Use
  `marbles artifacts list` to find it and
  `marbles artifacts get <id> --file health.json` to read one.
- **Runs.** `marbles list` shows `codebase-steward`, the weekly schedule,
  and the `manifests` monitor. A run's result lists the tasks it filed, or
  why it skipped the review, and the regressions still pending.
- **Tasks.** `marbles tasks list --tag stewardship` lists everything the
  steward has filed, with the metric in each task's metadata.

## Where people decide

The steward never changes code and asks no questions. It measures, records,
and files tasks. Code changes happen in the
[Software Factory](software-factory.md#software-factory), and nothing it
builds leaves the worktree until a person answers the factory's
[delivery approval](software-factory.md#approve-and-deliver), which
names the commit.

Filing a `factory` task starts a build right away. That spends an agent
session, though it publishes nothing. To decide before any build starts,
change the tags in `tasks.create` to `["stewardship"]`. Review what was
filed with `marbles tasks list --tag stewardship`, and tag the ones you want
built (`--tag` replaces the task's tags):

```sh
marbles tasks update <id> --tag factory --tag stewardship
```

The numbers are facts from your tools. The reviewer's explanation is a
reading of them. Check its cause against the tool output in the run before
you approve the factory's fix. A dismissal is also the reviewer's reading:
the feed shows each one with its reason, and if you disagree, file the task
yourself.

## Failure and recovery

- **A tool breaks.** A probe that exits nonzero with no output, or a JSON
  report that does not parse, throws in `steward-compare`. Nothing is
  written, so the last version stays the latest and the next run compares
  against it. Fix the tool and run `marbles trigger codebase-steward`.
- **The install fails.** `steward-install` throws on a nonzero exit, and
  nothing is measured. A broken lockfile shows up as a failed run, not as a
  misleading zero.
- **The review is skipped.** Below 25% of the weekly Claude Code quota, the
  run records the numbers and stores the regressions as `pending`. The next
  run adds them to its own, so a skipped week is reviewed later instead of
  being compared away. When `usage.share` returns `undefined`, there is no
  quota reading (for example with an API key), and the review runs. Add a
  [budget](https://francois-esquire.github.io/foundry/marbles/concepts/budgets-and-routing) if that spend needs a cap.
- **The triage step fails.** The new version is written last, so a failed
  triage leaves the previous version as the latest. A retry reuses the
  reviewer's proposals, which `durable(...)` keeps under the commit and the
  regressed metrics, and filing skips any metric that already has an open
  task.
- **Repeated monitor events.** The monitor's key is a digest of the changed
  paths and their checksums. The same change delivered twice gets the run it
  already started.

To be told about failed runs, export
`observe(run, handler, { types: ["run.failed"] })` and create a
`needs-owner` task for any run named `codebase-steward`, as the factory's
[failure observer](software-factory.md#close-the-loop) does.

This example does not prove that the codebase is healthy. It proves that
the numbers four tools report did not get worse between two commits. Choose the probes that
measure what you care about.

## Run and adapt it

You need a Git repository with at least one commit, Bun, `typescript` and
`knip` installed as dev dependencies, a `check:boundaries` script, an
authenticated agent CLI, and `zod`. Install the
[Software Factory](software-factory.md#software-factory) to act on what the
steward files.

```sh
marbles trigger codebase-steward
marbles trigger codebase-steward
marbles start
```

The first run records a baseline. The second compares with it, and files
nothing unless a number changed between them. `marbles start` keeps the
schedule and the monitor running.

Ways to adapt it:

- **Measure what you care about.** Add a probe per number: bundle size,
  test duration, `TODO` count, or coverage. Add it to `counts`, `metrics`,
  and `measure`, and the comparison picks it up.
- **Compare against a longer window.** List earlier versions with
  `artifact.listContents(health)` and flag a metric only when it rose three
  runs in a row.
- **Hold builds for review.** File tasks tagged `stewardship` only, as
  described in [Where people decide](#where-people-decide), so a person
  chooses what enters the factory.
- **Review in a sandbox.** For a stricter boundary than a read-only
  profile, run the probes and the reviewer's session in a
  [sandbox](https://francois-esquire.github.io/foundry/marbles/core/environments/sandboxes) with
  `access: "read-only"`.
- **Pair it with other watchers.** [Release
  patrol](https://francois-esquire.github.io/foundry/marbles/use-cases/release-patrol) files upgrade tasks when an
  upstream ships, and the [docs drift
  watcher](https://francois-esquire.github.io/foundry/marbles/use-cases/docs-drift) flags documentation the code made
  untrue. Together they cover dependencies, docs, and structure.
