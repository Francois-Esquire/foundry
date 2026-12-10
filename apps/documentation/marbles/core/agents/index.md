---
title: Agents
description: Declare static or dynamic Marbles agents, pair prompts with skills and MCP servers, return structured output, and reroute with extend().
sidebar:
  label: Overview
---

An `agent` pairs instructions (`prompt`) with capabilities (`skills` and `mcp`
servers) and an optional model route. The workflow still decides when work
runs and what happens to its output; the agent supplies judgment inside a step
the way a command supplies a test result.

Exports in this pillar: `agent`, `prompt`, `skills`, `models`, `usage`.

## Declare a static agent

```ts
import { agent, skills, step } from "@foundry.sh/marbles";

export const reviewer = agent({
  name: "readme-reviewer",
  prompt:
    "Review README.md for clarity. Report findings without editing files.",
  skills: skills.load().pick("code-review"),
  mcp: [
    {
      id: "issues",
      transport: {
        args: ["--read-only"],
        command: "issues-mcp",
        kind: "stdio",
      },
    },
  ],
});

export const reviewReadme = step("review-readme").do(async () => {
  const reply = await reviewer.generate(
    "Which instructions need clarification?"
  );
  return reply.text;
});
```

- **Export to keep a stable ID.** Tool grants and agent-created triggers key
  off the agent's ID (`name`, else the export identifier, else a digest of its
  prompt). Exporting `reviewer` (or passing `name`) keeps its identity stable
  across prompt edits.
- **Single turn vs. multi-turn.** `reviewer.generate(input, turn?)` and
  `reviewer.stream(input, turn?)` run one turn on a fresh session. Use
  [`reviewer.session()`](/marbles/core/agents/sessions) for multi-turn
  conversations.
- **MCP servers.** Declared under `mcp`, exposing `<id>__<tool>` tools for the
  duration of each host session (sandbox sessions currently reject MCP
  servers).
- **Claude Code host sessions.** The Claude Code CLI runs its own tool loop, so
  Marbles serves the agent's MCP tools and its skill tools (`list_skills`,
  `load_skill`) to it from an in-process MCP server named `foundry`. The CLI
  sees them as `mcp__foundry__<tool>`; `onToolCall` reports the usual
  `<id>__<tool>` and skill tool names. A call no grant covers waits for
  interactive approval, as a sandbox session's does, and the session shows as
  waiting meanwhile. It runs if approved and returns an error the model reads
  if rejected or denied by policy. Without an approver (an unattended run),
  it is refused with an error and keeps its `mcp__foundry__` name. Codex and
  Pi host sessions do not receive these tools yet.
- **Skills need no grant.** `list_skills` and `load_skill` run without a grant
  or an approval in every session. An explicit deny rule still blocks them.

## Choose or change the route with `extend()`

`reviewer.extend({ provider?, model?, settings?, input? })` returns a new agent
handle keeping the same ID, prompt, and skills:

```ts
const fastReviewer = reviewer.extend({
  provider: "codex",
  settings: { temperature: 0 },
});
```

`settings` deep-merge over the base agent's settings (`output` and arrays
replace whole). Because the ID is preserved, approved grants still apply on the
new route.

## Define an agent with a function

Pass a function (`agent(fn)` or `agent(name, fn)`) to build the agent
definition lazily whenever a session opens, which works well for reading live
[`usage`](/marbles/core/agents/models-and-usage), checking
[`models.available()`](/marbles/core/agents/models-and-usage), or tailoring
prompts per `input`:

```ts
import { agent, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const specialist = agent(
  "specialist",
  async (route, input?: { area: string }) => ({
    prompt: `Audit the ${input?.area ?? "general"} subsystem without editing.`,
    provider: route.provider,
  })
);

export const audit = step("audit")
  .input(z.object({ area: z.string() }))
  .do(async ({ area }) => {
    const reply = await specialist
      .extend({ input: { area } })
      .generate("List the top risks.");
    return reply.text;
  });
```

- Runs once per opened session (never at module load, never on `extend()`).
- `route` carries any `provider` or `model` locked by `extend()`, MCP dispatch,
  or session replay; returning a conflicting route fails the opening.
- `input` must be plain JSON (`extend({ input })` freezes a copy) and is
  recorded on `session.ref` for deterministic replay and resume.
- When creating deferred agents inside a helper factory, pass an explicit first
  `name` argument (`agent(\`reviewer-\${team}\`, fn)`) so each instance has its
  own ID.

## Structured output

Import `Output` directly from `"ai"` (`Output.object`, `Output.array`,
`Output.choice`, `Output.json`) and pass it via turn options or agent
`settings`:

```ts
import { agent, step } from "@foundry.sh/marbles";
import { Output } from "ai";
import { z } from "zod";

export const triage = agent({ prompt: "Triage issues for this repository." });

const verdict = Output.object({
  schema: z.object({
    labels: z.array(z.string()),
    severity: z.enum(["low", "medium", "high"]),
  }),
});

export const triageIssue = step("triage")
  .input(z.object({ issue: z.string() }))
  .do(async ({ issue }) => {
    const { output } = await triage.generate(issue, { output: verdict });
    return output;
  });
```

Claude Code, Codex, and direct API providers receive the schema and Marbles
validates the parsed reply.

Explore the rest of this pillar:
- [Sessions](/marbles/core/agents/sessions)
- [Prompts and skills](/marbles/core/agents/prompts-and-skills)
- [Models and usage](/marbles/core/agents/models-and-usage)
- [Providers](/marbles/core/agents/providers)
