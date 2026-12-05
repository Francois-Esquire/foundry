---
title: Feed
description: Publish run milestones, human-readable results, linked artifact versions, and live logs to the Marbles dashboard Feed during execution.
---

The **Feed** is the dashboard view where people follow what automations did,
read summaries, inspect published artifacts, and answer `run.ask` prompts.
Import `feed` from `@foundry.sh/marbles` to publish entries and logs from any
active run.

## Posting to the Feed

| Method | Behavior |
| --- | --- |
| `feed.milestone(entry)` | Records a progress milestone on the active run's Feed timeline. |
| `feed.result(entry)` | Records a human-readable outcome without declaring a separate artifact. |
| `feed.artifact(def, files, entry?)` | Writes a new version of `def` and posts a Feed result linked to that exact version. |
| `feed.log(...args)` | Logs to the active run stream (with `.debug`, `.info`, `.warn`, `.error`); falls back to host logging outside a run. |

`feed.milestone`, `feed.result`, and `feed.artifact` require an active run and
throw if called outside one.

## Publishing an artifact to the Feed

`feed.artifact(definition, files, entry?)` connects durable file storage with
a readable dashboard summary:

```ts
import { artifact, feed, step, workspace } from "@foundry.sh/marbles";

export const inventories = artifact({
  name: "Project inventory",
  type: "text/markdown",
});

export const inventoryReport = step("inventory-report").do(async () => {
  const files = await workspace.current.files();
  const body = `Found ${files.length} files.`;
  const version = await feed.artifact(
    inventories,
    { "inventory.md": `# Project inventory\n\n${body}\n` },
    { title: "Project inventory", body }
  );
  return {
    files: files.length,
    artifactId: version.artifactId,
    version: version.id,
  };
});
```

- The Feed does not automatically inline every file written to the artifact;
  supply `body` when readers need a readable summary right in the dashboard.
- During replay (after `run.ask` or pause), a managed `feed.artifact(...)` call
  returns its recorded version rather than creating a duplicate version.

## Choosing between `return`, `artifact.write`, and `feed`

| Form | Use it for | Posts to Feed? |
| --- | --- | --- |
| `return { ... }` | JSON consumed by parent steps or callers. | No |
| `myArtifact.write(...)` | Machine-readable state or files for later runs. | No |
| `feed.milestone({ title, body? })` | Checkpoints during a long run. | Yes |
| `feed.result({ title, body })` | Readable summary for a person. | Yes |
| `feed.artifact(def, files, { body })` | Versioned files plus a readable summary linked to that exact version. | Yes |

See [Artifacts](/marbles/core/artifacts) for reading and sharing versioned
outputs across runs, or continue to [Agents](/marbles/core/agents).
