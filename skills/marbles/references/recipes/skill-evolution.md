# Recipe: Skill Evolution

> Generated for offline use from `apps/documentation/marbles/use-cases/evaluations/skills.md`. Do not edit this copy; edit the documentation and run `bun run --cwd apps/marbles knowledge:sync`.

Handwritten and agent-written skills need the same evidence. Test whether a
skill helps on its intended tasks, stays out of unrelated work, and avoids
known failures. Also test combinations you actually deploy; two useful skills
can give conflicting instructions.

## Run a small review check

This example checks whether a reviewer finds an ignored write error and
leaves the clean case alone. It compares a declared skill with no declared
skill. It is a wiring example with two fixtures, not proof of review quality.

Install [Marbles and a CLI provider](https://francois-esquire.github.io/foundry/marbles/get-started/installation) plus
`zod@4.4.3`. Create `skills/review/SKILL.md` in the automation project:

```md
---
name: review-write-errors
description: Review code that writes files and reports completion.
---

Trace write failures to the caller. Report an ignored-write-error when code
swallows the failure and still reports success. Do not flag a write whose
rejection reaches the caller. Cite the line that supports each finding.
```

Create `.foundry/marbles/_eval/evaluate.ts`:

<details>
<summary>Complete evaluate.ts</summary>

```ts
import { createHash } from "node:crypto";
import {
  agent,
  artifact,
  feed,
  run,
  type SessionRef,
  type SessionReply,
  step,
  workspace,
} from "@foundry.sh/marbles";
import { z } from "zod";

const cases = [
  {
    code: 'await saveFile("result.txt", text).catch(() => {});\nreturn "saved";',
    expected: ["ignored-write-error"],
    id: "ignored-failure",
  },
  {
    code: 'await saveFile("result.txt", text);\nreturn "saved";',
    expected: [],
    id: "propagated-failure",
  },
];
const findings = z.object({
  findings: z.array(z.object({ evidence: z.string(), rule: z.string() })),
});
const trials = artifact({
  name: "Skill evaluation trials",
  type: "application/json",
});
const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

type TrialResult = { id: string; elapsedMs: number } & (
  | {
      passed: boolean;
      output: z.infer<typeof findings>;
      session: SessionRef;
      usage: SessionReply["usage"];
    }
  | { passed: false; error: string }
);

export const evaluateSkill = step("skill-eval")
  .input(
    z.object({
      model: z.string().min(1).optional(),
      provider: z.enum(["codex", "claude-code"]),
      variant: z.enum(["baseline", "candidate"]),
    })
  )
  .config({ timeout: "5m" })
  .do(async (input) => {
    const manifest =
      input.variant === "candidate"
        ? ((await workspace.readText("skills/review/SKILL.md")) ?? "")
        : "";
    if (input.variant === "candidate" && !manifest.trim()) {
      throw new Error("The candidate skill is empty.");
    }
    const selected = manifest ? [{ manifest }] : [];
    const reviewer = agent({
      model: input.model,
      name: `eval-reviewer-${digest(JSON.stringify([input, manifest]))}`,
      prompt:
        "Review only the supplied code. Use the supplied skill when applicable. Report ignored-write-error if a failed save is swallowed and success is still returned. Return no findings for code that propagates the failure. Assume saveFile rejects on failure. Do not use tools or edit files.",
      provider: input.provider,
      skills: selected,
    });
    const results: TrialResult[] = [];
    for (const fixture of cases) {
      const started = Date.now();
      try {
        const session = await reviewer.session();
        const reply = await session.generate(fixture.code, {
          output: findings,
        });
        const { output } = reply;
        const actual = output.findings.map((finding) => finding.rule).sort();
        const passed =
          JSON.stringify(actual) ===
            JSON.stringify([...fixture.expected].sort()) &&
          output.findings.every((finding) => finding.evidence.trim());
        results.push({
          elapsedMs: Date.now() - started,
          id: fixture.id,
          output,
          passed,
          session: session.ref,
          usage: reply.usage,
        });
      } catch (error) {
        if (run.signal?.aborted) {
          throw error;
        }
        results.push({
          elapsedMs: Date.now() - started,
          error: String(error),
          id: fixture.id,
          passed: false,
        });
      }
    }
    const passed = results.every((result) => result.passed);
    const version = await artifact.write(trials, {
      "cases.json": JSON.stringify(cases, null, 2),
      "skill.md": manifest || "No declared skill in this baseline.",
      "trial.json": JSON.stringify(
        {
          input,
          passed,
          results,
          runId: run.id,
          skillDigest: manifest ? digest(manifest) : null,
          suiteDigest: digest(JSON.stringify(cases)),
        },
        null,
        2
      ),
    });
    await feed.post({
      artifact: trials,
      caption: results
        .map(
          (result) => `- ${result.id}: ${result.passed ? "passed" : "failed"}`
        )
        .join("\n"),
      title: `Skill evaluation: ${input.variant} ${passed ? "passed" : "failed"}`,
    });
    return { passed, versionId: version.id };
  });
```

</details>

Then create `.foundry/marbles/skill-evals.ts`:

```ts
export { evaluateSkill } from "./_eval/evaluate";
```

Run each variant with the same provider and model. Omitting `model` uses
that provider's default:

```sh
marbles trigger skill-eval --input '{"variant":"baseline","provider":"codex"}'
marbles trigger skill-eval --input '{"variant":"candidate","provider":"codex"}'
```

Each completed run writes the `Skill evaluation trials` artifact with the exact
skill text, cases, replies, grades, session references, and reported usage.
The `feed.post(...)` call that follows posts a Feed summary of which cases passed
or failed. Read that summary to spot failures; use the artifact files for the
detailed comparison. [Artifacts](../primitives.md#artifacts) and the [Feed](https://francois-esquire.github.io/foundry/marbles/core/runtime/feed)
explains why both are retained.
Compare the returned version IDs; the latest version alone is not the pair.
A completed run can contain failed cases. Read `passed` and the case results.
A timeout or cancellation can stop the step before that write. Include those
failed runs when comparing results.

The grader checks rule IDs and requires evidence text. A person must still
check whether that evidence is valid. The example does not test repository
navigation or tool use. CLI configuration and repository instructions remain
part of the environment, including in the baseline. Use isolated fixtures
and controlled permissions for a stronger comparison. The no-tools instruction
is a prompt; enforce restrictions through [session controls](https://francois-esquire.github.io/foundry/marbles/reference/operations/agent-sessions)
when the evaluation requires them.

## Capture the skill you actually tested

The step reads `SKILL.md` when the run starts and constructs a `defineSkill`
from those bytes. The [skill resolver](https://github.com/Francois-Esquire/foundry/blob/main/apps/marbles/src/lib/managers/skills.ts)
caches content-backed skills by their contents. This avoids reusing a stale
directory-based skill after a file edit.

The example tests a single-file skill. For a skill with scripts or references,
capture those files too and pass them as `defineSkill({ manifest, files })`.
Hash and retain the whole set. Alternatively, start a fresh process that loads
the pinned directory. Recreating `skills.none().add(path)` in a running host
does not refresh its cached directory recipe.

## Improve a skill from failures

Give an improvement agent a failed case, its transcript, the expected result,
and the current skill. Ask it to propose a small change and explain why the
change should fix the failure. Keep the patch on a branch or in a candidate
directory, separate from the active skill.

Run the candidate against the full regression suite and held-out cases. Test
the skill alone, without it, and with the other skills normally selected.
Include cases where it should not apply. Inspect false positives and tool
use as well as successful outputs.

A person reviews the evidence and adopts a specific version. Preserve the
baseline and the reason for promotion or rejection. This is the self-improvement
loop: agents propose and test changes, while the owner controls what becomes
active. Bound attempts and model calls so an unsuccessful change ends in a
handoff instead of endless rewrites.

Findings the [factory reviewer](software-factory.md#close-the-loop)
recorded on tasks can supply these failure cases. Next, [monitor the skill file](evaluation.md#run-checks-when-files-change)
to rerun the check after edits.
