---
title: Marbles Agent Session Options
description: Configure advanced Marbles agent.session options for host and MicroSandbox runs, tool permissions, questions, child agents, and triggers.
sidebar:
  label: Agent sessions
date: 2026-12-04
lastModified: 2027-01-01
---

For the authoring model, start with [Agents](/marbles/core/agents) and [Sessions](/marbles/core/agents/sessions).
This page covers the advanced options of `agent.session(definition, options)` (and `reviewer.session(options)`).

The contracts come from [Agents](https://github.com/Francois-Esquire/foundry/blob/main/packages/agents/README.md),
with provider resolution from [Models](https://github.com/Francois-Esquire/foundry/blob/main/packages/models/README.md)
and sandbox commands and tools from [Sandbox](https://github.com/Francois-Esquire/foundry/blob/main/packages/sandbox/README.md).
Marbles binds their lifetime to the owning step. Read
[Durability](/marbles/concepts/durability#replay-is-different-from-retry)
for the difference between continuing a conversation, replaying a step,
and retrying a failed attempt.

| Session kind | Options |
| --- | --- |
| Both | `session`, `profile`, `authority`, `question`, `runtimeMode`, `compaction`, `allowHandoff`. |
| Host | `cwd`, `maxTurns`, `authorization`; credentials belong to the installed CLI. |
| Sandbox | `sandbox`, `apiKey`, `oauthToken`. A sandbox selects its working directory through its mounts; `cwd` is not accepted. |

`session` is an existing `Session` or its serializable `SessionRef`.
Native CLI sessions manage their own compaction and reject an explicit
`compaction` setting. Network-model sessions support host compaction settings.

## Coding inside MicroSandbox

Configure the [sandbox runtime](/marbles/core/environments/sandboxes)
before running this example. It edits the mounted project and requires a
working `bun test` command. Review the permission profile for your project.

A sandbox session prepares the Linux CLI before its first turn. MicroSandbox
consumes the base image directly. For Claude Code, a sandbox supports API keys
(`ANTHROPIC_API_KEY`), corporate bearer gateways (`ANTHROPIC_AUTH_TOKEN` +
`ANTHROPIC_BASE_URL`), env-backed Bedrock or Microsoft Foundry routes
(`CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_FOUNDRY`), allowlisted non-OAuth
`env` entries from trusted user or enterprise `managed-settings.json`, explicit
`claude setup-token` tokens (`oauthToken` / `CLAUDE_CODE_OAUTH_TOKEN`), or
per-account persistent Claude sandbox sign-in under
`~/.foundry/auth/claude-code/<account>/` (`marbles providers login claude-code`,
supporting `--sso` and `--console`, or via Onboarding, Setup, or Settings,
mounted only when the sandbox opts in with `auth: "claude-code"` or
`"claude-code:<id>"` and network access). Marbles never reads the host Claude
login (`.credentials.json` or Keychain), never copies host GCP ADC into
sandboxes, and never reads untrusted repo `.claude/settings.json`. Codex uses
the selected provider instance's API key, or its subscription login when no key
is configured. Pi sandbox sessions use API keys and do not forward saved OAuth
logins.
A native CLI session can supply an explicit `apiKey`. A Claude Code session
can instead supply an explicit `oauthToken`.
For API-key and setup-token sessions, only the selected credential enters the
sandbox process and host login directories stay on the host. When a sandbox
explicitly opts into `auth: "claude-code"` (or `"claude-code:<id>"`), only that
account's `~/.foundry/auth/claude-code/<account>/` directory is bind-mounted
read-write into that sandbox so Claude Code can refresh its own login (processes
inside that sandbox can read that mounted directory, while your host login
directory remains untouched). Use `network: "open"` (or allow Anthropic's OAuth
refresh endpoint alongside `api.anthropic.com`) when pairing `auth: "claude-code"`
with an allowlist. See
[Named provider instances](/marbles/core/agents/providers#named-provider-instances).

```ts
import { agent, sandbox, step } from "@foundry.sh/marbles";

export const coder = agent({
  provider: "claude-code",
  model: "sonnet",
  prompt: "Make focused fixes in /workspace and verify them with bun test.",
});

export const fixFixture = step("fix-fixture").do(async () => {
  const box = await sandbox.start({
    image: "docker.io/oven/bun:1-slim",
    executable: true,
    network: {
      mode: "allowlist",
      destinations: [{ host: "api.anthropic.com", ports: [443] }],
    },
  });
  const session = await coder.session({
    sandbox: box,
    profile: {
      mode: "scheduled",
      allowedTools: [
        "Read",
        "Edit",
        "Write",
        "Glob",
        "Grep",
        "Bash(bun test:*)",
      ],
      disallowedTools: [],
      unresolved: "deny",
      maxSteps: 20,
    },
  });
  return (
    await session.generate("Fix the failing test without changing the test.")
  ).text;
});
```

Network access defaults to disabled, and executable workspace mounts are opt-in.
Native session history currently resumes only while the same container remains
alive; reopening against a replacement container fails explicitly. Scheduled
approval requests are recorded and denied for that invocation.

## Tool approvals and model questions

For interactive work in the dashboard, use `mode: "attended"` and
`unresolved: "ask"`. Tool approvals appear in the Feed. Choose approval for
one invocation, a grant for the current session, or denial with an optional
reason. The run and step show "Waiting for approval" while the same agent
turn remains alive. Pause, steer and cancel remain available.

Model questions appear in the same Feed with "Waiting for answer" on the run.
Claude's native `AskUserQuestion` and the shared `ask_user` tool return the
person's actual answers. Codex uses `ask_user` in ordinary coding mode; its
native app-server question requests use the same callback. A declined question
is never treated as a permission grant or an invented answer. Multiple-choice
questions accept a listed choice or a custom answer; multiple selections use
semicolon-separated text.

### Permissions for a later run

A scheduled permission profile never waits for someone. Refused requests appear as
"Future permission" entries. Approving one persists a tool grant for that agent
in the workspace, so a later run can proceed; it does not replay the refused
action. Deferred entries and grants survive a host restart. Live unanswered
requests are cancelled when their turn stops. Model questions in unattended
runs produce a feed notice and return an explicit decline.

### Agent identity

Grants and agent-created triggers belong to the agent's ID, so
the id must stay the same when the module around it changes. It is
`agent({ name })` when given, else the top-level `const` the call is assigned
to, else `agent-` and a digest of its prompt. The route is not part of it:
`agent.extend(...)` keeps the id on another provider or model. Two agents
with one id and different prompts fail at import; rename one or name it. A
trigger also belongs to the session that created it: `list_automations`
shows only the calling session's own.

## Embedding session controls

The CLI and dashboard bind these interactions automatically. An embedding
host uses the `Engine` with its artifact and session stores. `askable` tells
the engine whether the host can answer questions. A host
can override `authority` or `question` on a session.
Custom callbacks must remain abortable and must not call the workflow `ask`
suspension API. Custom authority stores retain responsibility for their own
restart recovery; the default runtime persists its grants locally.

Embedding hosts register network providers on the `Models` they hand the
engine.
These use the built-in coding loop with scoped sandbox tools, a step limit, and
compaction. The existing OpenAI-compatible gateway provider also supports
OpenRouter configuration. Sessions without `sandbox` keep the host execution
path; they accept a permission `profile` like sandbox sessions, but the
`apiKey` and `oauthToken` credential options require a sandbox.

## Child agents and automation

### Delegated sessions

Sandbox sessions expose a `delegate` tool that opens a child session with the
same harness, model, MicroSandbox, and permission profile. It waits for the
child's result. Each open parent session permits eight launches, two active
children across its delegation tree, and at most three nested levels. Child
questions and approvals remain live feed requests. Cancelling the parent
cancels its children; selecting a child and pressing `k` stops only that child
when its adapter advertises the control.

### Native agent activity

The run tree also shows native Claude and Codex subagents, background tasks,
monitors, and schedules. Native activity is separate from workflow steps and
keeps a stable identity across turns of the same session. Its details show its
harness, owning session, state, explicit stop availability (including the reason
when stopping is unavailable), lifetime, redacted summary, and typed fields when
the provider supplies them (`command`, `schedule`, `prompt`, `deadline`,
`startedAt`, and `endedAt`).

All activity text fields are redacted before persistence and display, covering
secret environment assignments (such as `*_KEY`, `*_TOKEN`, `*_SECRET`,
`*_PASSWORD`, and `*_CREDENTIAL`), equals- and whitespace-separated secret
flags (consuming complete shell words, including adjacent quoted/unquoted
fragments, backslash-escaped whitespace, unspaced commas, and backslash-newline
line continuations), user-password flags, complete URL userinfo across any URL
scheme (including password-only, token-only, and passwords containing `@`,
while leaving `@` in paths, queries, and SCP-style addresses intact),
authorization headers and schemes, `Cookie` and `Set-Cookie` headers (quoted or
unquoted), and curl `--cookie`/`-b` cookie strings (leaving cookie file paths
intact). `command` and `prompt` keep an explicit larger bound with a visible
truncation marker (`… [truncated]`), while summaries keep their shorter cap.

The session recorder is the single authority for activity lifecycle transitions
and revisions. It persists the last known execution order and population
membership beside each stored activity record so a task resumed by the provider
under the same identity with a strictly newer execution run (or an explicit
ordered `task_started` reopen) reopens as active even after a restart, while
stale frames from earlier runs are rejected and a finished task whose prior
execution order is unknown is never reopened by a later ordered progress or
snapshot frame. Missing contact for session-scoped activity displays `unknown`,
never an inferred successful completion. Activity history is recorded in agent
sessions and held in memory by the running engine, and the dashboard displays
bounded live activities from retiring engine generations.

On crash recovery, session-scoped activities whose owning run ended are closed
out as failed through the session recorder. Durable `lifetime: "sandbox"`
activities are never failed merely because a turn completed without reporting
them: after a restart, an unconfirmed durable activity keeps its last known
active status with stop unavailable until confirmed. Absence ends an activity
only when the provider delivers an authoritative snapshot for a stated
population (such as background tasks or session-scoped crons), and only
activities known to belong to that population are reconciled.

Codex keeps one app-server connection per session, derives subagent titles from
provider spawn prompts or thread metadata without letting follow-up `sendInput`
or `wait` calls overwrite them, and observes subscribed children between parent
turns. A child with a known active native turn can be stopped without
interrupting its parent. Claude tracks `background_tasks_changed`, `TaskStop`,
`ScheduleWakeup` (correlated with `session_crons` into one activity), `Monitor`,
`CronCreate`/`CronDelete` (trusting provider durability results and ignoring
deletes for unseen crons), background `Bash`, and subagents while filtering out
`ambient` work (ending an already published activity if a later frame marks it
ambient, then suppressing further updates). Claude exposes task and subagent stopping while its query is
active; native Claude schedules cannot be stopped from Marbles and report that
explicitly. Its current provider transport closes after the parent result, so
detached session-scoped Claude activity is not continuously observed. Claude
native `AskUserQuestion` carries child attribution. The provider's generic MCP
bridge does not expose enough correlation to attribute an arbitrary native
child's shared `ask_user` call reliably.

### Create and manage triggers

Every sandbox harness receives these authorized host tools:

- `list_automation_targets` lists registered workflows and input schemas.
- `create_automation` accepts a session-local idempotency `key`, `workflow`,
  `input`, and `at`, such as `"1h"` or `{ "hour": 9, "minute": 30 }`.
- Adding `source: { "kind": "files", "glob": "src/**/*.ts" }` or
  `{ "kind": "http", "url": "https://example.com/status" }` creates a change
  monitor at that cadence.
- `list_automations`, `set_automation_enabled`, and `delete_automation` manage
  the calling agent session's records. Delegated children own their own records.

Repeating a creation key returns its existing record. After deletion, reusing
that key creates a fresh automation ID and execution history. An older firing
can finish independently without delivering its pending work to the new trigger.

The usual tool approval policy governs these operations. Marbles stores durable
trigger definitions under workspace state and executes them through its existing
schedule loop. Calendar times use the host's local timezone. Creation time
anchors the first firing across restarts. Resuming an overdue trigger fires it
once, without queueing missed intervals. File globs stay relative to the
configured workspace. HTTP monitors may use origins already
selected by configured HTTP monitors. Redirects are refused. Invalid recovered records remain disabled and display diagnostics.

Managed triggers show their owner and durable lifetime. Select one and press
`p` to pause/resume or `k` to delete it. These actions affect future firings;
an already running workflow retains its own controls. Native CLI schedules
remain owned by that CLI and are not silently copied into Marbles. Monitor
startup failures retain pending delivery for retry; a crash between launch and
acknowledgement can redeliver, so target workflows should tolerate duplicates.

Schedules and monitors execute while the Marbles loop is running. Their
state survives a restart.

## Compaction and streaming

Network-model sessions accept `compaction: true` or custom settings, and `false` disables compaction.
Compaction defaults off on the host and on for the built-in sandbox coding
harness. Native CLI sessions manage their own compaction and reject host
compaction settings. Both `generate` and `stream` follow steering prompts;
a steered stream emits one final finish event, and its final promises describe
the last turn.
