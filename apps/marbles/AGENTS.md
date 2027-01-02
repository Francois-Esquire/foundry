# Working on Marbles

Use the [contributor guide](../documentation/marbles/contributing.md) for
source ownership, builds and package checks. The [glossary](CONTEXT.md)
explains which checkout a run uses and who owns its worktree.

## Authoring and execution

- Choose the [public entry point](../documentation/marbles/reference/embedding/index.md#package-entry-points)
  by caller. Keep the root for authors, `./lib` for portable engines and
  `./sdk` for Node hosts. Keep process entry points private and put new
  engine operations on the relevant class.
- Keep builders pure. Collect exports per workspace load and preserve the
  [original engine binding](src/authoring/runtime.ts) across reloads.
  Run author callbacks in the engine's context. Never infer a workspace
  from the process directory or the call stack.
- Keep `src/lib/` Web-standard. Inject OS access through `src/host/`.
  For [prompts and skills](../documentation/marbles/core/agents/prompts-and-skills.md),
  keep [workspace discovery](src/host/prompt-sources.ts) and compiler details
  out of the authoring API.
- Implement manager operations as plain methods. Add replay, cancellation
  and cleanup in `scoped()`, as in the [artifacts manager](src/lib/managers/artifacts.ts).
- Route launches through the [run queue](src/lib/runs/queue.ts). A parent
  waiting on an enqueued child keeps its slot. Use `run.invoke` inline or
  [separate pools](../documentation/marbles/core/configuration.md#concurrency-pools)
  to avoid deadlock.

## Hosts and storage

- Packages own tables. Keep host state in memory and use JSON for recovery.
  Consider extracting growing subsystems into packages. Never add a table
  without an explicit decision.
- Keep the steward stateless. Generations own workspace engines and SQLite.
  Check the [host lifecycle](CONTEXT.md#host-lifecycle) for handoff rules
  and [restart behavior](../documentation/marbles/reference/operations/state.md#what-survives-a-restart)
  for recovery. Verify PID and start time before signalling a process.
- Route CLI, dashboard and MCP resource commands through the
  [validated contract](src/process/contract.ts). Reuse the host's
  [database handle](src/database/open.ts). Closing a separate descriptor
  for the same file can drop SQLite locks for the whole process.
- Bind `events` to the writing store so changes and deliveries commit together.
  Keep Queue’s workflow projection in Marbles.
  Keep delivery operations to conditional statements or atomic batches.
  Use [delivery leases](CONTEXT.md#daemon-and-durable-resources) across machines.
- Keep credentials out of errors and logs. The [usage ADR](docs/adr/0001-run-usage-attribution-and-access.md)
  covers local history access and run attribution. See [ADR-0004](../../docs/adr/0004-host-owned-telemetry-and-execution-evidence.md)
  for the host's responsibility to redact execution records.

## Dashboard

Load the TUI lazily. Keep state and command handling in `src/tui/` and
render prepared models in `src/components/`. Keep [Wizard diagnosis](src/wizard/diagnose.ts)
pure and require explicit approval before applying [changes](src/wizard/proposals.ts).

## Packaging

- Check the [bundle configuration](tsdown.config.ts) before removing a
  dependency or Knip exception. Bundled libraries belong in `devDependencies`
  with full notices in [LICENSE.vendors](LICENSE.vendors). External runtime
  and public declaration dependencies must ship in `dependencies`. Use
  optional peers for opt-in SDKs so consumers only install what they use.
- Run `bun run db:generate` for local schema changes. Leave committed SQL
  and snapshots to the [release generator](drizzle.generate.ts). In test
  setup, generate migrations before importing code that loads the bundle.
- After packaging changes, build and run `bun run test:package` here to
  check the installed tarball outside the monorepo.
