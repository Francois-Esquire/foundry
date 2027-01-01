---
title: Marbles Project Structure
description: How Marbles discovers modules under .foundry/marbles/, resolves workspace roots, loads environment variables, and collects exports.
sidebar:
  label: Project structure
date: 2026-12-04
lastModified: 2027-01-01
---

Marbles reads automation modules from `.foundry/marbles/` inside your project
by default, or from any folder or file passed via `--source <path>`.

## Layout

```text
your-project/
├── .foundry/
│   └── marbles/
│       ├── index.ts          # workspace config: pools, providers, include/exclude
│       ├── pre-push.ts       # exported steps, workflows, triggers
│       └── _helpers/         # ignored by discovery, freely importable
└── package.json
```

When `.foundry/marbles/index.ts` exists, Marbles loads it first and applies its
`export default defineConfig(...)` to the whole workspace. See
[Configuration](/marbles/core/configuration).

## Discovery and ignored files

Marbles recursively scans `.foundry/marbles/` for `.ts`, `.tsx`, `.mts`, `.js`,
`.jsx`, and `.mjs` files.

- **Underscore convention.** Any file or directory whose name starts with `_`
  (such as `_helpers.ts` or `_factory/`) is skipped by automatic discovery
  while remaining importable from other modules.
- **Explicit filtering.** Set `include` or `exclude` globs in
  `.foundry/marbles/index.ts` to narrow which sibling modules load. Declaring
  `include` or `exclude` in any other module fails at load time.
- **Export-driven registration.** Marbles inspects each loaded module's exports
  to register `step`, `workflow`, `schedule`, `monitor`, `observe`, `agent`,
  and default `defineConfig(...)`. Unexported declarations are not registered
  and emit a load warning in `marbles list`.
- **Naming.** Explicit string names (`step("review")`, `workflow("pre-push")`,
  `monitor(...).name("source")`, `observe(..., { name })`) take precedence;
  otherwise Marbles infers the name from the export identifier. `step` always
  takes a name. Duplicate
  names or colliding schedule and monitor keys fail at load time.

Verify everything loads cleanly with `marbles list`.

## The workspace

With the default `.foundry/marbles/` folder, `workspace` resolves to
the project root above `.foundry`. With `--source <path>`, the workspace root
is the directory containing the source file or folder (or the project root
above `.foundry` when pointing inside `.foundry/marbles`).

## Environment

The Marbles daemon inherits the environment of the shell that starts it
(`marbles`, `marbles start`, or `marbles trigger`). Attaching a new client to
an already-running daemon does not replace its environment variables. After
exporting a new variable such as `FIGMA_TOKEN` or `AI_GATEWAY_API_KEY`, run
`marbles stop` and start it again so the daemon picks up the change.

Marbles refuses to run if Bun implicitly loaded `.env` files into the CLI
process. Export required variables explicitly in your shell, service manager,
or provider configuration rather than relying on stray `.env` files.

## Package resolution

The CLI supplies `@foundry.sh/marbles` and `@foundry.sh/marbles/providers/*` to
authoring modules so every module shares one runtime. Any other package your
module imports (such as `zod` or `ai`) resolves relative to the importing file
from your project's `node_modules`.

For CLI installation and editor types, see
[Setup](/marbles/get-started/installation). For programmatic embedding, see
[Embedding](/marbles/reference/embedding).
