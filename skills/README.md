# Foundry skills

Project skills for coding agents, laid out for the
[skills CLI](https://github.com/vercel-labs/skills): one folder per skill with
a `SKILL.md` at its root.

| Skill | What it does |
| --- | --- |
| [`foundry`](./foundry/SKILL.md) | Find setup guides for Marbles, portable prompts, Works, and Spyglass. |
| [`marbles`](./marbles/SKILL.md) | Author, structure, and debug TypeScript workspace automations in `.foundry/marbles/` using `@foundry.sh/marbles`. |
| [`test-discipline`](./test-discipline/SKILL.md) | Write tests as an interface-level guide using a few large real-usage suites, with clear folder layout, helpers, and harnesses. |
| [`vibe-check`](./vibe-check/SKILL.md) | Pause to state intent, progress, pending work, next steps, and assumptions before or during long work. |
| [`requirements`](./requirements/SKILL.md) | Capture and resolve natural-language requirements into `requirements.md`. |
| [`modeling`](./modeling/SKILL.md) | Build a technology-neutral domain ontology and behavioral model in `model.md`. |
| [`architecture`](./architecture/SKILL.md) | Choose technical ownership, modules, seams, and data shapes in `architecture.md` and `structures.md`. |
| [`specification`](./specification/SKILL.md) | Define caller-first public contracts and observable acceptance in `specification.md` and numbered Specs. |
| [`plan`](./plan/SKILL.md) | Turn accepted specifications and the workspace into `plan.md` and sequential Step files. |
| [`implementation`](./implementation/SKILL.md) | Implement one accepted work unit with vertical behavior slices, validation, and review handoff. |
| [`research`](./research/SKILL.md) | Answer a bounded factual or empirical question with traceable evidence in `research.md`. |
| [`prototype`](./prototype/SKILL.md) | Test a bounded uncertainty with the cheapest tangible spike and record learning in `prototype.md`. |
| [`audit`](./audit/SKILL.md) | Independent adversarial review of existing work or claimed proof across Audit, Suggest, Correct, and Re-audit passes. |
| [`visualization`](./visualization/SKILL.md) | Render established material as a self-contained HTML overview or Markdown diagram. |
| [`documentation`](./documentation/SKILL.md) | Evidence-led documentation of a bounded code slice or package (`README.md`, glossary, architecture guide). |

Install any standalone skill from GitHub into a project:

```sh
npx skills add Francois-Esquire/foundry --skill architecture
```

The CLI links the skill into the agent directories it manages (`.agents/skills`,
`.claude/skills`, and so on; `--copy` copies instead) and records it in that
project's `skills-lock.json`.

If you already have `@foundry.sh/marbles` installed, you can install the
version-matched `marbles` skill offline straight from the CLI (pass `--global`
for a user-level install):

```sh
marbles skill install
marbles skill install --global
```

This repository's own `.agents/skills` holds skills installed *from* elsewhere;
the skills published *by* this repository live here.

Every skill here is self-contained: it carries its own references and templates with
no dependency on other skills or repository files. The [Chronicles plugin](../plugins/chronicles/README.md)
composes these standalone skills with its own `core` and `charter` orchestrator skills.
