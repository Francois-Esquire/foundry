---
title: Artifacts
description: Declare, write, and read named, versioned Marbles outputs that persist across runs, temporary Git worktrees, and sandbox containers.
---

An `artifact` is a named output with content versions, backed by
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
  const files = await workspace.current.files();
  const version = await weeklyReport.write({
    "report.md": `# Weekly report\n\nTracked ${files.length} files.\n`,
  });
  return { artifactId: version.artifactId, version: version.id };
});
```

- **Stable identity across runs.** Identity derives from the workspace and
  declared `name`. Keeping `name` stable means each run appends a new version
  to the same artifact rather than creating an unrelated record.
- **Publish to the dashboard Feed.** Call
  [`feed.artifact(weeklyReport, files, { title, body })`](/marbles/core/runtime/feed)
  when you want to both append an artifact version and post a linked summary
  entry in the dashboard Feed.
- **Provenance.** Writes inside a run automatically record the owning run and
  session IDs in metadata.

## Read versions across runs

Read the current version with `.latest()`, or read a pinned version ID so a
downstream step inspects the exact snapshot produced earlier:

```ts
const latest = await weeklyReport.latest();
if (latest) {
  const markdown = await latest.text("report.md");
  const rawBytes = await latest.bytes("report.md");
}
```

`latest()` returns `undefined` before the first write. Pass a specific version
ID between steps (for example from verification to approval) when downstream
work must inspect exact evidence rather than whatever version was written most
recently.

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

Artifact content lives in `$FOUNDRY_ROOT/artifacts/` (default
`~/.foundry/artifacts/`), separate from workspace run and session records in
`marbles/marbles.db`.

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
