---
title: Marbles Prompts & Skills
description: Write portable prompts for every Marbles coding harness and load reusable skills from your project, workspace, or TypeScript.
sidebar:
  label: Prompts & skills
date: 2026-12-04
lastModified: 2027-01-01
---

A skill holds instructions your team reuses. A [prompt](/prompts) can refer to
that skill, the files under review, and another agent. Choose a
[harness](/marbles/core/agents/providers#built-in-providers) on the agent.
Marbles translates the references when the session opens.

## Portable prompts (`prompt`)

Use the `prompt` tagged template for an agent's system prompt or any turn
passed to `.generate(...)` or `.stream(...)`. Interpolate `agent` instances,
inline skills from `skills.define(...)`, or nested `Prompt` values directly:

```ts
import { agent, prompt, skills } from "@foundry.sh/marbles";

const reviewChecklist = skills.define({
  manifest: `---
name: review-checklist
description: Check diffs for regressions and missing tests
---
List high-severity issues first with file paths.`,
});

export const security = agent({
  name: "security-auditor",
  prompt: "Audit authentication and permission boundaries.",
});

export const reviewer = agent({
  name: "reviewer",
  skills: skills.load().add(reviewChecklist).pick("review-checklist"),
  prompt: prompt`Follow ${reviewChecklist} and consult ${security} on auth changes.`,
});
```

When a session opens and resolves its provider, Marbles renders the prompt in
that provider's dialect (or semantic prose for direct API providers). Prompts
compose by nesting (`` prompt`${header}\n\n${body}` ``) and work identically
inside deferred `agent(() => ...)` definitions.

An interpolation that is `false`, `null`, or `undefined` writes nothing, so a
section can be conditional inline:

```ts
prompt`Review the diff.${truncated && " The diff was truncated."}`;
```

## Skills (`skills` and `prompt.skill`)

Skills package reusable markdown instructions and companion files that an agent
can load on demand. Use `prompt.skill` to author portable skill manifests with
optional leading YAML frontmatter: frontmatter is preserved verbatim, while the
body is parsed, highlighted, linted, and rendered on the `"template"` surface
in each session's target harness dialect.

```ts
import { prompt, skills } from "@foundry.sh/marbles";

const inline = skills.define({
  manifest: prompt.skill`
---
name: review
description: Review diffs concisely
---
Focus on correctness and test gaps for $ARGUMENTS. Inspect @AGENTS.md and run !\`git diff\`.
`,
  files: { "checklist.md": "- Check error handling\n- Check edge cases" },
});

const shorthand = skills.define(
  prompt.skill`
---
name: quick-check
description: Run a quick lint pass
---
Follow ${inline} before finishing.
`
);

const reviewing = skills
  .load()
  .add("./skills/review/*")
  .add(inline)
  .pick("review");

const isolated = skills.none().add(inline);
```

You can also pass ``prompt.skill`...` ``, inline skills, globs, or `{ manifest, files? }`
sources directly to `agent({ skills: [inline, "./skills/review/*"] })` as
shorthand for `skills.none().add(...)`.

### Discovery and precedence

- `skills.load()` scans home and workspace skill directories across supported
  harnesses: `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`,
  `~/.cursor/skills`, `~/.foundry/skills`, `~/.gemini/config/skills`,
  `~/.hermes/skills`, `~/.config/opencode/skills`, and workspace `.agents/skills`,
  `.claude/skills`, `.cursor/skills`, `.hermes/skills`, `.opencode/skills`,
  and `skills/`.
- Each skill is a direct subdirectory (or symlinked directory) containing a
  `SKILL.md`.
- **Precedence.** Workspace copies win over home copies; within each scope,
  `skills/` (or `.foundry/skills`) wins over `.claude/skills`, which wins over
  `.agents/skills`.
- `skills.none()` starts with an empty set so only explicitly added skills are
  visible.
- `.add(glob)` adds matching skill folders; `.add(skill)` adds an inline skill
  from `skills.define(...)` or a `{ manifest, files? }` object.
- `.pick(...names)` narrows the set to specific skill names. Every method
  returns a new immutable `SkillSet`.

Skill files are read as bytes: text remains text, and binary companion files
report their byte size to the agent rather than mangled bytes.

Next: [Models & usage](/marbles/core/agents/models-and-usage).
