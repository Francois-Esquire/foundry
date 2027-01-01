---
title: Marbles Security
description: Understand real trust boundaries in Marbles, from prompts and Git worktrees to sandboxes, tool profiles, secrets, and approval gates.
sidebar:
  label: Security
date: 2026-12-04
lastModified: 2027-01-01
---

Running automations locally and unattended only works if you know what a step
or agent can touch. The most common mistake with AI tooling is treating a
sentence in a prompt as a security wall.

Marbles gives you four layers of protection. Pick the layer that matches the
risk of the job.

## Layer 1: know what runs as your user

Your modules in `.foundry/marbles/*.ts` are ordinary TypeScript running with
your host user's permissions. Marbles does not sandbox top-level module code,
raw `fetch`, or `node:fs` calls inside a step body. Read any automation module
before running it, just like any build script in your repo.

Writing "Do not edit files" in an agent's `prompt` is an instruction for the
model, not an enforceable permission. When a mistake would be costly, enforce a
real boundary below.

## Layer 2: isolate files and execution

| Risk level | Environment | What it protects |
| --- | --- | --- |
| Read-only check on a trusted repo | Default `workspace` | Nothing isolated; fastest for lint, tests, and inspection. |
| Agent editing code or running Git | Git worktree (`worktree: true` or `worktree.create`) | Keeps your working directory and checked-out branch untouched. Shares the repo `.git` directory and runs as your host user. |
| Untrusted code, third-party scripts, or autonomous fixes | `sandbox(...)` | Isolates commands and agent sessions inside a container. |

Sandboxes start with conservative defaults:

- Network access is disabled by default (`network: "none"`). Open only the
  hosts and ports a session needs with an explicit allowlist.
- Mounting a workspace requires a trusted root (`"."` or a declared
  `workspace(...)`). Arbitrary host paths are rejected.
- Host authentication directories (`~/.ssh`, `~/.aws`, `~/.foundry`) are never
  mounted automatically.
- Executing binaries from a mounted workspace requires opting in with
  `executable: true`.

See [Environments](/marbles/core/environments) for configuring worktrees and
sandboxes per workflow or across the workspace.

## Layer 3: lock down agent tools in sandboxes

Restrict which tools an agent can call with a harness permission `profile`.
It applies to sandbox and host sessions alike, and a step or workflow can set
one for every session it opens with `.config({ profile })`:

```ts
const session = await coder.session({
  sandbox: box,
  profile: {
    mode: "scheduled",
    allowedTools: ["Read", "Edit", "Write", "Glob", "Grep", "Bash(bun test:*)"],
    disallowedTools: [],
    unresolved: "deny",
    maxSteps: 20,
  },
});
```

With `unresolved: "deny"`, any tool outside `allowedTools` is rejected when
nobody is watching. Approved tool grants and agent-created triggers are keyed
by the agent's stable ID (`name` or export name), so give read-only and
read-write agents distinct explicit names.

## Layer 4: gate irreversible effects behind people

Even a well-sandboxed agent should not push branches, merge pull requests,
deploy services, or send external messages without a check. Put
[`run.ask.approval`](/marbles/core/runtime/approvals) at the start of its own
delivery step, display the exact commit SHA and artifact version in the Feed,
and wait for your sign-off.

## Secrets and environment hygiene

- **Do not hardcode API keys in `.foundry/marbles/`.** Provider plugins such as
  `vercel` and `gateway` store the environment variable name (like
  `"AI_GATEWAY_API_KEY"`), not the secret value itself.
- **No implicit `.env` auto-loading.** The CLI refuses runs when Bun implicitly
  loaded `.env` files so stray local secrets are not silently handed to
  background automations. Export only the variables your daemon needs before
  running `marbles start`.

See [Safety and limits](/marbles/reference/operations/safety) and
[Agent sessions](/marbles/reference/operations/agent-sessions) for full
authorization details.
