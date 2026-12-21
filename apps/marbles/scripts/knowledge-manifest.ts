export const DOCUMENTATION_SITE = "https://francois-esquire.github.io/foundry";

export interface KnowledgeFile {
  readonly file: string;
  readonly summary: string;
  readonly title: string;
}

export interface GeneratedReference extends KnowledgeFile {
  readonly exportIndex?: true;
  readonly preferred?: readonly string[];
  readonly sources: readonly string[];
}

export const SKILL_FILE: KnowledgeFile = {
  file: "SKILL.md",
  summary:
    "When to use Marbles, the authoring mental model, export rules, and the mistakes that cause load errors and replay bugs",
  title: "Marbles skill",
};

export const AUTHORED_REFERENCES: readonly KnowledgeFile[] = [
  {
    file: "references/patterns.md",
    summary:
      "Worked patterns for handoffs, approvals, sessions, sandboxes, and task loops",
    title: "Authoring patterns",
  },
];

export const GENERATED_REFERENCES: readonly GeneratedReference[] = [
  {
    exportIndex: true,
    file: "references/API.md",
    sources: ["reference/api.md"],
    summary:
      "Every authoring export with its options, plus the names each entry point exports in this version",
    title: "API reference",
  },
  {
    file: "references/primitives.md",
    preferred: ["primitives.md"],
    sources: [
      "core/workflows/index.md",
      "core/triggers/index.md",
      "core/runtime/index.md",
      "core/agents/index.md",
      "core/environments/index.md",
      "core/tasks.md",
      "core/artifacts.md",
    ],
    summary:
      "The programming model: workflows, triggers, runtime, agents, environments, tasks, and artifacts",
    title: "Primitives",
  },
  {
    file: "references/configuration.md",
    sources: ["core/configuration.md", "core/agents/providers.md"],
    summary: "Workspace configuration, pools, and provider setup",
    title: "Configuration",
  },
  {
    file: "references/operations.md",
    sources: [
      "core/runtime/durability.md",
      "core/runtime/approvals.md",
      "reference/cli.md",
    ],
    summary: "Durability, approvals, and the CLI that operates a workspace",
    title: "Operations",
  },
  {
    file: "references/troubleshooting.md",
    sources: ["reference/operations/troubleshooting.md"],
    summary: "Common load and runtime errors and how to fix them",
    title: "Troubleshooting",
  },
  {
    file: "references/recipes/software-factory.md",
    sources: [
      "use-cases/software-factory/index.md",
      "use-cases/software-factory/intake.md",
      "use-cases/software-factory/build.md",
      "use-cases/software-factory/verify.md",
      "use-cases/software-factory/deliver.md",
      "use-cases/software-factory/revise.md",
    ],
    summary:
      "Carry tasks from intake through worktrees, verification, and approved pull requests",
    title: "Recipe: Software Factory",
  },
  {
    file: "references/recipes/component-factory.md",
    sources: [
      "use-cases/design/index.md",
      "use-cases/design/wireframes.md",
      "use-cases/design/iterate.md",
      "use-cases/design/deliver.md",
      "use-cases/design/sync.md",
    ],
    summary:
      "Take a component from brief and wireframes through iterations, token sync, and handoff",
    title: "Recipe: Component Factory",
  },
  {
    file: "references/recipes/evaluation.md",
    sources: [
      "use-cases/evaluations/index.md",
      "use-cases/evaluations/compare.md",
      "use-cases/evaluations/watch.md",
    ],
    summary:
      "Compare models, harnesses, and prompts on recorded cases with preserved evidence",
    title: "Recipe: Evaluation",
  },
  {
    file: "references/recipes/skill-evolution.md",
    sources: ["use-cases/evaluations/skills.md"],
    summary:
      "Test handwritten and agent-written skills and iterate from failures",
    title: "Recipe: Skill Evolution",
  },
];
