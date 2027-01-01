---
title: Marbles Steps
description: Declare typed, durable Marbles units with step("name", fn), .do(), and .exec(), complete with schemas, retries, and timeouts.
sidebar:
  label: Steps
date: 2026-12-04
lastModified: 2027-01-01
---

A `step` is the smallest unit of durable work in Marbles. Every exported step
registers in the catalog and can be triggered directly, scheduled, or composed
into a `workflow`.

## Declare a step

A step is a name plus a function:

```ts
import { run, step } from "@foundry.sh/marbles";

export const lint = step("lint", () => run.exec(["bun", "run", "lint"]));
```

`step("name", fn)` is the same as `step("name").do(fn)`. To add settings, chain
builder methods after the name and finish with `.do(fn)` or `.exec(cmd)`:

```ts
import { step } from "@foundry.sh/marbles";
import { z } from "zod";

export const summarize = step("summarize")
  .describe("Shown in the catalog and the dashboard launch form.")
  .input(z.object({ text: z.string() }))
  .output(z.object({ lines: z.number() }))
  .config({
    timeout: "5m",
    retry: {
      maxAttempts: 3,
      backoff: { kind: "exponential", initial: "2s", factor: 2, max: "30s" },
    },
  })
  .do((input) => ({
    lines: input.text.split("\n").length,
  }));
```

A step with no schema can state its input and output types as type arguments,
in either form:

```ts
import { step } from "@foundry.sh/marbles";

export const total = step<{ items: number[] }, number>(
  "total",
  ({ items }) => items.length
);

export const longest = step<{ items: number[] }, number>("longest").do(
  ({ items }) => Math.max(...items)
);
```

The type arguments are checked at compile time only: nothing validates the
input when the step runs, and they add nothing to a workflow's input schema.
Use `.input(schema)` to validate; a schema's types replace the type arguments.

- **Name every step.** `step` requires a name as its first argument.
- **Export to register.** Export every launchable step (`export const ...`).
  Internal helper steps used inside an exported workflow do not need to be
  exported.
- **Data-only callback.** `.do((input) => ...)` receives only validated input
  (including earlier results the schema names). Use ambient [`run`](/marbles/core/runtime/execution),
  [`feed`](/marbles/core/runtime/feed), and resources directly inside the body
  or any helper function it calls.
- **Schemas.** `.input(schema)` and `.output(schema)` accept Zod or any
  Standard Schema library. Declare `.input()` before `.do()` so `input` is
  typed. A step with no `.input()` that sits in a workflow chain receives the
  previous stage's result instead; see
  [Composition](/marbles/core/workflows/composition#what-each-stage-receives).
- **Plain JSON outputs.** Step results must be plain JSON so Marbles can
  persist and replay them. Return ISO strings instead of `Date`, and durable
  IDs (`session.ref`, artifact version ID, commit SHA) instead of live handles.
- **Per-step `.config()`.** Sets `timeout` (`"30s"`, `"10m"`, or milliseconds)
  and opt-in `retry` (`maxAttempts` includes the first attempt). Return
  [`bail(reason)`](/marbles/core/runtime/durability#bail) to fail immediately
  without retrying.

## One-command steps

When a step only runs one command, finish with `.exec(...)` instead of `.do()`:

```ts
import { step } from "@foundry.sh/marbles";
import { z } from "zod";

export const tests = step("tests").exec("bun test", { throwOnError: false });

export const addPackage = step("add-package")
  .input(z.object({ pkg: z.string() }))
  .exec("bun add $pkg");
```

The command string is parsed into argv tokens at load time and never passed
through a shell. `$pkg` substitutes one validated input key as a single
argument, so values containing spaces stay intact. The step returns
`{ exitCode, stdout, stderr }`, and a nonzero exit fails the step unless
`throwOnError: false`.

You can also compute the command array or options per run from `input`:

```ts
export const testIn = step("test-in")
  .input(z.object({ dir: z.string() }))
  .exec("bun test", (input) => ({ cwd: input.dir, throwOnError: false }));
```

Both callbacks may be async. Like `run.exec`, `.exec()` automatically executes
inside the active run's sandbox when one is configured (pass `sandbox: false`
to opt out).

## Hand a result to the next step

A step declares the earlier results it consumes in its `.input()` schema:

```ts
import { step, workflow, workspace } from "@foundry.sh/marbles";
import { z } from "zod";

const count = step("count-matching")
  .input(z.object({ extension: z.string() }))
  .output(z.object({ count: z.number() }))
  .do(async ({ extension }) => {
    const files = await workspace.files();
    return {
      count: files.filter((file) => file.path.endsWith(extension)).length,
    };
  });

const summarize = step("summarize-count")
  .input(z.object({ count: z.number(), extension: z.string() }))
  .output(z.string())
  .do(({ count, extension }) => `${count} files end in ${extension}`);

export const fileSummary = workflow("file-summary")
  .input(z.object({ extension: z.string() }))
  .next(count)
  .next(summarize);
```

Run `marbles trigger file-summary --input '{"extension":".ts"}'`.

A step with an `.input()` schema receives the keys it names from the previous
stage's output and from workflow input. Here `count-matching` returns
`{ count }`, which supplies `count`, and the workflow input supplies
`extension`.

Next: [Composition](/marbles/core/workflows/composition).
