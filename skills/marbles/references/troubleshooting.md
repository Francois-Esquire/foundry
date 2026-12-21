# Troubleshooting

> Generated for offline use from `apps/documentation/marbles/reference/operations/troubleshooting.md`. Do not edit this copy; edit the documentation and run `bun run --cwd apps/marbles knowledge:sync`.

Start with `marbles --help`, then `marbles list` from the project root. `list`
imports your modules, so keep module scope to declarations. Use
`marbles workspaces` and `marbles sessions` to inspect saved state without
importing them.

## The command is missing

Check `bun --version` and the global binary directory from `bun pm bin --global`.
Put that directory on `PATH`, then reopen the terminal if needed. See
[Setup](https://francois-esquire.github.io/foundry/marbles/get-started/installation).

## My automation is not listed

- Run from the project root containing `.foundry/marbles/`, or select the
  source with `--source`.
- Export every top-level `step`, `workflow`, `schedule`, `monitor`, and
  `observe` declaration (`export const ...`). Unexported declarations emit a
  load warning and are not registered.
- Check that the file is not under a leading-underscore path (`_helpers/`) or
  excluded by `include`/`exclude` in `.foundry/marbles/index.ts`.
- Fix import errors, duplicate names, and missing project dependencies reported
  by `marbles list`.
- Wait a second after editing a module for the daemon to load the next engine
  generation. A broken edit leaves the previous generation running and reports
  the error; fix it and save again. If the workspace is `failed`, fix the error
  and run `marbles start` or `marbles trigger <name>`.

See [Discovery rules](https://francois-esquire.github.io/foundry/marbles/reference/operations/project#discovery-and-ignored-files).

## Input is rejected or the launch form is JSON

Pass valid JSON to `--input` with fields matching `.input(schema)`.
`marbles trigger <definition> --input '<json>'` validates that input; a
schedule key already carries its configured input.

The dashboard renders structured form fields when a schema exposes Standard
JSON Schema (such as Zod). Install your schema library in the project
containing the module.

## A schedule does not run

`marbles list` does not keep a clock running. Start the daemon with
`marbles start` (or `marbles` / `marbles trigger`), which hosts the workspace
until `marbles stop`. Check `marbles workspaces` to confirm the daemon is
running and the workspace is hosted.

An interval schedule waits for its previous run to settle, so an open or
suspended run holds back the next tick. Calendar slots use the host machine's
local timezone.

## A monitor repeats or appears idle

The first poll reports existing matches as a change. Later polls require
changed content. A throwing handler leaves the prior observation in place, so
the next poll delivers the same change again. HTTP bodies containing volatile
timestamps may hash differently on every poll; filter to a stable field (such
as a release tag) in your handler. See
[Monitors](https://francois-esquire.github.io/foundry/marbles/core/triggers/monitors).

## An agent or sandbox cannot start

Run the configured `claude`, `codex`, or `pi` CLI directly in the same
environment to verify installation and authentication. Verify the requested
`provider` and `model` exist in the catalog. If an error says an opt-in
provider is unavailable, register it in `.foundry/marbles/index.ts` under
`defineConfig({ providers: [...] })`; see
[Providers](configuration.md#providers).

For sandbox sessions, verify the optional `microsandbox` peer and host runtime,
image, trusted mount root, network allowlist, and credentials. Do not combine
host `cwd` with `sandbox`, and pass `apiKey` or `oauthToken` only on sandbox
sessions. See
[Agent sessions](https://francois-esquire.github.io/foundry/marbles/reference/operations/agent-sessions).

## A run is waiting on a question

`marbles trigger` and piped `marbles` cannot answer `run.ask` prompts. The run
suspends with its prompt waiting in the Feed. Open `marbles` and press
`Shift+F` to approve or answer.

## A failed step did not retry

Retries are opt-in per step. Add `.config({ retry: { maxAttempts: 3 } })` to
the step that should retry. `maxAttempts` includes the first attempt, and
returning `bail(reason)` skips retries. A parent's policy does not apply to its
children. See [retry policies](https://francois-esquire.github.io/foundry/marbles/concepts/durability#retry-a-failed-attempt).

## An agent turn repeated after answering a question

A resumed step body replays from the top. `agent.session` reopens its recorded
conversation, but an explicit `session.generate` sends another turn if reached
again. Put completed agent work in a preceding child step and `run.ask` at the
start of its own step. See the
[replay table](https://francois-esquire.github.io/foundry/marbles/concepts/durability#replay-is-different-from-retry).

## A run did not resume after a restart

Suspended and queued runs resume after a restart when the workspace path,
`$FOUNDRY_ROOT`, and registered definition remain intact. Runs killed mid-body
are marked `interrupted` and must be launched again. See
[recovery conditions](https://francois-esquire.github.io/foundry/marbles/reference/operations/state#what-survives-a-restart).

## State reports a stale lock

Check the path and PID in the error message. Confirm the owning process has
exited before removing a stale lock. Do not delete `$FOUNDRY_ROOT` as a repair
step; it holds run history, tasks, sessions, and artifacts. See
[State](https://francois-esquire.github.io/foundry/marbles/reference/operations/state#scheduling-and-overlap).
