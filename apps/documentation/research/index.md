---
title: Foundry Research
description: Explore Foundry Research, where local-first prototypes like Works and Spyglass are built alongside Marbles on shared Foundry packages.
sidebar:
  label: Overview
---

Foundry Research is where new local-first ideas are built and tested in the open alongside [Marbles](/marbles). Both projects live in the same repository so they can share domain packages, execution engines, authorization primitives, and lessons learned directly.

## Active research projects

### [Works](/research/works)

**A local desktop harness for authoring, governing, and running sandboxed micro-app Modules.**

Foundry Works (`apps/works`) is an Electron application and headless control plane built on top of Foundry's shared packages—`@foundry/modules`, `@foundry/artifacts`, `@foundry/sandbox`, `@foundry/authorization`, and the Marbles execution engine. It explores how people and coding agents can build, review, version, and run small, single-purpose local applications (such as [Documents and Sheets](/research/works/modules)) without giving untrusted code ambient access to their machine.

- **Status:** Private research application in the repository (not published to npm). Core Phase 1 harness landed on `main`.
- **Start reading:** [Works overview](/research/works) · [Architecture & control plane](/research/works/architecture) · [Modules & samples](/research/works/modules)

### [Spyglass](/research/spyglass)

**Workspace analysis as a CLI, library, Rust core, and local interactive map viewer.**

Spyglass (`@foundry.sh/spyglass`) scans a TypeScript workspace read-only, saves structural and evolutionary datasets outside the repository, and serves a local browser map where packages appear as islands, files as settlements, and dependencies as sea routes. Alongside the TypeScript CLI and viewer, `crates/spyglass-*` houses the Rust extraction and analysis engine.

- **Status:** Research / Alpha (`0.0.3` on npm as `@foundry.sh/spyglass`).
- **Start reading:** [Spyglass overview](/research/spyglass) · [Start here](/research/spyglass/start-here) · [Live map of Foundry](/research/spyglass/examples)

## How research feeds back into Foundry

Research projects are not isolated demos—they exercise the same underlying libraries that power Marbles:

- **Works** drives requirements for `@foundry/authorization` (live revocable permits and guardrails), `@foundry/modules` (packaging, capabilities, and supervision), `@foundry/sandbox` (Microsandbox isolation), and `@foundry/artifacts` (immutable versioned releases).
- **Spyglass** informs how Foundry models workspaces, dependency graphs, and architectural signals—and exports the live interactive map of this repository embedded in these docs.
