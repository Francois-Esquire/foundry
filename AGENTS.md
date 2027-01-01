# Working in Foundry

Create worktrees only under `.worktrees/` with `wt`. Set
`worktree-path = "{{ repo_path }}/.worktrees/{{ branch | sanitize }}"`.

Preserve existing export and file names unless the user explicitly asks for
a rename. If a new symbol collides, rename the new one.

Keep agent instructions focused on decisions an agent might get wrong.
Link to existing guidance with ordinary Markdown links.

## Writing code

- Use the [domain vocabulary](docs/CONTEXT-MAP.md). Resolve ambiguity with concrete examples.
- Do not add comments to source code. Make intent clear through names and focused functions.
- Keep modules deep. Test behavior through the same small interface callers use.
- Make the smallest complete change. Reuse existing code before adding abstractions.

## Architecture decisions

- [ADR-0001](docs/adr/0001-package-architecture-and-runtime-boundaries.md) for dependency direction, naming, portable exports and host adapters.
- [ADR-0002](docs/adr/0002-unified-authorization-control-plane.md) for who can grant authority and where to check it.
- [ADR-0003](docs/adr/0003-domain-crud-and-store-conventions.md) for store contracts, errors and concurrent writes.
- [ADR-0004](docs/adr/0004-host-owned-telemetry-and-execution-evidence.md) for what libraries report and what hosts record.

## Vendor and harness compliance

- **Unmodified official clients only:** Install and invoke each vendor's official CLI or SDK from its own release. Never strip, disable, or restrict built-in authentication methods.
- **No private vendor endpoints or client spoofing:** Never call undocumented vendor APIs directly or spoof vendor CLI headers/user-agents. Only use documented public APIs or the vendor's own binary/SDK.
- **No unauthorized credential extraction or OAuth proxying:** Never extract Claude tokens from the macOS Keychain or `.credentials.json`, never stage raw host GCP application-default credentials into sandboxes, and never intercept/proxy vendor OAuth flows. Use only vendor-documented auth mechanisms or isolated directories that only the vendor's unmodified binary reads and writes.
- **Local and single-user:** Never forward a user's plan login to a third-party hosted backend, and never implement automatic same-vendor plan account rotation.

## Working locally

Follow the [package conventions](CONTRIBUTING.md#package-conventions).
Use Bun and Turborepo, install tools locally and commit `bun.lock` with
dependency changes. Avoid floating `bunx` downloads. Load and validate
application environments with Varlock.

Read [test discipline](skills/test-discipline/SKILL.md) before writing,
moving or reviewing tests. Use Vitest through `bun run test`, never
`bun test`. Keep one config per workspace and separate credentialed or
external-service suites from default tests using Vitest projects.

Run `bun run fix` on changed code. See the `ultracite` skill for style rules.
The [command guide](CONTRIBUTING.md#repository-commands) covers `bun run validate`
and task-specific checks. Clean only named generated outputs and never run
cleanup alongside builds, tests or typechecking. Documentation pages under
`apps/documentation/{marbles,prompts,research}/` track `date` and `lastModified`
in frontmatter (auto-stamped on commit via `bun run docs:stamp-dates --staged`)
so builds stay on shallow clones.
