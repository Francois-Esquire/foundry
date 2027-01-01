---
title: Marbles Feed
description: Publish run milestones, human-readable results, linked artifacts, and live logs to the Marbles dashboard Feed during execution.
sidebar:
  label: Feed
date: 2026-12-04
lastModified: 2027-01-01
---

The **Feed** is the dashboard view where people follow what automations did,
read summaries, inspect published artifacts, and answer `run.ask` prompts.
Import `feed` from `@foundry.sh/marbles` to publish entries and logs from any
active run.

## Posting to the Feed

| Method | Behavior |
| --- | --- |
| `feed.post({ title, caption? })` | Records a human-readable outcome on the active run's Feed timeline. |
| `feed.post({ title, milestone: true })` | Records the entry as a progress milestone instead of a result. |
| `feed.post({ title, artifact })` | Links the entry to an artifact: a declared artifact, or the `artifact` word for the run's own. |
| `feed.log(...args)` | Logs to the active run stream (with `.debug`, `.info`, `.warn`, `.error`); falls back to host logging outside a run. |

`feed.post` takes one entry object. `title` is required. `caption`,
`milestone`, `artifact`, `images`, `video`, `media`, and `key` are optional.
It returns a promise, so `await` it. It requires an active run and rejects if
called outside one.

## Publishing an artifact to the Feed

Write the files with `artifact.write(definition, files)`, then pass the same
definition to `feed.post`. The entry links what the artifact holds at that
moment, which connects durable file storage with a readable dashboard summary:

```ts
import { artifact, feed, step, workspace } from "@foundry.sh/marbles";

export const inventories = artifact({
  name: "Project inventory",
  type: "text/markdown",
});

export const inventoryReport = step("inventory-report").do(async () => {
  const files = await workspace.files();
  const caption = `Found ${files.length} files.`;
  await artifact.write(inventories, {
    "inventory.md": `# Project inventory\n\n${caption}\n`,
  });
  await feed.post({ artifact: inventories, caption, title: "Project inventory" });
  return { files: files.length };
});
```

- To post the run's own artifact, pass the word itself:
  `feed.post({ artifact, title })`.
- `feed.post` rejects a declared artifact that has never been written. To link
  an earlier write instead of the latest one, pass the version record that
  write returned.
- The Feed does not automatically inline every file written to the artifact;
  supply `caption` when readers need a readable summary right in the dashboard.
- During replay (after `run.ask` or pause), `artifact.write(...)` inside a run
  returns what it recorded rather than writing a duplicate, and
  `feed.post` reuses the artifact link it recorded.

## Choosing between `return`, `artifact.write`, and `feed`

| Form | Use it for | Posts to Feed? |
| --- | --- | --- |
| `return { ... }` | JSON consumed by parent steps or callers. | No |
| `myArtifact.write(...)` | Machine-readable state or files for later runs. | No |
| `feed.post({ title, milestone: true })` | Checkpoints during a long run. | Yes |
| `feed.post({ title, caption })` | Readable summary for a person. | Yes |
| `artifact.write(def, files)` then `feed.post({ artifact: def, title, caption })` | Saved files plus a readable summary linked to them. | Yes |

See [Artifacts](/marbles/core/artifacts) for reading and sharing saved
outputs across runs, or continue to [Agents](/marbles/core/agents).
