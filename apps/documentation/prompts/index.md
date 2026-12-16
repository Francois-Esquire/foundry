---
title: Prompts
description: Author portable prompts with @foundry.sh/marbles and the prompt tag, or render and check dialects for Claude Code, Codex, Pi, Antigravity, Grok, Hermes, and OpenCode via @foundry/prompts.
sidebar:
  label: Introduction
---

Use the `prompt` tag in `@foundry.sh/marbles` to write one prompt that can refer to skills, files, and other agents across providers.

Each harness uses its own notation: Claude Code invokes a skill as `/name`,
Codex mentions one as `$name`, Pi loads one as `/skill:name`, Grok and Hermes
open a message with `/name`, and harnesses without an inline skill sigil
(Antigravity, OpenCode, and direct API models) read semantic prose
(`skill "name"`). File references render as `@path` across file-aware harnesses
and as backticked prose (`` `src/auth` ``) on Hermes and direct API models.
Agents render as `@"name (agent)"` in Claude Code, `@name` in OpenCode, and
semantic prose (`agent "name"`) elsewhere.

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
  prompt: prompt`Use $code-review on @src/auth, follow ${reviewChecklist}, and consult ${security}.`,
});
```

When a Marbles session opens and resolves its provider, Marbles renders both
agent `Prompt` values and skills authored with `prompt.skill` automatically for
Claude Code, Codex, Pi, Antigravity, Grok, Hermes, OpenCode, or direct API
models. `prompt.skill` preserves optional leading YAML frontmatter verbatim and
parses, highlights, lints, and renders the body on the `"template"` surface (so
`$ARGUMENTS`, `\${CLAUDE_SKILL_DIR}`, and `` !\`cmd\` `` are first-class without
`template-only` warnings). Nested prompts (`prompt\`${header}\\n${body}\``)
compose without flattening inner references. See
[Prompts & skills in Marbles](/marbles/core/agents/prompts-and-skills) for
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
