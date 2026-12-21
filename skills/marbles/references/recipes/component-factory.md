# Recipe: Component Factory

> Generated for offline use from `apps/documentation/marbles/use-cases/component-factory.md`. Do not edit this copy; edit the documentation and run `bun run --cwd apps/marbles knowledge:sync`.

The component factory is the [Software Factory](software-factory.md#software-factory)
narrowed to a component library. A task names one component. An agent builds
it in a worktree. Your own tools decide whether it works, looks the same, and
is accessible. A design reviewer reads it against your written design rules
only after those tools pass. A person approves every new visual baseline and
every push.

## The problem

Component work fails in ways a unit test does not see. A button gains a
hard-coded `#3b82f6` instead of the brand token. A focus ring disappears. A
padding change shifts every form by two pixels. A model asked "does this look
right?" will usually say yes.

Screenshot tests catch the pixel change, but someone has to decide whether
the change was intended. When an agent can run `--update-snapshots`, it can
also make every visual test pass by accepting whatever it drew.

## The outcome

Once this runs:

- Each component request is a task tagged `components`, with the component
  name in its metadata and acceptance criteria in its description.
- A builder agent works on `components/<task>` in its own worktree and
  commits. It never pushes. If it edits a snapshot baseline, a Git check
  fails the build.
- Seven gates run in a clean checkout of that exact commit. Their exit codes
  decide the result. Logs and Playwright screenshots are kept as an artifact
  version.
- A read-only design reviewer runs only after every gate passes, and its
  findings are structured, not prose.
- A visual change, or a story with no baseline yet, waits for a person. If
  they accept it, Marbles commits the new baseline and verifies again.
- Nothing is pushed until a person approves the exact commit.

Marbles has no browser, screenshot, or accessibility primitive. Storybook,
Playwright, axe, and Stylelint are your project's tools. Marbles runs them
with `wt.exec` and reads their exit codes and output files.

## Primitives used

| Primitive | Its job here |
| --- | --- |
| [`tasks`](https://francois-esquire.github.io/foundry/marbles/core/tasks) | One task per component, with attempts and findings in metadata. |
| [`observe`](https://francois-esquire.github.io/foundry/marbles/core/triggers/observers) | Dispatches ready `components` tasks, and flags runs that fail. |
| [`run.enqueue`](https://francois-esquire.github.io/foundry/marbles/core/runtime/execution) | Starts each stage as its own run, keyed so a retry gets the same run. |
| [`worktree`](https://francois-esquire.github.io/foundry/marbles/core/environments/workspaces) | A branch checkout for the builder, a detached one for each check. |
| [`agent`](https://francois-esquire.github.io/foundry/marbles/core/agents) | The builder, and the design reviewer with structured output. |
| [`artifact`](https://francois-esquire.github.io/foundry/marbles/core/artifacts) | The declared **Component evidence** artifact: gate logs and screenshots. |
| [`feed`](https://francois-esquire.github.io/foundry/marbles/core/runtime/feed) | One entry per check, linked to its evidence. |
| [`run.ask.approval`](../operations.md#approvals--questions) | The baseline decision, and the ship decision from the factory. |
| [`bail`](../operations.md#durable--bail) | Stops a build that edited a baseline, without retrying it. |

## How it is composed

```text
components-request ─▶ task (components) ─▶ dispatcher ─▶ components-change
                                                          build in worktree
                                                                │
                                                                ▼
                     components-verify: gates ─▶ design review ─▶ verdict
                     (exit codes)               (only if green)     │
             ┌──────────────────────────────┬───────────────────────┤
             ▼                              ▼                       ▼
     only visual failed:            any other failure       all clear:
     components-baseline            or a violation:         factory-deliver
     (person accepts the            back to the task        (person approves
      new screenshots)                                       the commit, push)
```

The component factory reuses three pieces of the Software Factory:
`brief` from `_factory/work.ts`, `sendBack` from `_factory/revise.ts`, and the
`factory-deliver` workflow, which it starts by name. Install the
[factory files](software-factory.md#the-files) first. The new
files are:

```text
.foundry/marbles/
  components.ts            intake, build, the change workflow, the dispatcher
  _components/gates.ts     the seven gates and the evidence artifact
  _components/verify.ts    the design reviewer and the verdict
  _components/baseline.ts  the baseline decision and update
```

### The gates

Save this as `.foundry/marbles/_components/gates.ts`. Each gate is a command
your project already has. The gates run in order and stop at the first
failure, with one exception: a visual difference might be intended, so the
accessibility gate still runs after it.

```ts
import {
  artifact,
  feed,
  step,
  type WorktreeHandle,
  worktree,
} from "@foundry.sh/marbles";
import { z } from "zod";

export const changeInput = z.object({
  branch: z.string(),
  commit: z.string(),
  component: z.string(),
  task: z.string(),
});

export const evidence = artifact({
  name: "Component evidence",
  type: "text/markdown",
});

function gatesFor(component: string): [string, string[]][] {
  const folder = `src/components/${component}`;
  const playwright = ["npx", "playwright", "test", "--grep", component];
  return [
    ["install", ["bun", "install", "--frozen-lockfile"]],
    ["typecheck", ["npx", "tsc", "--noEmit"]],
    ["unit", ["npx", "vitest", "run", folder]],
    ["tokens", ["npx", "stylelint", `${folder}/**/*.css`]],
    ["storybook", ["npx", "storybook", "build"]],
    ["visual", [...playwright, "--project=visual", "--output=results/visual"]],
    ["a11y", [...playwright, "--project=a11y", "--output=results/a11y"]],
  ];
}

async function images(wt: WorktreeHandle, prefix: string, argv: string[]) {
  const listed = await wt.exec(argv, { throwOnError: false });
  const found: Record<string, Uint8Array> = {};
  for (const path of listed.stdout.split("\n").filter(Boolean)) {
    const bytes = await wt.readBytes(path);
    if (bytes) {
      found[`${prefix}/${path}`] = bytes;
    }
  }
  return found;
}

export const gates = step("components-gates")
  .input(changeInput)
  .config({ timeout: "20m" })
  .do(async ({ commit, component, task }) => {
    await using wt = await worktree.create({ base: commit });
    const logs: Record<string, string> = {};
    const failed: string[] = [];
    for (const [gate, argv] of gatesFor(component)) {
      const result = await wt.exec(argv, { throwOnError: false });
      logs[`logs/${gate}.txt`] = `${result.stdout}${result.stderr}`.slice(
        -8000
      );
      if (result.exitCode !== 0) {
        failed.push(gate);
        if (gate !== "visual") {
          break;
        }
      }
    }
    const pictures = {
      ...(await images(wt, "diffs", [
        "find",
        "results/visual",
        "-name",
        "*-diff.png",
      ])),
      ...(await images(wt, "new", [
        "git",
        "ls-files",
        "--others",
        "--exclude-standard",
        "--",
        "*-snapshots/*.png",
      ])),
    };
    const count = Object.keys(pictures).length;
    const summary = [
      `${component} at ${commit}`,
      failed.length === 0
        ? "All gates passed."
        : `Failed: ${failed.join(", ")}`,
      `${count} screenshot(s) for review.`,
    ].join("\n");
    const version = await evidence.write(
      { ...logs, ...pictures, "summary.md": summary },
      { metadata: { commit, component, task } }
    );
    await feed.post({
      artifact: version,
      caption: summary,
      title: `${component} ${failed.length === 0 ? "passed its gates" : "failed a gate"} at ${commit.slice(0, 8)}`,
    });
    return {
      evidence: version.id,
      failed,
      images: count,
      passed: failed.length === 0,
    };
  });
```

The commands assume a common setup. Change them to match yours:

- `tokens` is Stylelint with the `color-no-hex` rule turned on, so a raw hex
  color fails the gate. A `git grep` for hex values works too, but `grep`
  exits `0` when it finds something, so invert the check.
- `visual` and `a11y` are two Playwright projects. The first compares story
  screenshots with `toHaveScreenshot`; the second runs `@axe-core/playwright`
  on each story. Both serve the `storybook-static` folder the `storybook`
  gate builds, through Playwright's `webServer` setting.
- Playwright empties its output folder at the start of every run, so each
  project writes to its own folder with `--output`. When a screenshot
  differs, Playwright writes `*-diff.png` files under `results/visual/`, and
  the accessibility run cannot erase them. When a story has no baseline yet,
  Playwright writes the new screenshot into its `-snapshots` folder and
  fails the test. The step copies both kinds into the artifact, under
  `diffs/` and `new/`, before the worktree is removed, and returns how many
  it found.

### Review and verdict

Save this as `.foundry/marbles/_components/verify.ts`. The design reviewer
only sees a component that every gate passed. It reads your written design
rules and reports breaches of them. It does not decide whether the
component is good.

```ts
import {
  agent,
  feed,
  run,
  step,
  workflow,
  worktree,
} from "@foundry.sh/marbles";
import { z } from "zod";
import { sendBack } from "../_factory/revise";
import { brief } from "../_factory/work";
import { changeInput } from "./gates";

const checksResult = z.object({
  evidence: z.string(),
  failed: z.array(z.string()),
  images: z.number(),
  passed: z.boolean(),
});
type Checks = z.infer<typeof checksResult>;

const findings = z.object({
  violations: z.array(
    z.object({ file: z.string(), problem: z.string(), rule: z.string() })
  ),
});

const designReviewer = agent({
  name: "design-reviewer",
  prompt:
    "Compare the component and its stories with docs/design-system.md. Report each place it breaks a written rule: spacing scale, type ramp, token names, required states, or the component API conventions. Name the rule and the file. Leave out anything the document does not cover. Do not edit files.",
});

const designReview = step("components-design-review")
  .input(changeInput)
  .config({ profile: "read-only", timeout: "15m" })
  .do(async ({ commit, component, task }) => {
    await using wt = await worktree.create({ base: commit });
    const reply = await designReviewer.generate(
      `${await brief(task)}\n\nReview src/components/${component} at ${commit}.`,
      { cwd: wt.root, output: findings }
    );
    return reply.output;
  });

const verdict = step("components-verdict")
  .input(
    z.object({
      branch: z.string(),
      checks: checksResult,
      commit: z.string(),
      component: z.string(),
      review: findings.nullable(),
      task: z.string(),
    })
  )
  .do(async ({ branch, checks, commit, component, review, task }) => {
    const handoff = { branch, commit, evidence: checks.evidence, task };
    const onlyVisual =
      checks.failed.length === 1 && checks.failed[0] === "visual";
    if (onlyVisual && checks.images > 0) {
      await run.enqueue(
        "components-baseline",
        { ...handoff, component },
        { key: `components-baseline:${commit}` }
      );
      return { next: "baseline" };
    }
    if (!checks.passed) {
      await sendBack(
        task,
        `Gates failed at ${commit.slice(0, 8)}: ${checks.failed.join(", ")}. Logs are in artifact version ${checks.evidence}.`
      );
      return { next: "revise" };
    }
    const violations = review?.violations ?? [];
    if (violations.length > 0) {
      const body = violations
        .map((item) => `- ${item.file} (${item.rule}): ${item.problem}`)
        .join("\n");
      await feed.post({
        caption: body,
        title: `${component} breaks design rules`,
      });
      await sendBack(task, body);
      return { next: "revise" };
    }
    await run.enqueue("factory-deliver", handoff, {
      key: `factory-deliver:${commit}`,
    });
    return { next: "deliver" };
  });

export const verify = workflow("components-verify")
  .input(changeInput)
  .do(async (input) => {
    const checks = await run.invoke<Checks>("components-gates", input);
    const review = checks.passed ? await run.invoke(designReview, input) : null;
    return run.invoke(verdict, { ...input, checks, review });
  });
```

### The baseline decision

Save this as `.foundry/marbles/_components/baseline.ts`. The verdict starts
it when `visual` is the only failing gate and the gates collected at least
one screenshot. The change may be exactly what the task asked for, or the
story may be new and have no baseline yet. Only a person can say. A
`visual` failure with no screenshots, such as no story matching `--grep` or
a missing browser, goes back to the task instead. The approval sits alone in its step, so nothing runs
twice when the step replays after the answer.

```ts
import { feed, run, step, workflow, worktree } from "@foundry.sh/marbles";
import { z } from "zod";
import { sendBack } from "../_factory/revise";

const candidate = z.object({
  branch: z.string(),
  commit: z.string(),
  component: z.string(),
  evidence: z.string(),
  task: z.string(),
});
const decided = candidate.extend({ approved: z.boolean(), note: z.string() });

const approve = step("components-baseline-approve")
  .input(candidate)
  .do(async ({ commit, component, evidence }) => {
    const answer = await run.ask.approval({
      body: `Only the visual gate failed for ${component} at ${commit}. The screenshots are in artifact version ${evidence}. Approve to accept the new screenshots: Marbles commits them on the branch and verifies again. Reject to send the change back to the builder.`,
      title: `Accept the new ${component} baseline at ${commit.slice(0, 8)}?`,
    });
    return { approved: answer.approved, note: answer.note ?? "" };
  });

const update = step("components-baseline-update")
  .input(decided)
  .config({ timeout: "20m" })
  .do(async ({ approved, branch, commit, component, note, task }) => {
    if (!approved) {
      await sendBack(task, `Visual change to ${component} declined: ${note}`);
      return { updated: false };
    }
    await using wt = await worktree.create({ branch, reuse: true });
    if ((await wt.git.head()) !== commit) {
      throw new Error("The branch moved after the baseline was approved.");
    }
    await wt.exec(["bun", "install", "--frozen-lockfile"]);
    await wt.exec(["npx", "storybook", "build"]);
    await wt.exec([
      "npx",
      "playwright",
      "test",
      "--project=visual",
      "--grep",
      component,
      "--update-snapshots",
    ]);
    await wt.exec(["git", "add", "--", "*-snapshots/*.png"]);
    await wt.exec([
      "git",
      "commit",
      "-m",
      `Accept ${component} visual baseline`,
    ]);
    const head = await wt.git.head();
    await feed.post({
      caption: `Approved from ${commit.slice(0, 8)}. Verifying ${head.slice(0, 8)}.`,
      title: `${component} baseline updated`,
    });
    await run.enqueue(
      "components-verify",
      { branch, commit: head, component, task },
      { key: `components-verify:${head}` }
    );
    return { commit: head, updated: true };
  });

export const baseline = workflow("components-baseline")
  .input(candidate)
  .next(approve)
  .next(update);
```

### Intake, build, and dispatch

Save this as `.foundry/marbles/components.ts`. Marbles skips names that
start with `_`, so of the new files only this one is discovered. It
re-exports the helpers, which registers them, so `components-gates`,
`components-verify`, and `components-baseline` can be started by name.

```ts
import {
  agent,
  bail,
  observe,
  run,
  step,
  TaskError,
  tasks,
  workflow,
  worktree,
} from "@foundry.sh/marbles";
import { z } from "zod";
import { baseline as baselineWorkflow } from "./_components/baseline";
import { gates as gatesStep } from "./_components/gates";
import { verify as verifyWorkflow } from "./_components/verify";
import { brief } from "./_factory/work";

export const gates = gatesStep;
export const verify = verifyWorkflow;
export const baseline = baselineWorkflow;

const componentName = /^[A-Z][A-Za-z0-9]*$/;
const workInput = z.object({ task: z.string() });
const branchOf = (task: string): string => `components/${task}`;

export const request = step("components-request")
  .input(
    z.object({
      component: z.string().regex(componentName),
      criteria: z.string(),
    })
  )
  .do(async ({ component, criteria }) => {
    const known = await tasks.list({
      metadata: { component },
      tags: { all: ["components"] },
    });
    const open = known.items.find((task) => task.settledAt === null);
    if (open) {
      return { task: open.id };
    }
    const task = await tasks.create({
      description: criteria,
      metadata: { component },
      tags: ["components"],
      title: `Build the ${component} component`,
    });
    return { task: task.id };
  });

const builder = agent({
  name: "component-builder",
  prompt:
    "Build the component the task names under src/components/<Name>. Use only design tokens from src/tokens. Write a story for every state and variant, unit tests for its behavior, and an accessible name for every control. Address every finding from the last attempt. Never run Playwright with --update-snapshots and never edit files in a -snapshots folder. Commit your work. Do not push.",
});

export const build = step("components-build")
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
    const touched = await wt.exec(["git", "diff", "--name-only", start, head]);
    if (touched.stdout.includes("-snapshots/")) {
      return bail("The builder edited a visual baseline.");
    }
    return head;
  });

export const change = workflow("components-change")
  .input(workInput)
  .do(async ({ task }) => {
    const commit = await run.invoke(build, { task });
    const component = (await tasks.get(task))?.metadata.component;
    if (typeof component !== "string" || !componentName.test(component)) {
      throw new Error(`Task ${task} has no valid component name.`);
    }
    return run.invoke(verify, {
      branch: branchOf(task),
      commit,
      component,
      task,
    });
  });

async function claim(id: string, revision: number): Promise<void> {
  try {
    await tasks.start(id, { expectedRevision: revision, requireReady: true });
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

export const dispatchComponents = observe(tasks, async () => {
  const ready = await tasks.ready({ tags: { all: ["components"] } });
  for (const task of ready.items) {
    const attempt = Number(task.metadata.attempts ?? 0);
    await run.enqueue(
      change,
      { task: task.id },
      { key: `components-change:${task.id}:attempt-${attempt}` }
    );
    await claim(task.id, task.revision);
  }
});

export const componentFailures = observe(
  run,
  async (event) => {
    const view = await run.get(event.data.runId);
    const input = view?.input as { task?: string } | undefined;
    if (!(view?.name.startsWith("components-") && input?.task)) {
      return;
    }
    const task = await tasks.get(input.task);
    if (!task || task.metadata.failedRun === view.id) {
      return;
    }
    await tasks.update(task.id, {
      metadata: {
        attempts: Number(task.metadata.attempts ?? 0) + 1,
        failedRun: view.id,
        failure: `${view.name}: ${view.error ?? "failed"}`,
      },
      tags: ["needs-owner"],
    });
  },
  { types: ["run.cancelled", "run.failed"] }
);
```

The build step checks the builder's commit with Git, not with another model.
If any changed path is inside a `-snapshots` folder, the step returns
`bail(...)`: the run fails at once, without a retry, and the failure observer
marks the task `needs-owner`.

## Observing it

- **Feed.** Each check posts one entry, titled with the component, the
  result, and the short commit, and linked to its evidence. Design rule
  breaches and baseline updates post their own entries.
- **Evidence.** Each version of **Component evidence** holds
  `summary.md`, one `logs/<gate>.txt` per gate that ran, Playwright diff
  images under `diffs/`, and screenshots for stories with no baseline under
  `new/`. Its metadata names the commit, component, and
  task. Read a file with `marbles artifacts get <id> --file summary.md`.
- **Runs.** `marbles list` shows the exported definitions and observers.
  Each stage is its own run: `components-change`, `components-verify`,
  `components-baseline`, and `factory-deliver`. Each takes the task id as
  input, so `run.get(id)` leads back to the task.
- **Tasks.** `marbles tasks list --tag components` shows the backlog. The
  task's metadata holds `attempts`, the last `findings`, and `failedRun`.

## Where people decide

There are two approvals, and each names the commit it covers.

| Decision | Asked by | What they see | On reject |
| --- | --- | --- | --- |
| Accept a new visual baseline | `components-baseline-approve` | The component, the full commit, and the artifact version holding the screenshots. | `sendBack` puts the note on the task and reopens it for the builder. |
| Ship the commit | `factory-approve`, from the factory | The branch, the commit, and the evidence version. | The factory's `sendBack` reopens the task with the note. |

Open the screenshots before you accept a baseline. Files under `diffs/`
show what changed from the current baseline. Files under `new/` are first
baselines for stories that had none; there is nothing to compare them with,
so judge them against the design. The question is "is this what the task
asked for?", and only the task and the pictures answer it.
After you accept, the new baseline is its own commit. It goes through every
gate again, and the ship approval names that new commit.

The design reviewer never approves anything. Its findings send work back;
its silence only lets the work reach a person.

## Failure and recovery

- **A gate fails.** The verdict sends the gate names and the evidence
  version back to the task. The task reopens, the dispatcher sees it ready
  again, and the next attempt gets its own key. After three attempts the
  factory's `sendBack` tags the task `needs-owner` and stops.
- **A run throws.** `componentFailures` records the run id on the task,
  counts the attempt, and tags it `needs-owner`. Tagging replaces `components`, so the dispatcher
  stops picking it up. Fix the cause, then run
  `marbles tasks update <id> --tag components --status open`.
- **Duplicate events.** Every launch is keyed: by attempt for builds, by
  commit for verification, baselines, and delivery. A redelivered event or a
  restarted observer gets the existing run back.
- **Waiting on a person.** Both approvals suspend their run durably. A
  suspended run frees its pool slot and survives restarts and reloads.
- **The branch moves.** The baseline update and the factory's ship step both
  check that the branch still points at the approved commit, and fail if it
  does not.

This example does not prove that a component is usable. The gates prove it
builds, passes its tests, matches its approved screenshots, and has no
violations axe can detect. Axe finds only part of what an accessibility
review would. Keep a person's review of keyboard and screen reader behavior
in your acceptance criteria.

## Run and adapt it

You need everything the [Software Factory](software-factory.md#before-you-start)
needs, plus Storybook, Playwright with `visual` and `a11y` projects and its
browsers installed (`npx playwright install`), `@axe-core/playwright`,
Stylelint with `color-no-hex`, and a `docs/design-system.md` the reviewer
can read. Install each as a dev
dependency so `npx` runs the local copy.

```sh
marbles trigger components-request --input '{"component":"Button","criteria":"Primary, secondary and ghost variants. Disabled and loading states. Visible focus ring. 44px minimum target."}'
marbles start
marbles tasks list --tag components
```

`marbles start` keeps the dispatcher running. Answer approvals in the
dashboard: run `marbles` and open the Feed.

Ways to adapt it:

- **Run the gates in a sandbox.** Declare
  `sandbox({ mount: ".", network: "none" })` with an image that has your
  browsers, and run the gate commands through it. Use this for untrusted
  component requests.
- **Add a gate per rule you keep repeating.** When a review finds the same
  problem twice, turn it into a command, such as a bundle size limit or a
  lint rule, and add it to `gatesFor`.
- **Skip the review for small changes.** Add a `size` to the task metadata
  and skip `designReview` when the change touched only tests or stories.
- **Start from a design.** Have a [design
  lifecycle](https://francois-esquire.github.io/foundry/marbles/use-cases/design) step create the `components` task,
  with the accepted design and its decisions in the description.
- **Feed it from Figma.** The [token sync](https://francois-esquire.github.io/foundry/marbles/use-cases/design/sync)
  page proposes token updates; tag its follow-ups `components` to rebuild
  the affected components.
