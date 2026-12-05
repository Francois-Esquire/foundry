---
title: Works
description: Build and run sandboxed Modules in Works, a private Electron research app with versioned releases, an encrypted vault, and revocable permissions.
sidebar:
  label: Introduction
---

Works is an Electron desktop app for building, reviewing, and running Modules. Each Module is a versioned micro-app that runs in a sandbox and needs permission to use host capabilities. Run this private research app from `apps/works` in a Foundry checkout.

## What Works explores

The shell and the Modules it runs have different jobs:

- **Works owns** the window chrome, encrypted credential vault, SQLite control plane, execution engine, authorization hub, sandbox supervision, and audit trail.
- **Modules supply** application functionality, views, editors, and workflows packaged as immutable Artifacts.
- **Artifacts hold** versioned Module source, built releases, and user-created files.

The desktop shell stays useful with zero preinstalled Modules, and every Module's source can be inspected, edited in a draft, reviewed as a diff, and rebuilt into a new immutable release.

## Routes in the desktop shell

Because the packaged renderer loads as a `file://` document, routes are hash-based:

| Route | Purpose |
| --- | --- |
| `/` | Open and launch installed Module apps. |
| `/artifacts` | Browse user Artifacts and open them in bound editor Modules. |
| `/artifacts/:artifactId` | Inspect and edit a specific user Artifact. |
| `/modules` | Browse and manage the Module library. |
| `/modules/:moduleId` | Manage one Module across **Source** (folder tree + diff editor), **Changes**, **Releases** (sandbox builds and previews), and **Access & settings**. |
| `/m/:moduleId` | Run a Module's latest release as a micro-app with minimal shell chrome. |
| `/settings` | Configure model provider and integration credentials stored in the encrypted vault. |

## Run Works from a checkout

Works requires Bun and a local [Microsandbox](https://github.com/microsandbox/microsandbox) installation to build and run Modules.

```sh
git clone https://github.com/Francois-Esquire/foundry.git
cd foundry
bun install --frozen-lockfile
bun run dev --filter=@foundry/works
```

### Development and test scripts

Run from the repository root:

```sh
bun run --cwd=apps/works build                # main, preload, and renderer into dist/
bun run --cwd=apps/works test                 # unit suites (main/shared in Node, app in happy-dom)
bun run --cwd=apps/works test:electron        # opt-in native Electron transport, restart, and preview suite
bun run --cwd=apps/works test:module-runtime  # real Bun Module running in Microsandbox
bun run --cwd=apps/works test:module-build    # end-to-end creation, edits, sandbox build, and persistence
bun run --cwd=apps/works typecheck
```

## Continue reading

- [Architecture & control plane](/research/works/architecture): `composeWorks`, oRPC over `MessagePort`, vault isolation, `@foundry/authorization`, and `module-app:` sandboxing.
- [Modules & samples](/research/works/modules): on-disk layout (`~/.foundry/modules/`), immutable releases, and the `agentic-kit`, `documents`, and `sheets` modules in this repository.
- Source specifications in the repository: [`apps/works/README.md`](https://github.com/Francois-Esquire/foundry/blob/main/apps/works/README.md), [`apps/works/docs/CONTEXT.md`](https://github.com/Francois-Esquire/foundry/blob/main/apps/works/docs/CONTEXT.md), and [`apps/works/docs/PHASE-ONE.md`](https://github.com/Francois-Esquire/foundry/blob/main/apps/works/docs/PHASE-ONE.md).
