# __MODULE_DISPLAY_NAME__

This is a standard Bun, React, Vite, Biome, and Turbo workspace. The root only
orchestrates package scripts; package source and build output stay with the
package that owns them.

## Packages

- `packages/app`: React and Vite application. Vite proxies `/_module` and
  `/_foundry` to the server during development.
- `packages/server`: Bun program and Module HTTP boundary. It imports the
  database and the Module SDK through workspace dependencies.
- `packages/database`: Drizzle schema, migrations, and SQLite ownership.
- `packages/module-sdk`: the release-pinned Module SDK supplied by the host.

The supported flow is `app -> server -> database`. The app's
`src/module-api.ts` is the default request seam. Do not import database code
into the app or move generated output to the workspace root.

## Commands

- `bun run dev`: run every required package development process through Turbo.
- `bun run build`: ask each buildable package to produce its own `dist`.
- `bun run check`: run Biome checks and package typechecking.
- `bun run typecheck`, `bun run lint`, and `bun run format`: run the
  corresponding checks.
- `bun run validate`: format source, run checks, and build. Tests are
  intentionally separate.

## Release output

Each package owns `packages/<name>/dist/**`. The host preserves those paths
unchanged in the Release and starts the program entry declared by
`foundry.module.json`. There is no root generation directory or implicit
cross-package output remapping.
