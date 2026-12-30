# @foundry/assets

Shared brand files, [fonts](fonts/README.md), Marbles examples and Prompts screenshots live here.
Add `"@foundry/assets": "workspace:*"` to a consumer's `devDependencies` and
`"$TURBO_ROOT$/packages/assets/**"` to the inputs of tasks that use it.
The package is private and needs no build step.

## Import a file

Vite can read examples as source text and assign a hashed URL to a font.

```ts
import prePush from "@foundry/assets/examples/marbles/pre-push.ts?raw";
import inter from "@foundry/assets/fonts/inter/inter-regular.woff2?url";
```

Use `assetRepositoryPath("examples/marbles/pre-push.ts")` from
`@foundry/assets` to link to the original. The examples are reader downloads.
Keep their imports intact and load them as text in the sites.

## Copy files into a build

```ts
import { assetsIn, copyAssets } from "@foundry/assets/node";

await copyAssets(staging, { "icon.png": "brand/foundry.png" });
await copyAssets(examples, assetsIn("examples/marbles"));
```

Keys are filenames relative to the destination. Each call creates missing
directories and overwrites the selected files. Other files are left alone.
Use `assetPath("brand/foundry.svg")` for a file that needs a transformation.
Ignore generated destinations in Git and run the copy before each command that
reads them, including validation on a fresh checkout.

## Serve stable URLs with Vite

```ts
import { assetsIn } from "@foundry/assets/node";
import { publicAssets } from "@foundry/assets/node/vite";

const plugins = [
  publicAssets({
    ...assetsIn("brand"),
    "fonts/OFL.txt": "fonts/inter/OFL.txt",
  }),
];
```

The plugin serves the originals during development and emits files in the
client build. Include the [Inter license](fonts/inter/OFL.txt) wherever
you distribute the font.

## Add a shared file

Add the original here and an explicit matching export in [package.json](package.json).
`assetsIn` selects the exports in the requested folder and preserves nested paths.
The documentation site (`apps/documentation`, built with Blume) stages all
standalone Marbles examples and Prompts screenshots from this package. Use
`<include>/_shared/marbles/pre-push.ts</include>` in a guide.
Keep each multi-file example together so its relative imports work after copying.

Run `bun run test --filter=@foundry/assets` and `bun run test:boundaries`
from the repository root.
