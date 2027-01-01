---
title: Marbles Sessions
description: Open multi-turn conversations, continue them across runs with session.ref, run inside sandboxes, and inspect live session stats.
sidebar:
  label: Sessions
date: 2026-12-04
lastModified: 2027-01-01
---

A **session** is one conversation with an agent, and a **turn** is one request
and reply inside it. Open a session with `reviewer.session(options?)` (or
`agent.session(reviewer, options?)`).

## Multi-turn conversations

```ts
import { agent, step } from "@foundry.sh/marbles";

export const reviewer = agent({
  name: "reviewer",
  prompt: "Review this repository without editing files.",
});

export const deepReview = step("deep-review").do(async () => {
  const session = await reviewer.session();
  const first = await session.generate("List the riskiest modules.");
  const second = await session.generate(
    "Focus on the top risk and propose a concrete fix."
  );
  return { first: first.text, second: second.text, session: session.ref };
});
```

A session handles one turn at a time. Await each `.generate(...)` or
`.stream(...)` call before sending the next.

## How a session joins the run

When opened inside a step, a session binds automatically to the active run:

- Inherits `run.cwd` (including inside a Git worktree). Pass `{ cwd }` only to
  override the host directory.
- Auto-drills into the run's active sandbox when configured, or pass
  `{ sandbox: box }` explicitly (do not pass both `cwd` and `sandbox`).
- Streams output into the step and aborts when the run is cancelled or paused.

A prompt telling an agent not to edit files is an instruction, not a permission
boundary. Use [sandboxes](/marbles/core/environments/sandboxes) and
[permission profiles](/marbles/reference/operations/safety) to enforce real boundaries.

## Continue a conversation across runs

A live `Session` cannot be returned from a step. Return its serializable
`session.ref` instead, and pass `{ session: ref }` in a later step or run:

```ts
import { agent, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const reviewer = agent({
  name: "reviewer",
  prompt: "Review this repository without editing. Track unresolved findings.",
});

const sessionRef = z.object({
  id: z.string(),
  implementation: z.string().optional(),
  instance: z.string().optional(),
  model: z.string().optional(),
  provider: z.string().optional(),
});

export const reviewProject = step("review-project")
  .input(z.object({ request: z.string(), session: sessionRef.optional() }))
  .do(async ({ request, session: prior }) => {
    const session = await reviewer.session(prior ? { session: prior } : {});
    const reply = await session.generate(request);
    return { text: reply.text, session: session.ref };
  });
```

Keep the full `session.ref` intact (`id`, `provider`, `model`,
`implementation`, `instance`). A session stays pinned to the provider, model,
and configured instance that opened it; mismatching routes fail with
`SESSION_ROUTE_CONFLICT` or `SESSION_ROUTE_UNRECOVERABLE`. Inspect saved
conversations with `marbles sessions`.

## Live session tracking and stats

Marbles tracks every session opened across steps and nested workflows in real
time on both [`run.sessions`](/marbles/core/runtime/execution) and
[`workflow.sessions`](/marbles/core/workflows/composition):

```ts
import { agent, workflow } from "@foundry.sh/marbles";

const reviewer = agent({ name: "reviewer", prompt: "Review the diff." });
const all = workflow.sessions.list();
const active = workflow.sessions.active();
const reviewerSessions = workflow.sessions.byAgent(reviewer);
const stats = workflow.stats; // { sessions, agents, turns, tokens, costUsd?, durationMs }
```

Each tracked entry exposes `{ id, agentId, kind, ref, status, stats, stepPath, createdAt, updatedAt }`.
`agent` is also observable via `observe(agent, ...)` for `session.created`,
`session.updated`, and `session.messages.appended` events.

For permission profiles, compaction, child agents, and low-level turn settings,
see the [Agent sessions reference](/marbles/reference/operations/agent-sessions).

Next: [Prompts & skills](/marbles/core/agents/prompts-and-skills).
