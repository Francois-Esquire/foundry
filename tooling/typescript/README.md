# `@foundry/tsconfig`

Shared TypeScript compiler configuration presets for the Foundry monorepo (`tooling/typescript`).

`@foundry/tsconfig` is a private workspace package (`"private": true`, MIT) with no runtime code. Workspace apps, packages, modules, examples, and tooling declare `"@foundry/tsconfig": "workspace:*"` in `devDependencies` and extend one of the presets below.

## Presets

### `@foundry/tsconfig/base.json` ([`base.json`](./base.json))

Default strict preset for source-only packages, applications, examples, and tooling scripts:

- Targets `ES2022` with `"lib": ["ES2022"]`, `"module": "Preserve"`, and `"moduleResolution": "Bundler"`.
- Enables strict checking: `"strict": true`, `"noUncheckedIndexedAccess": true`, `"checkJs": true`, `"allowJs": true`, `"isolatedModules": true`, `"moduleDetection": "force"`, `"resolveJsonModule": true`, `"esModuleInterop": true`, `"skipLibCheck": true`.
- Configured for typechecking without emit (`"noEmit": true`) and incremental builds stored at `${configDir}/.cache/tsbuildinfo.json` (`"disableSourceOfProjectReferenceRedirect": true`).
- Excludes `${configDir}/.cache`, `${configDir}/.turbo`, `${configDir}/node_modules`, `${configDir}/build`, `${configDir}/dist`, and `${configDir}/coverage`.

### `@foundry/tsconfig/compiled-package.json` ([`compiled-package.json`](./compiled-package.json))

Extends `./base.json` for compiled workspace packages that emit declaration files alongside bundled output:

- Sets `"declaration": true`, `"declarationMap": true`, `"emitDeclarationOnly": true`, `"noEmit": false`, and `"outDir": "${configDir}/dist"`.

## Usage

In a package's `tsconfig.json`:

```json
{
  "extends": "@foundry/tsconfig/base.json",
  "include": ["src"]
}
```

Or, for a compiled package emitting `.d.ts` files into `dist/`:

```json
{
  "extends": "@foundry/tsconfig/compiled-package.json",
  "include": ["src"]
}
```

## Commands

```sh
bun run clean      # removes .cache and .turbo in tooling/typescript
```

Typechecking across all consuming packages runs from the repository root via `bun run typecheck`.
