# `@foundry/module-template`

Starter Foundry Module workspace template using React, Vite, Drizzle SQLite,
GraphQL Yoga, Turborepo, and Biome.

## Layout

- `template/`: authored starter workspace files.
- `scripts/emit-template.ts`: packs `template/` into `src/files.generated.ts` so
  hosts (including packaged Electron apps) can hydrate starter workspaces
  without reading template files from disk at runtime.
- `src/index.ts`: exposes `composeModuleStarter` to hydrate project identity and
  inject `@foundry/module-sdk` (`ModuleSdkPack`).

## Updating template files

Edit the real files under `template/`, then run:

```bash
bun run --cwd=modules/template emit-template
bun run --cwd=modules/template test
```
