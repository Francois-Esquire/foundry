---
title: Works Architecture
description: How Foundry Works separates its headless control plane, oRPC transport, encrypted vault, authorization, and sandboxed Module runtime.
sidebar:
  label: Architecture & control plane
date: 2026-12-05
lastModified: 2027-01-01
---

Foundry Works splits its Electron shell cleanly from its headless control plane so persistence, authorization, builds, and execution can be tested and reasoned about independently of desktop windows.

## Headless control plane (`composeWorks`)

`composeWorks` (`apps/works/src/main/works.ts`) assembles:

- **Persistence**: a shared SQLite database for `@foundry/modules` (`SqliteModuleStore`) and `@foundry/authorization` (`SqliteAuthorizationStore`), plus `engine.sqlite` for the embedded Marbles `Engine` (`@foundry/queue`, `@foundry/agents` sessions, and execution observations).
- **Execution pools**: control-plane actions run on the `system` pool, while authoring turns and module workflows run on isolated per-Module `module/<id>/authoring` and `module/<id>/workflows` pools.
- **Sandbox orchestration**: `ModuleSandboxes` and the released runtime consume `@foundry/sandbox` (`Driver` + `Containers`, defaulting to `@foundry/sandbox/providers/microsandbox`) under shared capacity ceilings.
- **Ordered teardown**: four-stage shutdown cleanly cancels active sessions, releases sandboxes, and closes SQLite handles without leaking child processes.

Electron window lifecycle, frameless title-bar controls, and the OS credential vault live separately in `apps/works/src/main/index.ts`.

## Transport: oRPC over `MessagePort`

The React renderer talks to the main process through [oRPC](https://orpc.dev) over a `MessagePort`:

1. The renderer creates a `MessageChannel` and posts one port to its window.
2. `src/preload.ts` exposes a narrow `window.worksWindow` API through `contextBridge` and forwards the RPC port to main via `ipcRenderer.postMessage`.
3. Main upgrades the port with oRPC's `RPCHandler` bound to `AppRouter` (`src/main/api/router/index.ts`).
4. Components query the router with TanStack Query utilities from `worksApi()`, while tests drive the exact same router in-process with `createRouterClient`.

## Encrypted credential vault

Provider and integration credentials are declared once in `apps/works/src/shared/vault.ts`:

- **Secrets** are encrypted with Electron's `safeStorage` and persisted in `vault.json` in the user data directory.
- **Non-secret settings** (such as base URLs) live beside them in `settings.json`.
- **Least exposure**: the renderer only ever observes presence and source (`store`, `env`, `default`, `none`)—never secret values—and credentials stay outside Module workspaces and sandbox mounts.

## Unified authorization & live revocation

Every host capability exposed to a Module (`apps/works/src/main/modules/capabilities.ts` and `composeWorks`) is governed by `@foundry/authorization`:

- **Execution**: `works.execution.start`, `works.execution.watch`, `works.execution.cancel`
- **Desktop**: `works.desktop.theme` (and legacy `works.system.theme`), `works.desktop.notify`, `works.desktop.dialog.open`, `works.desktop.dialog.save`, `works.desktop.clipboard.read`, `works.desktop.clipboard.write` via `DesktopBridge`
- **Artifacts**: `works.artifacts.read`, `works.artifacts.save`, `works.artifacts.create`, `works.artifacts.watch`, `works.artifacts.list`
- **Editors**: `works.editors.binding` via `EditorBindings` and `EditorResolver`
- **AI**: `works.ai.generate`, `works.ai.stream` (model allowlists and session token budgets)
- **Agents**: `works.agents.run`, `works.agents.stream`, `works.agents.cancel` (durable multi-step runs with attenuated capability delegation)
- **MCP**: `works.mcp.tools.list`, `works.mcp.tools.call`, `works.mcp.resources.read`
- **Secrets**: `works.secrets.fetch` (host Vault `SecretProxy` HTTPS header injection without exposing credentials)
- **Modules**: `works.modules.call` (cross-Module `ModuleBus` calls with target allowlists and depth/cycle limits)
- **Network**: approved HTTPS `network` egress destinations

- Requests require explicit user approval (`ModuleApprovals`).
- Authorized executions receive a live `Permit` whose `AbortSignal` aborts in-flight invocations and workflows immediately if a Grant is revoked or a `deny` Restriction is added.
- Module-scoped restrictions can be created or lifted from the **Access & settings** tab.

## Isolated views (`module-app:`)

Running Module UIs never share an origin or preload bridge with the Works shell:

- Each session mounts inside a sandboxed iframe served on a random `module-app:` origin with no Electron preload bridge.
- The custom protocol proxies declared views, relative assets, and the Module GraphQL endpoint to the validated loopback program.
- Private Gateway routes and redirects are blocked, browser cookies are not forwarded, and a dedicated Content Security Policy is enforced.
- Stopping the Module, navigating away, closing the window, or quitting the app cancels and releases the runtime.
