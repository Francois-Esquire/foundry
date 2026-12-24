# Operations

> Generated for offline use from `apps/documentation/marbles/core/runtime/durability.md`, `apps/documentation/marbles/core/runtime/approvals.md`, `apps/documentation/marbles/reference/cli.md`. Do not edit this copy; edit the documentation and run `bun run --cwd apps/marbles knowledge:sync`.

## Durable & bail

Two compact runtime helpers control how failures and repeated executions behave
inside your callbacks: `durable` retains successful work across retries and
restarts, and `bail` stops a step immediately without retrying.

### `durable`

`durable([name,] work, deps?)` executes `work()` and retains its successful
JSON result under a deterministic key derived from the workspace, owning
callback frame, optional `name`, callback source, and `deps`:

```ts
import { durable, run, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const release = step("release")
  .input(z.object({ tag: z.string() }))
  .config({ retry: { maxAttempts: 3 } })
  .do(async ({ tag }) => {
    const changelog = await durable(
      "generate-changelog",
      async () => {
        const res = await run.exec(["git", "log", "--oneline", "-n", "20"]);
        return res.stdout;
      },
      [tag]
    );

    await run.exec(["gh", "release", "create", tag, "--notes", changelog]);
    return { tag, published: true };
  });
```

If `gh release create` fails and the step retries, `durable` returns the
stored changelog without running `git log` again.

#### When to use `durable`

- **Inside steps with `retry`.** Keep expensive reads, model calls, or lookups
  from repeating when a later line throws and triggers a retry.
- **Inside callback schedules (`schedule("name").every(...).do(...)`).** Retain
  results across scheduled executions and engine generations.
- **Inside `observe(...)` handlers.** Guard repeatable work against handler
  retries on throw or timeout.

#### Rules for `durable`

- **Keys outlive the run.** The key does not include the run, so a later run
  of the same step with the same `deps` reuses the stored value. Include
  `run.id` in `deps` for a value that should last one run only.
- **JSON dependencies and results.** `deps` must be an array of JSON-serializable
  values, and `work` should return plain JSON.
- **Stable callback source.** Do not pass `.bind(...)` or native functions.
  Pass an arrow function or named function so Marbles can hash its source.
- **Optional `name`.** Pass a non-blank name (such as `"fetch-pr"`) when calling
  `durable` in a loop or whenever two blocks have identical source.
- **Only successes are retained.** If `work()` throws, nothing is cached and
  the next retry executes it again.

### `bail`

Return `bail(reason)` from a step's `.do()` body to fail the step immediately
without triggering its `retry` policy:

```ts
import { bail, run, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const build = step("build")
  .input(z.object({ target: z.string() }))
  .output(z.object({ ok: z.boolean() }))
  .config({ retry: { maxAttempts: 3 } })
  .do(async ({ target }) => {
    const res = await run.exec(["bun", "run", "build", "--filter", target], {
      throwOnError: false,
    });
    if (res.exitCode === 2) {
      // Permanent configuration error. Retrying will not help.
      return bail({ reason: "unknown-target", target });
    }
    if (res.exitCode !== 0) {
      // Transient failure. Allow the retry policy to run.
      throw new Error(res.stderr);
    }
    return { ok: true };
  });
```

- `bail(...)` skips `.output()` schema validation and fails the step on the
  spot.
- Throw a normal `Error` when you *want* the step's retry policy to apply;
  return `bail(...)` when retrying would only waste time or tokens.

Next: [Feed](https://francois-esquire.github.io/foundry/marbles/core/runtime/feed).

## Approvals & questions

`run.ask` lets any step pause execution, park its state on disk, and wait for a
person to respond in the dashboard Feed.

### Approvals (`run.ask.approval`)

Ask a yes/no decision with optional markdown context and a note from the
reviewer:

```ts
import { run, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const approveRelease = step("approve-release")
  .input(z.object({ summary: z.string() }))
  .do(async ({ summary }) => {
    const decision = await run.ask.approval({
      title: "Publish this release?",
      body: summary,
    });
    return decision; // { approved: boolean; note?: string }
  });
```

An approval suspends the **entire run** until someone approves or rejects it in
the dashboard.

### Questions (`run.ask.question`)

Ask for a choice or free-form text answer:

```ts
const region = await run.ask.question({
  title: "Which region should receive the canary?",
  choices: ["us-east", "eu-west"],
});
```

`run.ask.question(...)` returns the answered `string`. Unlike an approval, a
question suspends only its own step while parallel siblings continue running.

### Suspension, replay, and step boundaries

While waiting, the run's status is `suspended`:

- It releases its concurrency pool slot until answered.
- It survives quitting the TUI, `marbles stop`, crashes, and module hot reloads.
  The next engine generation adopts it automatically.
- Only the dashboard answers prompts. `marbles trigger` leaves the run
  suspended until answered in `marbles`.

When the answer arrives, Marbles **replays** the step body from the top and
returns the recorded answer at the same `run.ask.*` call.

**Best practice:** put `run.ask.approval` at the start of its own step, with
the analysis in a preceding child step and the side effect (such as pushing a
branch or deploying) in a following step or after the final `run.ask`. That
guarantees nothing expensive or non-repeatable runs twice during replay. See
[Durability](https://francois-esquire.github.io/foundry/marbles/concepts/durability#replay-is-different-from-retry).

Next: [Durable & bail](#durable--bail).

## CLI reference

One background Marbles process per machine hosts every attached workspace in a
single engine subprocess and replaces it automatically whenever you edit a
module. Commands that launch work (`marbles`, `marbles start`, and
`marbles trigger`) start that process when none is running—or replace it if it
runs a different Marbles version or wire protocol—and leave the workspace hosted
after exiting. Read-only commands report a version or protocol mismatch without
stopping the running daemon. The CLI launches the packaged JavaScript daemon
with Bun or Node.

Everything lives under `$FOUNDRY_ROOT` (default `~/.foundry`):

- `marbles/marbles.db` stores workspace records, tasks, runs, sessions,
  triggers, and provider settings.
- `marbles/output/<runId>.jsonl` holds each run transcript.
- `marbles/<workspace-id>/worktrees/` holds temporary Git worktrees.
- `artifacts/` stores versioned artifact files.

### Flags

| Flag | Behavior |
| --- | --- |
| `--source <path>` | Override the authoring folder or module (default `./.foundry/marbles`). |
| `--json` | Emit structured JSON instead of formatted text. |
| `--help`, `-h` | Print CLI usage without loading modules. |

### Core commands

| Command | Action |
| --- | --- |
| `marbles` | Attach the current workspace and open the interactive dashboard. When piped (`marbles </dev/null`), stream status lines as plain text. |
| `marbles list` | Load `.foundry/marbles/` and print every registered step, workflow, schedule, monitor, and observer without running step bodies. |
| `marbles trigger <name-or-key> [--input '<json>']` | Run a step, workflow, schedule, or monitor immediately, stream its logs, print the JSON result, and exit. |
| `marbles trigger <name> --async [--key <k>] [--input '<json>']` | Enqueue a step or workflow on the daemon queue, print its run ID to stdout, and exit at once. `--key` deduplicates by definition name and key. |
| `marbles watch <runId>` | Replay saved output for `<runId>`, follow live output, and exit `0` on completion or `1` on failure or cancellation. |
| `marbles help` | Print command help without loading modules. |

#### Enqueue and watch a background run

```sh
run_id=$(marbles trigger pre-push --async --key "commit:$(git rev-parse HEAD)")
marbles watch "$run_id"
```

Stopping `marbles watch` with `Ctrl+C` detaches the watcher without cancelling
the run.

### Docs and skill commands

Every Marbles package ships the docs and the agent skill for its own version.
These commands read them from the installed package, offline, and need no
workspace or daemon.

| Command | Action |
| --- | --- |
| `marbles docs` | List the bundled docs by topic (`api`, `primitives`, `configuration`, `operations`, `troubleshooting`, `patterns`, and the `recipes/...` solutions). |
| `marbles docs <topic>` | Print one bundled doc, for example `marbles docs primitives` or `marbles docs recipes/software-factory`. |
| `marbles skill` | Describe the bundled Marbles agent skill: its version, purpose, and where it is. |
| `marbles skill show` | Same as `marbles skill`. |
| `marbles skill path` | Print the path to the bundled `SKILL.md`. |
| `marbles skill install [--local]` | Copy the skill into `.agents/skills/marbles` and `.claude/skills/marbles` in this workspace. `--local` is the default. |
| `marbles skill install --global` | Copy it into the same folders under your home directory. |
| `marbles skill install --target <agents\|claude\|all>` | Choose which folders to write (default `all`; repeat the flag to combine). |

An install replaces an earlier copy of the skill and restores it if the copy
fails. `--json` prints the listing, doc, or install result as JSON.

### Resource commands

Run, session, artifact and sandbox commands list the current workspace by default.
Use `--workspace <id|dir>` to filter by origin or `--all` to list across
workspaces. Use `get <id>` from any workspace to inspect one resource. Each
kind has its own ID namespace. These commands read SQLite and support `--json`.

| Command | Action |
| --- | --- |
| `marbles workspaces [list \| get <id\|dir>]` | Show the Marbles process and every registered workspace, or inspect one workspace's status, schedules, runs, and observers. |
| `marbles tasks <action>` | Manage workspace tasks: `list` (`--ready`, `--status`, `--parent`, `--root`, `--tag`, `--limit`), `get <id>` (`--depth`), `create <title>` (`--description`, `--parent`, `--tag`), and `update <id>` (`--status`, `--title`, `--description`, `--parent`, `--root`, `--tag`, `--clear-tags`). |
| `marbles runs [list \| get <id>]` | List workflow runs and their steps, or inspect one run by ID. |
| `marbles sessions [list \| get <id>]` | List saved agent conversations and message counts, or inspect one session. |
| `marbles artifacts [list \| get <id> [--file <path> \| --include blobs]]` | List declared artifacts and latest versions, inspect one artifact, or print one of its files. |
| `marbles sandboxes [list \| get <id>]` | List active and recorded sandbox containers, or inspect one container. |

`marbles artifacts get <id>` prints the artifact's metadata, and with `--json`
its file paths too. Add `--include blobs` to also get each file's on-disk blob
path, as `blob` in JSON and beside the file path in text. Add `--file <path>` to write that file's current content to stdout with nothing
else, so you can pipe it:

```sh
marbles artifacts get <id> --file report.md > report.md
```

A path the artifact does not have exits non-zero and lists the files it does
have. With `--json` the output is `{ id, path, content }`. `content` is text
for UTF-8 files. Other files are base64 and carry `encoding: "base64"`.

Feed posts are not listed as artifacts. `marbles artifacts list` shows the
artifacts your code wrote. A post's `feed-...` ID still works with
`marbles artifacts get`.

### System commands

| Command | Action |
| --- | --- |
| `marbles start` | Start the background Marbles daemon if needed, attach the current workspace so its triggers stay active, and exit. |
| `marbles stop` | Drain active engine generations and stop the Marbles daemon for every workspace. |
| `marbles stop --workspace` | Detach only the current workspace so it stops running and will not auto-host on restart. |
| `marbles mcp` | Serve a global MCP server over stdio across workspaces. Resolves the active workspace from MCP client roots, `cwd` (including subdirectories and git worktrees), or `--source`. Never starts the daemon or opens SQLite; reads durable state and dispatches work through the running daemon. See [MCP reference](https://francois-esquire.github.io/foundry/marbles/reference/mcp). |
| `marbles settings [list \| get <key> \| set <key> <value> \| themes]` | View or update global CLI settings (currently `theme`). |

### Renamed commands

If a script uses a previous command name, the CLI prints the current command.

| Previous command | Current command |
| --- | --- |
| `marbles run <name>` / `marbles roll <name>` | `marbles trigger <name>` |
| `marbles enqueue <name>` | `marbles trigger <name> --async` |
| `marbles status` | `marbles workspaces` |
| `marbles daemon` / `marbles daemon attach` | `marbles start` |
| `marbles daemon stop` | `marbles stop` |
| `marbles daemon detach` | `marbles stop --workspace` |
| `marbles theme` | `marbles settings` |

### Dashboard keybindings

Run `marbles` to open the terminal UI. See the [Dashboard guide](https://francois-esquire.github.io/foundry/marbles/dashboard)
for a walkthrough of every view.

| Key | Action |
| --- | --- |
| `Ctrl+K` / `⌘K` | Open Command K: runs that need you first, then destinations, Workspaces, Settings, and Ask the Wizard. |
| `h` or `Shift+D` / `3` / `m` / `Shift+U` / `d` or `Shift+L` | Go to Dashboard, Runs, Library, Usage, or Diagnostics. |
| `Shift+F` / `Shift+S` | Open Activity (Feed posts, approvals, and questions) or Settings. |
| `Enter` | Open the selected run, step, or item (live agent turns render as a thread). |
| `l` / `r` | Launch the opened step or workflow, or roll the opened schedule now. In Library (`m`) press `Enter` on an item first; in Catalog (`Shift+C`), `l` launches the selected definition directly. |
| `s` / `p` / `k` | Inside a live run: steer, pause or resume, or cancel. |
| `i` / `d` | Inside a run: jump to its pending Feed prompt, or open Diagnostics logs. |
| `Shift+W` | Ask the Marbles Wizard; on a failed or blocked run it starts with that run. `Esc` or `Ctrl+C` closes it. |
| `u` | Open the run usage breakdown. |
| `?` / `q` | Toggle keybinding help, or quit the UI (leaves daemon running). |
