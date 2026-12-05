---
title: Testing
description: Validate Marbles modules statically with marbles list and unit-test steps, workflows, and catalog exports in Vitest with in-memory stores.
---

You can verify Marbles automations without touching production branches or
spending model tokens at two levels: static validation with `marbles list`, and
fast unit tests using `@foundry.sh/marbles/lib`.

## Validate modules with `marbles list`

`marbles list` imports `.foundry/marbles/index.ts` and every discovered module,
checks configs, schemas, workflow trees, and trigger keys, and prints every
registered export without executing any step body:

```sh
marbles list
marbles list --json
```

Run `marbles list` after every edit to catch:

- Unexported steps, workflows, schedules, monitors, or observers (emits a load
  warning).
- Duplicate names or colliding schedule and monitor keys.
- Locked child keys missing from a parent `.input()` schema, or keys supplied
  in both children and literal input.
- Unknown concurrency pools or workspace-only `include`/`exclude` fields placed
  outside `index.ts`.

## Unit-test steps and workflows in Vitest

Import `Engine` and in-memory stores from `@foundry.sh/marbles/lib` to test
steps and workflows in Vitest without starting the daemon or writing to disk:

```ts
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { step, workspace } from "@foundry.sh/marbles";
import {
  Artifacts,
  Engine,
  MemoryArtifactStore,
  MemorySessionStore,
  Models,
} from "@foundry.sh/marbles/lib";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const countByExt = step("count-by-ext")
  .input(z.object({ extension: z.string() }))
  .do(async ({ extension }) => {
    const files = await workspace.current.files();
    return files.filter((file) => file.path.endsWith(extension)).length;
  });

describe("count-by-ext", () => {
  it("counts matching files in a fixture workspace", async () => {
    const fixtureDir = await mkdtemp(join(tmpdir(), "marbles-test-"));
    await writeFile(join(fixtureDir, "a.ts"), "export const a = 1;\n");
    await writeFile(join(fixtureDir, "b.ts"), "export const b = 2;\n");
    await writeFile(join(fixtureDir, "notes.md"), "# Notes\n");

    const engine = new Engine({
      artifacts: new Artifacts({ store: new MemoryArtifactStore() }),
      askable: false,
      containers: () => Promise.reject(new Error("no sandbox in unit test")),
      models: new Models(),
      root: fixtureDir,
      sessions: new MemorySessionStore(),
      workspaceId: "test-workspace",
    });
    engine.define(countByExt);

    await engine.start();
    try {
      const total = await engine.run<number>("count-by-ext", {
        extension: ".ts",
      });
      expect(total).toBe(2);
    } finally {
      await engine.stop();
      await engine.dispose();
      await rm(fixtureDir, { force: true, recursive: true });
    }
  });
});
```

## Verify catalog exports in tests

Use `collectCatalog` and `defineWorkspace` from `@foundry.sh/marbles/lib` to
verify that a module exports the exact workflows, triggers, and observers you
expect without running them:

```ts
import { collectCatalog, defineWorkspace } from "@foundry.sh/marbles/lib";
import * as weeklyModule from "./.foundry/marbles/weekly-review";

const catalog = collectCatalog(
  defineWorkspace({
    modules: [{ exports: weeklyModule, file: "weekly-review.ts" }],
  })
);
```

See [Embedding](/marbles/reference/embedding) for full `Engine` options and
custom store wiring.
