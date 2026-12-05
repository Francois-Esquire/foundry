# Third-Party Notices

`crates/spyglass_semantic` depends on [`pingdotgg/ts-rust`](https://github.com/pingdotgg/ts-rust) pinned at commit `91f3d021c4f1f102cebee704ac285e85ae0c8ff5` (`goport_core` and its internal workspace crates).

Any redistribution of native binaries or WebAssembly modules compiled from this workspace incorporates code and data from `pingdotgg/ts-rust` and its upstream sources and must preserve their license notices:

## pingdotgg/ts-rust
- License: `MIT AND Apache-2.0`
- Upstream repository: https://github.com/pingdotgg/ts-rust (pinned at `91f3d021c4f1f102cebee704ac285e85ae0c8ff5`)

## TypeScript and typescript-go
- Copyright (c) Microsoft Corporation.
- License: Apache License, Version 2.0
- Includes the ported compiler (`goport_core`), embedded standard library `.d.ts` files (`crates/ts_goport/libs`), and localized diagnostic messages (`crates/ts_goport/data/loc`).

## Go Standard Library and golang.org/x/text
- Copyright (c) 2009 The Go Authors.
- License: BSD 3-Clause License
- Ported in `crates/ts_goport/src/gostd`.

## Unicode / CLDR Data
- Copyright (c) Unicode, Inc.
- License: Unicode License v3
- Collation and normalization tables in `crates/ts_goport/src/gostd/data` and `unicode_tables.rs`.
