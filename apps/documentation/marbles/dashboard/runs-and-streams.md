---
title: Marbles Runs, Threads & Streams
description: Inspect run trees, follow live agent threads with tool calls and media, steer active steps, and trace stream events back to code.
sidebar:
  label: Runs, threads & streams
date: 2026-12-04
lastModified: 2027-01-01
---

Open **Runs** (`3`) to see runs that need you first: a run waiting on an
approval or answer, then failures, live work, the queue, and history. Press
`Enter` on any run or step there, on a Dashboard activity, on a run log line in
Diagnostics, or on a run in Command K to open the **Run Inspector**. Follow
the inspector breadcrumbs to move up and down a workflow tree, and `b` to
return from a step to its run.

## Inspector tabs

Every run and step inspector exposes five tabs:

- **Overview:** status, timing, parent/child structure, and active work summary.
- **Input:** the validated JSON input passed to the step or workflow.
- **Output:** the returned JSON output or failure error once settled.
- **Logs:** structured log lines emitted during that run or step.
- **Stream:** live output as the step runs, rendered either as a structured
  **agent thread** or a plain text tail.

## Live agent threads in the Stream tab

When a step executes an agent turn (`agent.generate`, `agent.stream`, or
`agent.session`), the Stream tab upgrades from a raw text tail into a live
**thread** that shows events in the order they happened:

- **Model text** streamed incrementally as the turn progresses.
- **Tool calls** with tool name, execution status, and summarized input fields.
  Stored tool results load as structured blocks (text, media such as images,
  video, audio, or files that you can open directly from the thread, or named
  data blocks).
- **Activities and inline approval requests** when a sandboxed or host agent
  runs tools, launches native subagents/tasks/monitors/schedules, or asks for
  permission.

Steps that run plain shell commands (`step("name").exec(...)` or `run.exec(...)`) or
write custom output with `run.stream.write(...)` stay a clean plain text tail.

## Native agent activities

In addition to workflow steps, the run tree displays native Claude Code and
Codex subagents, background tasks, monitors, and schedules with stable
identities across turns of the same session:

- **Typed details:** shows harness, owning session, status, lifetime (`session`
  or durable `sandbox`), redacted summary, and provider-supplied fields
  (`command`, `schedule`, `prompt`, `deadline`, `startedAt`, and `endedAt`).
- **Explicit stop controls:** pressing `k` on a stoppable native child stops
  only that activity without cancelling its parent run. Activities that cannot
  be stopped (such as native Claude schedules, ended work, or unconfirmed
  durable activities after a restart) display the exact reason stopping is
  unavailable.
- **Cross-workspace and handoff visibility:** live activities from retiring
  engine generations remain visible during reloads alongside read-only
  activities from other workspaces.

See [Agent sessions](/marbles/reference/operations/agent-sessions#native-agent-activity)
for the full lifecycle, secret redaction, and crash-recovery semantics.

## Steer, pause, or cancel live steps

While a step or workflow is running, you can intervene directly from the
inspector without killing the daemon:

| Key | Action |
| --- | --- |
| `s` | Steer an active agent turn or send input to a running command (`Tab` cycles targets if a step has more than one live target). |
| `p` | Pause the step, or resume a paused step with an optional follow-up prompt. |
| `k` | Cancel the run. |
| `i` | Jump straight to the Feed approval or question this step is waiting on. |
| `d` | Open Diagnostics filtered for logs. |

## Ask the Wizard about a failed or blocked run

On a failed run, or one waiting on an approval, a question, or a pause, press
`Shift+W` to open the [Marbles Wizard](/marbles/dashboard#the-marbles-wizard)
with that run. It shows the failed step, its error, and recent logs, says
what it infers from them, and proposes a next step, such as running the
workflow again or asking an agent for a read-only second opinion. Nothing
runs until you approve it with `y`. `Esc` returns to the same run.

## Tie the stream and events back to your code

The run inspector and live stream are direct reflections of your authoring APIs.
Use this map to jump from what you see in a run to the code that produces or
reacts to it:

| What appears in the TUI | Authoring API behind it | Reference |
| --- | --- | --- |
| Live agent thread (text, tool calls, session turns) | `agent.generate(...)`, `agent.stream(...)`, `agent.session(...)` | [Core / Agents](/marbles/core/agents) |
| Native subagents, background tasks, monitors, and schedules | Claude Code / Codex harness sessions (`agent.session(...)`, `agent.generate(...)`) | [Agent sessions](/marbles/reference/operations/agent-sessions#native-agent-activity) |
| Custom streaming lines in Stream tab | `run.stream.write(value)` and `run.stream.pipe(source)` | [Core / Runtime / Execution](/marbles/core/runtime/execution) |
| Command output in Stream tab | `run.exec(argv, opts?)` and `step("name").exec(cmd)` | [Core / Workflows / Steps](/marbles/core/workflows/steps) |
| Waiting state and inline approval prompt | `await run.ask.approval(...)` and `await run.ask.question(...)` | [Core / Runtime / Approvals](/marbles/core/runtime/approvals) |
| Structured lines in Logs tab and Diagnostics | `feed.log.info(...)`, `warn`, `error`, `debug` | [Core / Runtime / Feed](/marbles/core/runtime/feed) |
| Published reports and saved outputs in Feed | `feed.post(...)`, with `milestone: true` or `artifact` as needed | [Core / Artifacts](/marbles/core/artifacts) |
| Reacting programmatically to run, session, task, or sandbox events | `observe(workflow, ...)`, `observe(agent, ...)`, `observe(tasks, ...)`, `observe(sandbox, ...)` | [Core / Triggers / Observers](/marbles/core/triggers/observers) |

## Following streams from the shell

When you are scripting or running in CI instead of the interactive TUI, use the
CLI counterparts:

```sh
marbles runs --json       # recent runs, statuses, and IDs
marbles watch <runId>     # follow live output until the run settles
```

`marbles watch` exits `0` on completion and `1` on failure or cancellation, and
detaching with `Ctrl+C` never cancels the run. See [CLI reference](/marbles/reference/cli)
for every command and flag.
