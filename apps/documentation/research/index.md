---
title: Foundry Research
description: Build sandboxed desktop Modules with Works or map a TypeScript workspace with Spyglass. Find each research project's source, setup guide, and examples.
sidebar:
  label: Overview
---

Works and Spyglass live alongside [Marbles](/marbles) in the Foundry repository. Run Works from a checkout or install Spyglass from npm.

## Active research projects

### [Works](/research/works)

Works lets you build a small desktop app, review its source, and run it as a sandboxed Module. The Electron shell keeps credentials in its vault and controls each Module's access to the host. [Documents and Sheets](/research/works/modules) are two examples.

[Run Works from a checkout](/research/works) · [Architecture and permissions](/research/works/architecture)

### [Spyglass](/research/spyglass)

Spyglass scans TypeScript files and Git history, then opens a local map of the workspace. Each package gets an island. Select a file to see its imports and which files depend on it. The CLI and library use the Rust analysis engine in `crates/spyglass-*`.

[Install Spyglass](/research/spyglass/start-here) · [Explore the map of Foundry](/research/spyglass/examples)

## How research feeds back into Foundry

Works uses `@foundry/modules` to install Modules, `@foundry/sandbox` to run them, `@foundry/artifacts` to store releases, and `@foundry/authorization` to grant or revoke access.

The Spyglass example in these docs is an export of this repository. Open a package on the map to inspect its dependencies.
