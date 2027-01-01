---
title: Marbles Durable & Bail
description: Use durable() to reuse completed work across Marbles retries and restarts, and bail() to stop retrying when another attempt won't help.
sidebar:
  label: Durable & bail
date: 2026-12-04
lastModified: 2027-01-01
---

Two compact runtime helpers control how failures and repeated executions behave
inside your callbacks: `durable` retains successful work across retries and
restarts, and `bail` stops a step immediately without retrying.

## `durable`

`durable([name,] work, deps?)` executes `work()` and retains its successful
JSON result under a deterministic key derived from the workspace, owning
callback frame, optional `name`, callback source, and `deps`:

```ts
import { durable, run, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const release = step("release")
  .input(z.object({ tag: z.string() }))
  .config({ retry: { maxAttempts: 3 } })
  .do(async ({ tag }) => {
    const changelog = await durable(
      "generate-changelog",
      async () => {
        const res = await run.exec(["git", "log", "--oneline", "-n", "20"]);
        return res.stdout;
      },
      [tag]
    );

    await run.exec(["gh", "release", "create", tag, "--notes", changelog]);
    return { tag, published: true };
  });
```

If `gh release create` fails and the step retries, `durable` returns the
stored changelog without running `git log` again.

### When to use `durable`

- **Inside steps with `retry`.** Keep expensive reads, model calls, or lookups
  from repeating when a later line throws and triggers a retry.
- **Inside callback schedules (`schedule("name").every(...).do(...)`).** Retain
  results across scheduled executions and engine generations.
- **Inside `observe(...)` handlers.** Guard repeatable work against handler
  retries on throw or timeout.

### Rules for `durable`

- **Keys outlive the run.** The key does not include the run, so a later run
  of the same step with the same `deps` reuses the stored value. Include
  `run.id` in `deps` for a value that should last one run only.
- **JSON dependencies and results.** `deps` must be an array of JSON-serializable
  values, and `work` should return plain JSON.
- **Stable callback source.** Do not pass `.bind(...)` or native functions.
  Pass an arrow function or named function so Marbles can hash its source.
- **Optional `name`.** Pass a non-blank name (such as `"fetch-pr"`) when calling
  `durable` in a loop or whenever two blocks have identical source.
- **Only successes are retained.** If `work()` throws, nothing is cached and
  the next retry executes it again.

## `bail`

Return `bail(reason)` from a step's `.do()` body to fail the step immediately
without triggering its `retry` policy:

```ts
import { bail, run, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const build = step("build")
  .input(z.object({ target: z.string() }))
  .output(z.object({ ok: z.boolean() }))
  .config({ retry: { maxAttempts: 3 } })
  .do(async ({ target }) => {
    const res = await run.exec(["bun", "run", "build", "--filter", target], {
      throwOnError: false,
    });
    if (res.exitCode === 2) {
      // Permanent configuration error. Retrying will not help.
      return bail({ reason: "unknown-target", target });
    }
    if (res.exitCode !== 0) {
      // Transient failure. Allow the retry policy to run.
      throw new Error(res.stderr);
    }
    return { ok: true };
  });
```

- `bail(...)` skips `.output()` schema validation and fails the step on the
  spot.
- Throw a normal `Error` when you *want* the step's retry policy to apply;
  return `bail(...)` when retrying would only waste time or tokens.

Next: [Feed](/marbles/core/runtime/feed).
