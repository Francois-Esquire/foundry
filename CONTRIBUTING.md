# Contributing to Foundry

Use the Bun version in the root `packageManager` field. Install dependencies
with `bun install --frozen-lockfile`. Build and test commands run through
Turborepo, with implementations owned by each workspace.

```sh
bun run validate
bun run build
bun run test
bun run test:package
```

`validate` runs Ultracite, Sherif, TypeScript, Knip, boundary tests
(`test:boundaries`), and plugin sync checks (`plugins:check`). `test` runs the default
package suites. `test:package` separately installs packed public packages into
temporary projects, so it needs registry access. Marbles checks its installed
library, TypeScript declarations, CLI, and the registry shared by CLI and config.
These tests do not require model credentials.

Marbles and Spyglass have `prepack` hooks for ordinary local packing. CI builds
explicitly and uses `--ignore-scripts` during packing and publishing to preserve
the tested build.

## Issues and pull requests

Use the [issue chooser](https://github.com/Francois-Esquire/foundry/issues/new/choose) to report a bug or propose a change. For a bug, include the smallest example that shows it. For a change, describe what someone should be able to do when it lands.

The [pull request template](.github/pull_request_template.md) asks authors to link the issue, describe what changed, and record what they checked. For a review, the following format works for both code and documentation. Put blocking findings first.

```markdown
- Findings: Give the location, what goes wrong, and how to see it. Mark suggestions as optional.
- Spec: Did the change deliver the outcome described in the issue or PR?
- Standards: Does it follow the conventions for this part of the repository?
- Verification: What did you check? What still needs a test or a manual look?
```

## Repository commands

| Command | Purpose |
| --- | --- |
| `bun run validate` | Combined code checks, dependency consistency, typecheck, dead code, boundary tests, and plugin sync checks |
| `bun run lint` / `lint:fix` | Check or fix lint issues with Ultracite's Biome rules |
| `bun run format` / `format:fix` | Check or fix formatting |
| `bun run check` / `fix` | Combined lint, formatting, and import organization |
| `bun run typecheck` | Run package typechecks through Turbo |
| `bun run lint:deps` / `lint:deps-fix` | Check or fix dependency consistency with Sherif |
| `bun run dead-code` | Find unused code and dependencies with Knip |
| `bun run test:boundaries` | Run repository-level architecture and runtime boundary tests |
| `bun run plugins:check` / `plugins:sync` | Verify or sync bundled skills, Claude metadata and the marketplace under `plugins/` |
| `bun run build` | Run package builds in dependency order |
| `bun run test` / `test:coverage` | Run package tests or coverage scripts |
| `bun run test:browser` | Run browser test suites through Turbo |
| `bun run test:package` | Install packed public packages into isolated consumers and run package verification suites |
| `bun run test:watch` | Run package test watchers locally |
| `bun run rust` | Run Rust format, Clippy, and tests (`rust:check` and `rust:test`) through Turbo |
| `bun run rust:build` / `rust:check` / `rust:test` | Build, lint (`cargo fmt` + Clippy), or test the Cargo workspace under `crates/` directly |
| `bun run clean` | Remove package outputs and root task caches |
| `bun run dev` | Start package development tasks |
| `bun run marbles` | Run the built Marbles CLI (`apps/marbles/dist/cli.js`) |
| `bun run dev:marbles` | Run the Marbles CLI from source in watch mode |
| `bun run spyglass` | Run the built Spyglass CLI (`apps/spyglass/dist/lib/spyglass.js`) |
| `bun run dev:spyglass` | Scan Foundry and open Spyglass with hot reload |
| `bun run dev:spyglass:package` | Scan Spyglass as a standalone package and open with hot reload |

`check-types` remains an alias for `typecheck`. New package scripts use
`typecheck`. Run one package directly with `bun run --cwd apps/marbles typecheck`,
or use `bun run typecheck --filter=@foundry.sh/marbles` for Turbo filtering.

## Chronicles distribution

Edit [the portable manifest](plugins/chronicles/plugin.json) for plugin metadata.
Bump its version when the installed package changes so clients refresh their caches.
Run `bun run plugins:sync` to regenerate the Claude manifest, the shared catalog
and the copies of standalone skills. Run `bun run plugins:check` to verify them.
The [installation guide](plugins/chronicles/README.md#local-checkout) covers local testing.

After CI passes on a push to `main`, [Publish Foundry plugins](.github/workflows/publish-plugins.yml)
publishes the verified `plugins/` tree at the root of the `plugin-marketplace` branch.
The workflow skips unchanged trees and superseded builds. Keep edits on `main` through
the normal review process. To retry publication, rerun the failed publishing job.

## Package conventions

`apps/` owns runnable applications, `packages/` owns shared libraries,
`modules/` owns Foundry Works micro-app modules, `crates/` owns the Rust Cargo
workspace, `examples/` owns runnable consumer examples, `skills/` owns
standalone agent skills, `plugins/` owns packaged coding-agent plugins, and
`tooling/` owns repository tools and configuration. Packages keep tests in
`src/test/`; apps keep tests in root `test/`. The
[`test-discipline` skill](./skills/test-discipline/SKILL.md) holds what to
test and how to lay out that folder.

Keep build, test, and clean implementations in each package. Declare actual
outputs in Turbo. Typechecking waits for dependency builds; tests wait for their
package build. Watch tasks and cleaning are uncached. Cleaning preserves
installed dependencies and environment files.

Use explicit dependency versions or ranges and `workspace:*` for internal
dependencies. There is no catalog. Sherif checks manifest consistency. Biome
extends Ultracite at the root; Knip entries and narrow exceptions belong in
`knip.json`.

Bun's automatic `.env` loading is disabled in `bunfig.toml`. The root
[`.env.schema`](.env.schema) declares `AI_GATEWAY_API_KEY` as required and
sensitive, and `CLAUDE_CODE_OAUTH_TOKEN` as optional and sensitive (for a
long-lived Claude subscription token when not using the host login). Put values
in the ignored `.env` file or provide them through the process environment.
Validate without printing secrets, then launch a command with the validated
environment:

```sh
bun run env:check
bun run env:run bun run marbles list
```

The `env:run` command accepts any command after its name. A Marbles
workspace runs with the environment of the Marbles process, which comes from
the command that started that process, not from a later command that
attaches to it. Declare task-specific environment inputs in Turbo when a
task begins using a secret.

## Continuous integration

Pull requests and every push to `main` run [`.github/workflows/ci.yml`](.github/workflows/ci.yml)
across six jobs (five in parallel, gated by **Verify**):

- **Rust workspace**: runs `bun run rust --affected` on pull requests, or full
  `bun run rust` (`cargo fmt`, Clippy, and `cargo test`) on `main` and manual
  runs.
- **Validate**: runs `bun run validate` (Ultracite, Sherif, TypeScript, Knip,
  boundary tests, and plugin sync).
- **Test packages**: runs `bun run test --affected` and
  `bun run test:browser --affected` on pull requests, or the full workspace and
  browser test suites on `main` and manual runs (using `SPYGLASS_WASM_PROFILE=wasm-dev`).
- **Release archives**: builds every package (`bun run build`), tests Spyglass
  against the shipped WASM binary, tests the packaged VS Code extension, tests
  release and workflow policy (`tooling/release`), and runs `release:check` and
  `release:pack` to verify public packages and tarballs in isolated consumers.
- **Documentation**: runs `bun run docs:check` and `bun run docs:build`.
- **Verify**: requires all five jobs above to succeed; branch protection
  requires **Verify** with the branch up to date.

**Rust workspace**, **Validate**, **Test packages**, and **Documentation** each
restore and save their own per-job Turbo cache through GitHub Actions (with
pull requests also able to restore `main`'s caches). **Release archives**
restores the `release` Turbo cache on pull requests for faster feedback, but
restores no Turbo cache on `main` pushes or manual recovery runs so uploaded
archives are always built from source; `main` pushes save the `release` Turbo
cache afterwards.

CI uses a frozen install and read-only repository permissions, cancels superseded
PR runs, and requires no secrets. A push run on `main` is never cancelled by a
newer push: it uploads its tested archives as the `release-packages` and
`release-extension` artifacts (kept for 90 days), which GitHub Releases attach
and npm / VS Code Marketplace receive. Pushes to `main` also deploy
documentation. npm and Marketplace publishing have their own approval-gated
workflows and permissions.

The pre-commit hook checks staged paths. Use `bun run prepare` to install it.
It does not replace full validation. Dependabot checks GitHub Actions weekly.

Work on a branch in its own worktree under `.worktrees/` (AGENTS.md gives the
`worktree-path` setting): create it with `wt switch --create <branch>` and land
it with `wt merge`. [`.config/wt.toml`](.config/wt.toml) copies ignored files
from the primary checkout into a new worktree and installs dependencies there.
It also runs `bun run validate` before `wt merge`, because CI checks a direct
push to `main` only after it lands.

## Documentation

The [documentation site](https://docs.foundry.sh/) is hosted
on this repository's GitHub Pages. Its source lives in
[apps/documentation/marbles](apps/documentation/marbles/index.md),
[apps/documentation/prompts](apps/documentation/prompts/index.md),
[apps/documentation/research/works](apps/documentation/research/works/index.md),
and [apps/documentation/research/spyglass](apps/documentation/research/spyglass/index.md). The `@foundry/docs`
workspace package owns Blume and its configuration. Pages live directly in the
package, and `blume.config.ts` names the content folders to publish.

```sh
bun run docs:dev
bun run docs:check
bun run docs:typecheck
bun run docs:build
```

These root commands delegate to the docs package through Turbo. The static
output is `apps/documentation/dist/`; `apps/documentation/.blume/` holds the generated
runtime. Both are ignored by Git. Stop the docs server before building because
the build regenerates its runtime.
The docs typecheck covers authored configuration and navigation.
Edit [Marbles examples](packages/assets/examples/marbles/) and
[Prompts screenshots](packages/assets/screenshots/prompts/) in `@foundry/assets`.
Export each new file in its package manifest. Blume reads generated copies in
`apps/documentation/_shared/`. Knip excludes the example files because the
sites render them as source text.

The CI **Documentation** job validates documentation without deployment
permissions.
The separate **Deploy documentation** workflow runs on pushes to `main` or manual
dispatch from `main`. Its **Build Pages artifact** job checks and builds `apps/documentation/dist/`;
**Publish Pages** deploys that exact artifact using the `github-pages` environment
and Pages/OIDC permissions. It does not rerun repository or package checks.

Blume builds the site for `https://docs.foundry.sh`. Author internal
documentation links as root-relative paths (such as
`/marbles/get-started/quickstart`); Blume applies the configured site origin to
routes, assets, search, and canonical URLs. A local `docs:build` produces the
site but does not deploy it. GitHub Pages must use GitHub Actions as its
publishing source.

## Releases and publishing

[Release Please](https://github.com/googleapis/release-please) reads Conventional
Commits on `main` and maintains independent release PRs, tags, and changelogs
for `@foundry.sh/marbles`, `@foundry.sh/spyglass`, and the VS Code extension
(`tooling/vscode-extension`), while keeping private `packages/*` versions aligned.

- **Build once in CI:** Every green `main` CI run uploads tested `release-packages`
  and `release-extension` artifacts.
- **Attach and publish without rebuilding:** When a release PR merges and CI
  passes, `.github/workflows/release.yml` creates the GitHub Release, attaches
  the verified CI archives, and dispatches the approval-gated publisher
  (`publish.yml` for npm OIDC trusted publishing, `marketplace-publish.yml` for
  the VS Code Marketplace).
- **Local verification:** Run `bun run release:check` and
  `bun run release:pack --package marbles` after `bun run build`.

See [`tooling/release/README.md`](tooling/release/README.md) for the complete
maintainer runbook: versioning strategy, `/refresh` release PR triggers, manual
publishing and artifact recovery, repository/npm/Marketplace protections, and
enabling additional public packages.
