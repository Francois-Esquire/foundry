---
title: Marbles Artifacts
description: Declare, write, and read named Marbles outputs that persist across runs, temporary Git worktrees, and sandbox containers.
sidebar:
  label: Artifacts
date: 2026-12-04
lastModified: 2027-01-01
---

An `artifact` is a named output that keeps its files and their history, backed by
[Artifacts](https://github.com/Francois-Esquire/foundry/blob/main/packages/artifacts/README.md).
Use artifacts for reports, verification evidence, generated files, and saved
state that must outlive a temporary Git worktree, sandbox container, or single
run.

Exports in this pillar: `artifact`.

## Declare and write an artifact

```ts
import { artifact, step, workspace } from "@foundry.sh/marbles";

export const weeklyReport = artifact({
  name: "Weekly report",
  type: "text/markdown",
});

export const writeReport = step("write-report").do(async () => {
  const files = await workspace.files();
  await weeklyReport.write({
    "report.md": `# Weekly report\n\nTracked ${files.length} files.\n`,
  });
  return { files: files.length };
});
```

- **Stable identity across runs.** Identity derives from the workspace and
  declared `name`. Keeping `name` stable means each run writes to the same
  artifact rather than creating an unrelated record.
- **Publish to the dashboard Feed.** Pass the artifact to
  [`feed.post({ artifact: weeklyReport, title, caption })`](/marbles/core/runtime/feed)
  when you want a summary entry in the dashboard Feed linked to what you just
  wrote. The post appears in the Feed, not in `marbles artifacts list`.
- **Provenance.** Writes inside a run automatically record the owning run and
  session IDs in metadata.

## The run's artifact

Every run has an artifact of its own, shared by all of its steps and created
on first write. The `artifact` word reads and writes it directly, so a step
that only needs to keep a file does not declare anything:

```ts
import { artifact, feed, step, workspace } from "@foundry.sh/marbles";

export const inventory = step("inventory").do(async () => {
  const files = await workspace.files();
  await artifact.write("inventory.md", `Tracked ${files.length} files.\n`);
  await feed.post({ artifact, title: "Inventory" });
  return { files: files.length };
});
```

| Member | Behavior |
| --- | --- |
| `artifact.write(path, content)` | Writes one file to the run's artifact. |
| `artifact.write(files)` | Writes several files, merged with what earlier steps wrote. |
| `artifact.read(path)`, `artifact.readText(path)` | Reads a file as bytes or text. `undefined` when the file is absent. |
| `artifact.files()` | Lists the paths written so far. |
| `artifact.id` | The artifact's ID, or `null` outside a run. |
| `artifact.populated` | `true` once the run has written to it. |
| `artifact.latest()` | `{ version, text(path), bytes(path) }` for the run's artifact, or `undefined` before the first write. |
| `artifact.get()` | The stored artifact record, or `null` when there is none yet. |

`artifact.write` requires an active run. The readers return empty results
outside one.

## Read an artifact across runs

Read what was last written with `.latest()`:

```ts
const latest = await weeklyReport.latest();
if (latest) {
  const markdown = await latest.text("report.md");
  const rawBytes = await latest.bytes("report.md");
}
```

`latest()` returns `undefined` before the first write. You work with the
current content unless you name a version. Every write also returns a version
record with an `id`. Pass that ID between steps (for example from
verification to approval) when downstream work must inspect exact evidence
rather than whatever was written most recently.

## Static helpers

`artifact` also exposes static helpers for reading or managing artifacts by
reference or version ID:

- `artifact.create(...)`
- `artifact.get(ref)`
- `artifact.latest(ref)`
- `artifact.listContents(ref)`
- `artifact.getContent(versionId)`
- `artifact.readFile(versionId, path)`
- `artifact.readRoot(versionId)`
- `artifact.write(def, files, options?)`

## Storage and events

Artifact content lives in `$FOUNDRY_ROOT/artifacts/<scope>/blobs/` (default
`~/.foundry/artifacts/`, overridable via `FOUNDRY_ARTIFACTS_DIR`), separate from
workspace run and session records in `marbles/marbles.db`.

Read a file's current content from the CLI with
`marbles artifacts get <id> --file <path>`. See the
[CLI reference](/marbles/reference/cli#resource-commands).

`artifact` is observable via [`observe(artifact, ...)`](/marbles/core/triggers/observers)
for `artifact.created`, `artifact.written`, `artifact.shared`, and
`artifact.unshared`:

```ts
import { artifact, feed, observe } from "@foundry.sh/marbles";

export const watchArtifacts = observe(
  artifact,
  (event) => {
    feed.log("Artifact event:", event.type, event.data.artifactId);
  },
  { types: ["artifact.created", "artifact.written"] }
);
```

Next: [Configuration](/marbles/core/configuration).
