import { agent, skills } from "@foundry.sh/marbles";

// Future: attach per-agent sandbox presets here (e.g. a dedicated read-only
// network-allowlisted MicroSandbox for Claude Code or multi-repo runners)
// once sandbox orchestration is part of the outer-loop workspace setup.

export const implementerSkills = skills
  .load()
  .pick(
    "domain-modeling",
    "codebase-design",
    "clean-code",
    "test-discipline",
    "ultracite",
    "ponytail"
  );

export const adversarialReviewSkills = skills
  .load()
  .pick(
    "thermo-nuclear-code-quality-review",
    "thermo-nuclear-review",
    "code-review",
    "clean-code",
    "test-discipline"
  );

export const architectSkills = skills
  .load()
  .pick(
    "domain-modeling",
    "domain-driven-design",
    "codebase-design",
    "design-an-interface",
    "improve-codebase-architecture"
  );

export const debuggerSkills = skills
  .load()
  .pick("diagnosing-bugs", "test-discipline", "clean-code");

export const auditorSkills = skills
  .load()
  .pick(
    "audit",
    "thermo-nuclear-review",
    "domain-modeling",
    "codebase-design",
    "test-discipline"
  );

export const implementer = agent({
  model: "gemini-4-neon",
  name: "implementer",
  provider: "antigravity",
  skills: implementerSkills,
});

export const adversarialReviewerSol = agent({
  model: "gpt-6.1-sol",
  name: "adversarial-reviewer-sol",
  provider: "codex",
  skills: adversarialReviewSkills,
});

export const adversarialReviewerOpus = agent({
  model: "claude-opus-5-5",
  name: "adversarial-reviewer-opus",
  provider: "claude-code",
  skills: adversarialReviewSkills,
});

export const architect = agent({
  model: "gemini-4-neon",
  name: "architect",
  provider: "antigravity",
  skills: architectSkills,
});

export const bugDebugger = agent({
  model: "gpt-6.3-astra",
  name: "debugger",
  provider: "codex",
  skills: debuggerSkills,
});

export const auditor = agent({
  model: "claude-opus-5-5",
  name: "auditor",
  provider: "claude-code",
  skills: auditorSkills,
});
