# `@foundry/works`

Works is a private research app in this repository. Run it from a checkout to
build and use sandboxed desktop apps called Modules. The Electron main process
owns the window and control plane. A sandboxed preload exposes window controls
to the React renderer, which owns the layout, theme, and routes.

## Layout

| Path | Role |
| --- | --- |
| `src/main/` | Electron app lifecycle (`index.ts`), headless control plane (`works.ts`), headless daemon (`daemon.ts`), authorization, execution engine, window controls, and vault |
| `src/main/api/` | `index.ts` exposes the API; context and transport stay here, and `router/index.ts` composes the oRPC routes (`access`, `approvals`, `artifacts`, `audit`, `authoring`, `moduleSettings`, `modules`, `power`, `runtime`, `theme`, `vault`) |
| `src/main/artifacts/` | File Artifact store/service, editor discovery and preferences, `EditorResolver`, runtime-scoped `EditorBindings`, and `works.editors.binding` / `works.artifacts.*` Gateway capabilities |
| `src/main/ai/` | Host-side model generation/streaming (`ModuleAi`), agent runs (`ModuleAgents`), token budgets (`ModuleTokenBudget`), delegation, and request cancellation |
| `src/main/desktop/` | Narrow `DesktopBridge` interface (`bridge.ts`) and Electron implementation (`electron-bridge.ts`) for theme, notifications, native file dialogs, and clipboard |
| `src/main/ecosystem/` | `ModuleMcpHub`, `WorksMcpServer`, `ModuleBus`, and `SecretProxy` for MCP tools/resources, inter-module calls, and host-mediated secret fetches |
| `src/main/gateway/` | Gateway capability providers (`ai`, `agents`, `approvals`, `authority`, `delegation`, `desktop`, `mcp`, `module-bus`, `provider-kit`, `secrets`) |
| `src/main/modules/` | SQLite-backed module registry (`SqliteModuleStore`), artifact content, builds, authoring chat, access, settings, and runtime |
| `src/preload.ts` | Exposes `window.worksWindow` through `contextBridge` and forwards the RPC port to main |
| `src/shared/` | Types, channel names, and the vault registry both processes use |
| `src/app/` | Renderer: `index.tsx`, `routes.tsx`, `approvals/`, `artifacts/`, `layout/`, `components/`, `modules/`, `theme/`, `pages/` |
| `src/app/styles/` | Design tokens, typography, and palette imported by `globals.css` |
| `test/` | Vitest suites: `main/` and `shared/` run in Node, `app/` in happy-dom |

Routes are hash-based because the packaged renderer is a `file://` document.
`/` opens Home, `/artifacts` and `/artifacts/:artifactId` browse and open user
`File Artifact`s in registered editor Modules, `/modules` manages the library
and auditing views, and `/modules/:moduleId` manages one module through Source,
Changes, and Releases. `/m/:moduleId` runs a micro-app with minimal shell
chrome. Sidebar module entries open app routes. `/settings` holds provider and
integration credentials.

Source uses `@pierre/trees` for folder navigation and `@pierre/diffs` for code
editing and reviewing the draft against saved source. Drafts survive navigation
in local storage. Saving source does not replace a built release. Releases owns
versioned sandbox builds, progress, logs, and release previews.

## RPC

The renderer calls the main process through [oRPC](https://orpc.dev) over a
`MessagePort`. The renderer creates a `MessageChannel`, posts one end to its
own window, the preload forwards that port to main with
`ipcRenderer.postMessage`, and main upgrades it with the message-port
`RPCHandler`. Router composition lives in `src/main/api/router/index.ts`; the renderer imports
only `AppRouter` from `~/main/api`. Components use the TanStack Query utilities from
`worksApi()` in `src/app/api/client.ts`. Tests call the same router in-process
with `createRouterClient` over an in-memory vault (`test/helpers/fake-api.ts`).
Streaming tests also use real MessageChannels between independent clients.

`vault.watch` emits the current status on connection, then pushes status after
each committed change. Settings uses oRPC's `experimental_liveOptions` to share
one live query across Providers and Integrations. Returning the iterator,
aborting the request, or closing its port releases the vault subscription.
Every new connection starts with a fresh snapshot; the stream is not a durable
change log. oRPC's publisher buffers at most 100 unread status events per watch.

## Vault

Credentials are declared once in `src/shared/vault.ts`: each owner (a model
provider or a tool integration) lists its fields, the tier each is stored in,
and the environment variable consulted when nothing is stored. Secrets are
encrypted with Electron's `safeStorage` and written to `vault.json` in the
user data directory; non-secret settings such as base URLs go to
`settings.json` beside it. The renderer only ever sees presence and source
(`store`, `env`, `default`, `none`), never a value. Main-process consumers read
values with `vault.resolve(owner, key)`.

`store.ts` owns plain JSON persistence, `secure-store.ts` owns the testable
encryption wrapper, and `safe-storage.ts` owns Electron encryption and opening
the app vault. Both the file store and vault serialize mutations and commit
their caches only after persistence succeeds.

## Modules

The library reuses `createModuleProjects`, `importModulePackage`, and
`SqliteModuleStore` from `@foundry/modules`. Module registrations, retained
manifests, and installations share the Works SQLite database alongside
`@foundry/authorization` grants and restrictions. Each module's files live
under `~/.foundry/modules/<moduleId>/`:

- `source/` — editable workspace files mirrored from saved source
- `artifact/` — checked-out immutable release mounted read-only into the runtime
- `data/` — persistent private app data mounted read-write (retained across runs by default unless `persistence.files` is set to `"none"`)

Immutable Artifact content and blobs live in `.library/artifacts.json` and
`.library/blobs/` under the module root; workspace markers, staging, and
disposable `"none"` persistence folders stay under `.library/`. Legacy
`~/.foundry/modules/.data/<moduleId>` directories migrate into
`<moduleId>/data/` automatically when safe, and refuse if competing copies or a
`.data-moving` staging directory exist.

On first startup using this location, Works copies an existing user-data Module
Artifact store if the new store is absent, preserving the old store, and
imports any legacy artifact-metadata module records into `SqliteModuleStore`.
Reading or building a module captures external workspace edits. Stale
saves/builds fail rather than overwriting newer source. Ignored local files
are retained and are excluded from sandbox build input.

New modules contain a runnable starter. Builds consume a source snapshot in a
Microsandbox VM with no host mounts or credentials. They install, generate,
typecheck, and build before publishing an immutable release. Opening an app
starts the latest release; if none exists, Works builds the first one. Imported
output-only releases remain runnable with an empty-source state.

`src/main/modules/runtime/` composes the shared Module platform, supervisor,
checkouts, installation files, transport, and container runtime. App launches
and management previews share the same session controller and persistent module
data. Host capabilities — including `works.desktop.theme` (with
`works.system.theme` kept as a legacy alias), `works.desktop.{notify,dialog.open,dialog.save,clipboard.read,clipboard.write}`,
`works.editors.binding`, `works.artifacts.{read,list,watch,save,create}`,
`works.ai.{generate,stream}`, `works.agents.{run,stream,cancel}`,
`works.execution.{start,watch,cancel}`, `works.mcp.{tools.list,tools.call,resources.read}`,
`works.modules.call`, `works.secrets.fetch`, and approved HTTPS `network`
destinations — are governed by the unified `@foundry/authorization` hub:
requests support live interactive approval via `ModuleApprovals` and the
renderer approval dock, live `Permit` handles abort in-flight invocations and
workflows when grants are revoked or `deny` restrictions are added, and
module-scoped restrictions can be created or lifted from the Access & settings
tab.

Views use a random `module-app:` origin with a sandboxed iframe and no preload
bridge. The protocol proxies declared views, assets, and the Module GraphQL
endpoint to a validated loopback program. It blocks private Gateway routes and
redirects, does not forward browser cookies, and applies its own CSP. Relative
assets resolve through the same origin. Stop, navigation, window closure, and
app quit cancel and release the runtime.

Microsandbox must already be installed. A missing runtime or failed start is
shown in the app or preview. Credentials remain in the Electron vault, outside
Module workspaces.

## Scripts

Run from the repository root:

```bash
bun run --cwd=apps/works dev        # electron-vite dev server with the app open
bun run --cwd=apps/works build      # main, preload, and renderer into dist/
bun run --cwd=apps/works package    # electron-builder unpacked app into dist/release
bun run --cwd=apps/works test
bun run --cwd=apps/works test:electron  # opt-in native transport, restart, and preview tests
bun run --cwd=apps/works test:module-runtime # also starts a real Microsandbox Module
bun run --cwd=apps/works test:module-build # real creation, Pierre edits, builds, and persisted app data
bun run --cwd=apps/works typecheck
bun run check apps/works
```

App outputs land under `dist/`: `dist/main`, `dist/preload`, `dist/renderer`, and
`dist/release`. Native test launchers and screenshots go under `.cache/electron`.

The Electron smoke test builds the app and opens its real renderer and preload
against the main-process router with a temporary user-data directory. It checks
status pushed from main, shared subscriptions, navigation, reload, and window
close cleanup. A second test creates a module through the renderer, quits the
process, launches another process with the same isolated profile, and opens the
persisted module and source. A third test renders a local HTTP fixture through
the real protocol and iframe, checks relative assets and scripts, verifies the
preload bridge is absent, and checks Stop and navigation cleanup.
`test:module-runtime` repeats rendering with a real Bun Module in Microsandbox
and requires the installed runtime and its Bun image (which may be pulled).
These tests need a desktop session and remain separate
from `test`: they run under the `electron` project in `vitest.config.ts`, whose setup builds the app
and bundles the programs in `test/fixtures/` that
`test/integration/electron.test.ts` launches. `test:module-build` and
`test:module-runtime` set `WORKS_ELECTRON_BUILD=1` and
`WORKS_ELECTRON_RUNTIME=1`. The launch removes inherited Electron Node-mode
and dev-server flags, `NODE_ENV`, and `VITEST*` variables. The CommonJS launchers point
`import.meta.dirname` at the built main directory so the window loads the built
renderer and preload.

## Window chrome

The window is frameless. The title bar draws its own controls and talks to the
main process over four IPC channels: minimize, close, set fullscreen, and read
the current mode. The green control sets fullscreen from the observed mode
rather than toggling, so an OS shortcut cannot leave it out of step. Outside
Electron the bridge is absent and the controls are inert.

## Theme

The chosen mode is stored under `theme-mode` in `localStorage` and applied to
the document before React mounts. `auto` follows the desktop appearance.

Works bundles [Inter and IBM Plex Mono](../../packages/assets/fonts/README.md)
with their Open Font License notices. Inter supplies interface text and headings.
IBM Plex Mono supplies code and other monospace text.

## Documentation

- [Works context](docs/CONTEXT.md): domain glossary and links to canonical Foundry context glossaries
- [Phase one](docs/PHASE-ONE.md): micro-app harness scope, landed `main` capabilities (including live approvals, `DesktopBridge`, Artifacts / Editor bindings, AI/Agents, and ecosystem services), and known follow-ups
- [Phase-one technical specification](docs/PHASE-ONE-TECHNICAL-SPEC.md): control-plane architecture, persistence layout, execution pools, authorization, and landed Gateway capabilities
- [Phase two](docs/PHASE-TWO.md): local-first collaborative workspaces, organization catalogs, RBAC, and bounded autoscaling
- [Phase three](docs/PHASE-THREE.md): Module library direction and v1 workspace modules (`@foundry/agentic-kit`, `@foundry/documents`, `@foundry/sheets`)
