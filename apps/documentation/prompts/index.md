---
title: Portable Prompts
description: Write a prompt once in TypeScript and render its skill, file, and agent references in the dialect of each Marbles harness.
sidebar:
  label: Introduction
date: 2026-11-12
lastModified: 2027-01-01
---

## One prompt, many dialects

Your team has a checklist for code reviews. You want to use it in Claude Code
today and OpenCode tomorrow. Write the request once with the `prompt` tag from
`@foundry.sh/marbles`.

```ts
import { prompt } from "@foundry.sh/marbles";

export const review = prompt`$review-checklist @src/cart.ts.
Ask @"reviewer (agent)" about refunds.`;
```

The tag keeps the references separate from the surrounding text. In this
example, `$review-checklist` names a skill, `@src/cart.ts` names a file, and
`@"reviewer (agent)"` names another agent. Use names your harness can resolve.
A mention alone doesn't install a skill or give an agent access to a file.

Marbles renders the prompt for Claude Code, Codex, Pi, OpenCode, Antigravity,
Hermes, and Grok Build through the Cursor SDK. Select the
[provider](/marbles/core/agents/providers#built-in-providers) on the agent
that receives the request.

## Speak their language

Try moving the skill from the start of a message into a sentence.
Here are three ways a harness can read the same reference, alongside
the plain text sent to a direct API model.

| Destination | `$review-checklist @src/cart.ts` | `Use $review-checklist on @src/cart.ts` |
| --- | --- | --- |
| Claude Code | `/review-checklist @src/cart.ts` | `Use /review-checklist on @src/cart.ts` |
| Codex | `$review-checklist @src/cart.ts` | `Use $review-checklist on @src/cart.ts` |
| Pi | `/skill:review-checklist @src/cart.ts` | `Use skill "review-checklist" on @src/cart.ts` |
| Direct API | `` skill "review-checklist" `src/cart.ts` `` | `` Use skill "review-checklist" on `src/cart.ts` `` |

Pi expects a skill invocation at the beginning of the message. In the second
column of examples, Marbles spells out the skill name in words. A model can
read that name without a native invocation. If you need the checklist's
instructions in the session, load the skill explicitly.

Across the other harnesses, Grok and Hermes also open a message with `/name` for
skills, while Antigravity and OpenCode use semantic prose (`skill "name"`). File
references render as `@path` across file-aware harnesses and as backticked prose
(`` `src/cart.ts` ``) on Hermes and direct API models. Agents render as
`@"name (agent)"` in Claude Code, `@name` in OpenCode, and semantic prose
(`agent "name"`) elsewhere.

## Portable prompts in Marbles

`@foundry.sh/marbles` exports the `prompt` tagged template
and `Prompt` type. Author prompts once using Foundry's base syntax (`$skill`,
`@file`, `@"agent (agent)"`), or interpolate `agent` definitions, inline skills
from `skills.define(...)`, and nested `Prompt` values directly:

```typescript
import { agent, prompt, skills } from "@foundry.sh/marbles";

const reviewChecklist = skills.define(
  prompt.skill`
---
name: review-checklist
description: Check diffs for regressions and missing tests
---
List high-severity issues first with file paths. Review $ARGUMENTS on @AGENTS.md.
`
);

export const security = agent({
  name: "security-auditor",
  prompt: "Audit authentication and permission boundaries.",
});

export const reviewer = agent({
  name: "reviewer",
  skills: skills.load().add(reviewChecklist).pick("review-checklist"),
  provider: "opencode",
  prompt: prompt`Follow ${reviewChecklist} on @src/auth and consult ${security}.`,
});
```

Here the agent loads the checklist and refers to it by the same definition. To
change harnesses, change the reviewer's `provider` — Marbles renders both agent
`Prompt` values and skills authored with `prompt.skill` automatically for that
provider's dialect. `prompt.skill` preserves optional leading YAML frontmatter
verbatim and parses, highlights, lints, and renders the body on the `"template"`
surface (so `$ARGUMENTS`, `\${CLAUDE_SKILL_DIR}`, and `` !\`cmd\` `` are
first-class without `template-only` warnings). Nested prompts
(`prompt\`${header}\\n${body}\``) compose without flattening inner references.
See [Prompts & skills in Marbles](/marbles/core/agents/prompts-and-skills) for
skill discovery and agent session integration.

## The `@foundry/prompts` workspace library

Marbles bundles `@foundry/prompts`, a private workspace package in the Foundry repository. Its
Web-standard root entry exports `prompt`, `direct`, `assemble`, `ref`, `Parser`,
`HIGHLIGHT_SCOPES`, and `check`, while stock harness dialects live at opt-in
provider subpaths (`@foundry/prompts/providers/antigravity`,
`@foundry/prompts/providers/claude-code`, `@foundry/prompts/providers/codex`,
`@foundry/prompts/providers/grok`, `@foundry/prompts/providers/hermes`,
`@foundry/prompts/providers/opencode`, and `@foundry/prompts/providers/pi`).

Render an immutable `Prompt` against any dialect or inspect its parsed
references directly:

```typescript
import { direct, prompt } from "@foundry/prompts";
import { claudeCode } from "@foundry/prompts/providers/claude-code";
import { codex } from "@foundry/prompts/providers/codex";
import { pi } from "@foundry/prompts/providers/pi";

const header = prompt`Use $code-review on @src/auth.`;
const body = prompt`Ask @"reviewer (agent)".`;
const review = prompt`${header}\n${body}`;

review.references; // [skill("code-review"), file("src/auth"), agent("reviewer")]
review.render(claudeCode).text;
// 'Use /code-review on @src/auth.\nAsk @"reviewer (agent)".'
review.render(codex).text;
// 'Use $code-review on @src/auth.\nAsk agent "reviewer".'
review.render(pi).text;
// 'Use skill "code-review" on @src/auth.\nAsk agent "reviewer".'
review.render(direct).text;
// 'Use skill "code-review" on `src/auth`.\nAsk agent "reviewer".'
```

Hosts that validate prompts against known skills, agents, and files can assemble
a scoped `Prompts` instance with `assemble(...)` to inspect diagnostics
(`unresolved-reference`, `foreign-notation`, `misread-reference`,
`unsupported-reference`, `template-only`, `consumed-by-harness`):

```typescript
import { assemble, ref } from "@foundry/prompts";
import { claudeCode } from "@foundry/prompts/providers/claude-code";
import { codex } from "@foundry/prompts/providers/codex";
import { pi } from "@foundry/prompts/providers/pi";

const mine = assemble({
  dialects: { claude: claudeCode, codex, pi },
  sources: [{ agent: ["reviewer"], skill: ["code-review"] }],
  strict: false,
  surface: "message",
});

const rendered = mine.claude`/code-review @src/auth, then ask ${ref.agent("reviewer")}.`;
rendered.ok; // true
rendered.diagnostics; // []
```

## In the editor

[Editor support](/prompts/editor) covers a VS Code extension that highlights
these references as you write them, in TypeScript and in skill, agent, and
rule files. [Linting](/prompts/lint) covers the ESLint, Oxlint, and Biome rules
that check them statically using `@foundry/prompts`.

![One review written for Claude Code, Codex, and Pi, each reference highlighted in VS Code](../_shared/prompts/harnesses-dark.png)

## Frequently asked questions

### Do I need to install a separate package to use Portable Prompts?

No. `@foundry.sh/marbles` re-exports the `prompt` tagged template, `prompt.skill`, and `Prompt` type directly. Inside the Foundry monorepo, the underlying MIT-licensed, Web-standard engine lives in `@foundry/prompts`.

### Which coding-agent harnesses are supported?

Built-in dialects render references for Claude Code, Codex, Pi, OpenCode, Antigravity, Hermes, Grok Build (via the Cursor SDK), and plain-text direct API models. Changing an agent's `provider` in Marbles automatically re-renders both its prompt and any `prompt.skill` bodies into the target dialect.

### Does mentioning `$skill` or `@file` install a skill or grant file access?

No. References capture structured intent and render into each harness's native syntax; they do not install missing skills or bypass permission boundaries. Attach skills with `skills.load()` or `skills.define()` and control file and tool access through agent permission profiles.

### How can I catch broken prompt references before running an agent?

Use `@foundry/linting` to check skill, agent, file, and command references statically in ESLint, Oxlint, or Biome, use `assemble(...)` for typed runtime diagnostics (`unresolved-reference`, `foreign-notation`, `template-only`), and install the Foundry Prompts VS Code extension for live syntax highlighting.
