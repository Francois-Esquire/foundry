# `@foundry/agentic-kit`

Shared MIT-licensed building blocks for Foundry Works editor Modules: a Bun program relay, a browser gateway client and editor-state channel, artifact draft and conflict state, an agentic command lifecycle store, and the Agentic Plane React UI.

`@foundry/agentic-kit` is a private workspace package (`modules/agentic-kit`). It is currently consumed by [`@foundry/documents`](../documents/README.md) and [`@foundry/sheets`](../sheets/README.md).

## Entry points

All entry points are declared explicitly in [`package.json`](./package.json) and served directly from TypeScript source (no build step):

| Subpath | Source | Purpose |
| --- | --- | --- |
| `.` | [`src/index.ts`](./src/index.ts) | Root barrel re-exporting the command, draft, program, UI, and view surfaces. |
| `./program` | [`src/program/relay.ts`](./src/program/relay.ts) | `createModuleRelay` for a Module's Bun HTTP/WebSocket server (`/_foundry/module-gateway`, `/_foundry/health`, allowlisted `/_module/*` routes, SSE observation relays, `extraRoutes`, and static assets). |
| `./view` | [`src/view/index.ts`](./src/view/index.ts) | Browser-side gateway client (`createModuleGatewayClient`, `defaultGatewayClient`, `callArtifact`, `watchArtifact`, `streamAi`, `runAgent`, `streamAgent`, `cancelAgent`, `watchTheme`), `serverSentEvents` parser, and `editorState` / `useEditorState` (`foundry.editor-state` v1 MessagePort dirty-state and `foundry.approvals/waiting` channel). |
| `./draft` | [`src/draft/index.ts`](./src/draft/index.ts) | `createArtifactEntryClient` for chunked artifact reads/saves/creates/watches, `isUncertainOutcome`, and pure draft/conflict transitions (`opened`, `edit`, `dirty`, `answered`, `observed`, `reloaded`, `keepMine`, `takeTheirs`, `sameBase`, `newerThan`, `safeRelativePath`). |
| `./command` | [`src/command/index.ts`](./src/command/index.ts) | `createCommandStore` / `useCommandStore`, `runAgenticCommand` (inline AI streaming and sweeping agent runs), `parseEditScript`, `extractLiveNarration`, companion artifact draft validation (`companionArtifactDraftSchema`, `createCompanionState`), and staleness checks (`isBaseStale`). |
| `./ui` | [`src/ui/index.ts`](./src/ui/index.ts) | React components (`AgenticPlane`, `CommandBar`, `RunToast`), `useTheme`, `commandActions`, and `PHASE_LABELS`. |
| `./ui/agentic.css` | [`src/ui/agentic.css`](./src/ui/agentic.css) | Stylesheet bundled by Modules alongside the Agentic Plane UI. |
| `./testing` | [`src/test/helpers/index.ts`](./src/test/helpers/index.ts) | Test doubles (`createFakeGateway`, `createDeferred`, `createScriptedStream`) for Vitest suites. |

## How the pieces fit in Works

1. **Program side (`./program`):** A Module's Bun entry point passes Works' `ProgramGateway` (from the bundled Module SDK) and its allowlisted capability aliases into `createModuleRelay`. The relay serves static view assets, upgrades `/_foundry/module-gateway`, answers `/_foundry/health`, forwards allowlisted `POST /_module/artifacts` and `POST /_module/execution` calls, and bridges streaming capabilities (`/_module/artifacts/watch`, `/_module/ai/stream`, `/_module/agents/*`, `/_module/execution/watch`, `/_module/theme`) over Server-Sent Events.
2. **View side (`./view`, `./draft`):** Inside Works' sandboxed iframe, the Module View talks only to its own Program via `createModuleGatewayClient` and `createArtifactEntryClient`. `editorState` / `useEditorState` handshakes over `window.parent` to receive a dedicated `MessagePort` so Works can guard navigation and quit prompts accurately when a draft is dirty.
3. **Agentic commands (`./command`, `./ui`):** Editor Modules feed domain-specific prompts and proposal builders into `createCommandStore`. The store tracks command phases (`idle`, `starting`, `queued`, `streaming`, `validating`, `ready`, `answer`, `stale`, `cancelling`, `failed`), guards proposals against base-draft changes, manages companion artifact creation states, and drives `CommandBar`, `AgenticPlane`, and `RunToast`.

## Working on it

```sh
bun run test       # runs Vitest (src/test/, using happy-dom for UI tests)
bun run typecheck  # tsc --noEmit
bun run clean      # removes dist, .cache, .turbo, coverage
```

From the repository root, run `bun run test --filter=@foundry/agentic-kit` or `bun run typecheck --filter=@foundry/agentic-kit`.
