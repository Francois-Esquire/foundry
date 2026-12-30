# OpenCode Reviewer

Minimal executable example showing how to declare and configure an OpenCode
agent in Marbles.

## Prerequisites

- `opencode` on `PATH` (authenticated via `opencode auth login`, or with
  `OPENCODE_API_KEY` / an upstream provider key exported)
- Built `@foundry.sh/marbles` package from the repository root (`bun run build -F @foundry.sh/marbles`)

## Run

```sh
bun run build -F @foundry.sh/marbles
bun run --filter @foundry/opencode-reviewer start
```
