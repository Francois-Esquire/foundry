---
title: Foundry Research
description: Build sandboxed desktop Modules with Works or map TypeScript workspaces with Spyglass. Find source, setup guides, and examples.
sidebar:
  label: Overview
date: 2026-12-05
lastModified: 2027-01-01
---

Works and Spyglass live alongside [Marbles](/marbles) in the Foundry repository. Run Works from a checkout or install Spyglass from npm.

## Active research projects

### [Works](/research/works)

Works lets you build a small desktop app, review its source, and run it as a sandboxed Module. The Electron shell keeps credentials in its vault and controls each Module's access to the host. [Documents and Sheets](/research/works/modules) are two examples.

[Run Works from a checkout](/research/works) · [Architecture and permissions](/research/works/architecture)

### [Spyglass](/research/spyglass)

Spyglass maps the packages and files in a TypeScript workspace. Select a file to see what it imports and which files depend on it.

[Explore Foundry's map](/research/spyglass/try-it-out) · [Scan a public GitHub repository](https://foundry.sh/spyglass/scan/) · [Scan a local checkout](/research/spyglass/start-here)

## How research feeds back into Foundry

Works uses `@foundry/modules` to install Modules, `@foundry/sandbox` to run them, `@foundry/artifacts` to store releases, and `@foundry/authorization` to grant or revoke access.

The Spyglass example in these docs is an export of this repository. Open a package on the map to inspect its dependencies.
