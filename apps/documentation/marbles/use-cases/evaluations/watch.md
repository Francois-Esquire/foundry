---
title: Watch Skills for Regressions
description: Trigger a Marbles skill evaluation via a file monitor when SKILL.md changes while keeping observations and results separate.
sidebar:
  label: Run checks when files change
date: 2026-11-12
lastModified: 2027-01-01
---

After the [manual skill check](/marbles/use-cases/evaluations/skills) works,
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

## Keep the observation and result distinct

The monitor detects a change. The evaluation reads the skill when its run
starts and records the digest of that snapshot. An edit between detection
and execution may mean it tests a newer version. Use the report's digest
when comparing results, and enqueue immutable snapshots if every intermediate
edit must be tested.

Keep reports outside the watched path so writing a result cannot trigger
another evaluation. For a larger skill, watch its scripts and references too.
For suite or prompt edits, extend the watched paths; editing the TypeScript
modules themselves starts the Marbles process's next engine generation on its own.

## Add recurrence deliberately

A scheduled trial can catch provider changes even when files stay the same.
Export `export const dailyEval = schedule(evaluateSkill.with({ variant: "candidate", provider: "codex" })).every("1d")`
to the module and import `schedule` when that recurring cost is useful. Rerun
the baseline under the same conditions before attributing a score change to
the skill.

Cap cases, per-step timeout, and improvement attempts. A monitor's polling
interval does not limit all manually or independently launched trials. Use
one dispatch path or coordinate claims before adding several producers.
A launch can be delivered twice; a failed trial is not automatically
relaunched just because its files are unchanged. See [Monitors](/marbles/core/triggers/monitors#launch-work-from-a-change).

This loop reports evidence. It does not rewrite the watched skill or adopt
an improvement automatically. Feed its failures into the
[reviewed improvement loop](/marbles/use-cases/evaluations/skills#improve-a-skill-from-failures).
