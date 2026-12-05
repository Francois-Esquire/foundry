# Documents

A Foundry Works Module (`@foundry/documents`, module id `markdown-fixture`) for editing Markdown (`text/markdown`) artifacts with agentic inline/sweeping proposals and running host-registered workflows.

`@foundry/documents` is a private workspace package (`modules/documents`). Its build outputs a self-contained Module package at `dist/documents.module.json`.

## Public entry point

The package root (`.`, [`src/index.ts`](./src/index.ts)) exports two constants for host and test integration:

- `DOCUMENTS_PACKAGE_PATH` — `URL` pointing to `../dist/documents.module.json`
- `DOCUMENTS_MODULE_ID` — `"markdown-fixture"`

## Working on it

```sh
bun run build      # bundles Program, Views, SDK, and CSS into dist/documents.module.json
bun run test       # runs Vitest (src/test/, using happy-dom for editor UI tests)
bun run typecheck  # tsc --noEmit
bun run clean      # removes dist, .cache, .turbo, coverage
```

`src/test/package.test.ts` reads `dist/documents.module.json` and verifies strict import through `@foundry/modules`, so build before running tests (Turbo enforces this when running `bun run test` from the repository root).

## How it is put together

| Area | Location | Responsibility |
| --- | --- | --- |
| Manifest & packaging | [`foundry.module.json`](./foundry.module.json), [`src/build.ts`](./src/build.ts) | Declares capabilities, views (`editor` at `/`, `workflows` at `/workflows`), and `text/markdown` write-editor registration. `src/build.ts` bundles `outputs/program.js`, `outputs/sdk.js`, `outputs/view.{html,js}`, `outputs/agentic.css`, and `outputs/workflows.{html,js}` and encodes a frozen `1.0.0` Module package via `@foundry/modules` and `@foundry/artifacts`. |
| Program relay | [`src/program.ts`](./src/program.ts) | Bun HTTP/WebSocket server (`0.0.0.0`, `PORT ?? 3000`) built with `createModuleRelay` from [`@foundry/agentic-kit/program`](../agentic-kit/README.md). |
| Markdown model | [`src/document/`](./src/document/blocks.ts) | Block parser (`parseBlocks` in `blocks.ts`), strict Zod edit operations (`replace`, `insert`, `delete`, `create` in `change.ts`), and diff rendering helpers (`diff.ts`). |
| Editor session & UI | [`src/editor/`](./src/editor/session.ts), [`src/view.tsx`](./src/view.tsx) | `DocumentEditorSession` manages artifact binding, chunked reads, optimistic saves, watch updates and conflict banners (`keepMine` / `takeTheirs`), read-only Markdown reference loading (`DEFAULT_MAX_REFERENCE_BYTES = 128 KiB`), selection state, theme sync, and `foundry.editor-state` dirty reporting. |
| Agentic commands | [`src/agentic/`](./src/agentic/document-commands.ts) | `createDocumentCommands` connects `DocumentEditorSession` to `@foundry/agentic-kit/command` and `AgenticPlane`: selection-scoped inline streaming via `works.ai.stream` and document-scoped sweeping edits / companion proposals via `works.agents.run` (`maxSteps: 8`). Documents above `MAX_FULL_DOC_CHARS` (48,000 chars) fall back to an outline + surrounding-block window within `MAX_HOST_PROMPT_CHARS` (65,536 chars). |
| Workflows view | [`src/workflows.ts`](./src/workflows.ts), [`src/files.ts`](./src/files.ts) | Secondary `/workflows` view that lists Markdown artifacts (`allFiles`), reads contents with digest-consistency retries (up to 4 attempts, 65,536-char summary cap), and starts/watches/cancels `works.text.summarize@1` and `works.examples.ticker@1`. |

## Declared capabilities

[`foundry.module.json`](./foundry.module.json) (`format: "foundry.module-manifest/1"`, compatibility `gateway: "1"`, `runtime: "bun@1"`, `persistence.files: "none"`) declares 14 capabilities:

- **Required artifact & editor capabilities:** `works.editors.binding`, `works.artifacts.read`, `works.artifacts.save`, `works.artifacts.watch`, `works.artifacts.create` (`text/markdown`, max 1,048,576 bytes), and `works.artifacts.list` (`text/markdown`).
- **Required workflow execution capabilities:** `works.execution.start` (constrained to `works.examples.ticker@1` and `works.text.summarize@1`), `works.execution.watch`, and `works.execution.cancel`.
- **Agentic & UI capabilities:** optional (`required: false`) `works.ai.stream` and `works.agents.run` (`maxSteps: 8`, `maxTokensPerRequest: 32768`, `maxTokensPerSession: 400000`, `allowedCapabilities: []`), plus required `works.agents.stream`, `works.agents.cancel`, and `works.desktop.theme`.
