---
title: Marbles Ethos
description: Turn the routines you repeat with a coding agent into named Marbles workflows you can run by hand, on workspace events, or through MCP.
sidebar:
  label: Ethos
date: 2026-11-24
lastModified: 2027-01-01
---

Most developers already run multi-agent workflows by hand. You implement a
change with one agent, open a second terminal to run an adversarial review with
a model from a different vendor, run tests, check the result in a browser, and
paste the findings back into the first session. Tomorrow you type the whole
thing out again.

That kind of repetition happens outside engineering too: compiling a morning
briefing from Slack and GitHub, checking whether design tokens drifted from
Figma, or reviewing a spec against a checklist before sharing it.

Marbles exists so you write those routines once, wire each agent with the right
prompt, skills, and MCP servers, and stop re-explaining your own process.

## Naming a workflow gives you a shortcut

Write the routine once, give it a name, and invoke it anywhere. Here is an
adversarial code review that runs two models from two different vendors in
parallel and combines their findings:

```ts
import { agent, step, workflow } from "@foundry.sh/marbles";
import { z } from "zod";

export const claudeReviewer = agent({
  name: "adversarial-claude",
  provider: "claude-code",
  prompt:
    "Try to break this diff. Report concrete defects with file and line numbers. Do not edit files.",
});

export const codexReviewer = agent({
  name: "adversarial-codex",
  provider: "codex",
  prompt:
    "Audit this diff for edge cases, race conditions, and missing tests. Do not edit files.",
});

const claudePass = step("claude-pass").do(
  async () =>
    (await claudeReviewer.generate("Review `git diff main...HEAD`.")).text
);

const codexPass = step("codex-pass").do(
  async () =>
    (await codexReviewer.generate("Review `git diff main...HEAD`.")).text
);

const combine = step("combine")
  .input(z.object({ claude: z.string(), codex: z.string() }))
  .do((input) => input);

export const adversarialReview = workflow("adversarial-review")
  .parallel({ claude: claudePass, codex: codexPass })
  .next(combine);
```

Once `adversarial-review` has a name, three ways of using it open up without
rewriting a line:

- **Run it yourself.** Type `marbles trigger adversarial-review` instead of
  juggling two terminals and two prompts.
- **Let your coding agent fire the shortcut.** Connect your editor or CLI agent
  to `marbles mcp` ([Call from your coding agent](/marbles/get-started/mcp-shortcuts)).
  Instead of writing a three-paragraph prompt explaining how to review the
  branch, just say "run `adversarial-review`".
- **Make it event-driven.** Attach a `monitor`, a `schedule`, or an
  `observe(tasks, ...)` handler so every incoming PR task triggers the review
  on its own.

The same pattern scales from a 30-line check to a full engineering chain:
implement in a worktree, run a two-vendor adversarial review, verify the result,
and pause for your sign-off before pushing.

## Code owns the routine, agents own the judgment

Most daily workflows are mechanical work with pockets of judgment. Running
lint, creating a Git worktree, checking exit codes, parsing JSON, retrying
flaky commands, and pausing for human approval are better handled by plain
TypeScript. Reading an unfamiliar diff, weighing trade-offs, or drafting a fix
against acceptance criteria is where a model earns its keep.

Stuffing an entire pipeline into one long agent prompt burns tokens on control
flow and hopes the model remembers step four. In Marbles, your TypeScript owns
the control flow:

- A `step` runs one command, check, or bounded agent turn and returns plain JSON.
- A `workflow` wires steps in series or parallel and checks every boundary with
  Zod or any Standard Schema library.
- An `agent` gets a focused prompt, narrowed `skills`, its own MCP tools, and
  an optional structured `Output` schema so downstream code never parses prose.

Your automations stay short enough to read in 30 seconds, live in Git beside
your project, and run locally using the CLIs and accounts you already pay for.

## Three rules to keep in mind

- **Exports are registration.** Marbles discovers declarations strictly from
  module exports in `.foundry/marbles/`. Keep module top level to declarations
  and put real work inside callbacks so `marbles list` stays fast and
  side-effect free.
- **Callbacks take only their own data.** There is no `ctx` bag to thread
  through helper functions. Import [`run`](/marbles/core/runtime/execution),
  [`feed`](/marbles/core/runtime/feed),
  [`workspace`](/marbles/core/environments/workspaces), and
  [`tasks`](/marbles/core/tasks) directly wherever you need them.
- **Hot-reloaded on save.** One local daemon hosts your attached workspaces.
  Save a file in `.foundry/marbles/` and the daemon loads the new version in
  the background without dropping waiting approvals or observer cursors.

Explore every building block in [Core](/marbles/core/workflows), or continue
through Concepts.

Next: [Continuous loops](/marbles/concepts/continuous-loops).
