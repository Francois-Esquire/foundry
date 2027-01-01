---
title: Works Modules & Samples
description: Inspect a Works Module's files, build an immutable release in a sandbox, and explore the Documents and Sheets examples in Foundry.
sidebar:
  label: Modules & samples
date: 2026-12-05
lastModified: 2027-01-01
---

In Foundry Works, every application capability is packaged as an Artifact-backed **Module** managed through `@foundry/modules`.

## On-disk layout

Each Module's local files live under `~/.foundry/modules/<moduleId>/`:

```text
~/.foundry/modules/
  .library/
    artifacts.json          immutable Artifact index
    blobs/                  content-addressed blobs
  <moduleId>/
    source/                 editable workspace files mirrored from saved source
    artifact/               checked-out immutable release mounted read-only into the runtime
    data/                   persistent private app data mounted read-write across runs
```

- **Drafts & editing**: the Source tab uses `@pierre/trees` for folder navigation and `@pierre/diffs` for editing and reviewing drafts against saved source. Saving source does not replace the currently built release; stale saves or builds fail rather than silently overwriting newer edits.
- **Sandboxed builds**: building a release takes a source snapshot into a Microsandbox VM with no host mounts and no vault credentials. It installs, generates, typechecks, and builds before publishing a new immutable Artifact release.
- **Persistent data**: `data/` is preserved across runs by default unless the Module manifest sets `persistence.files` to `"none"`.

## Sample Modules in this repository

The `modules/` workspace directory holds the first wave of Works Modules and their shared kit:

| Package | Location | What it provides |
| --- | --- | --- |
| `@foundry/agentic-kit` | `modules/agentic-kit/` | Shared MIT runtime relay, draft/artifact client, command lifecycle, and Agentic Plane UI used by Works editor Modules. |
| `@foundry/documents` | `modules/documents/` | Standalone Markdown editor Module with host-registered workflows. |
| `@foundry/sheets` | `modules/sheets/` | React workbook editor Module with named sheets, cross-sheet formulas calculated by HyperFormula, and agentic command previews. |

`@foundry/documents` and `@foundry/sheets` each build their own `.module.json` artifact (for example, `bun run --cwd=modules/sheets build` writes `dist/sheets.module.json`), while `@foundry/agentic-kit` is the shared source library package they import. All three packages run their own Vitest and typecheck suites through Turborepo.
