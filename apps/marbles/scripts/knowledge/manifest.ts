import { join, resolve } from "node:path";

export const PACKAGE_NAME = "@foundry.sh/marbles";
export const DOCUMENTATION_SITE = "https://francois-esquire.github.io/foundry";
export const SKILL_DIRECTORY = "skills/marbles";
export const INDEX_FILE = "llms.txt";

export const PACKAGE_ROOT = resolve(import.meta.dirname, "../..");
const REPO_ROOT = resolve(PACKAGE_ROOT, "../..");
export const DOCS_ROOT = join(REPO_ROOT, "apps/documentation/marbles");
export const INCLUDES_ROOT = join(REPO_ROOT, "packages/assets/examples");
export const SKILL_ROOT = join(REPO_ROOT, SKILL_DIRECTORY);

export interface KnowledgeFile {
  readonly file: string;
  readonly summary: string;
  readonly title: string;
}

export interface GeneratedReference extends KnowledgeFile {
  readonly exportIndex?: true;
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
    sources: ["primitives.md"],
    summary:
      "Every primitive by family: what it is for, when to use it, how it composes, and a minimal example",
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
    sources: ["use-cases/component-factory.md"],
    summary:
      "Build UI components that pass visual, accessibility, and design-system checks before anyone reviews them",
    title: "Recipe: Component Factory",
  },
  {
    file: "references/recipes/evaluation.md",
    sources: ["use-cases/evaluations/pipeline.md"],
    summary:
      "Know whether a model, prompt, agent, or workflow change made results better or worse",
    title: "Recipe: Evaluation Pipelines",
  },
  {
    file: "references/recipes/skill-evolution.md",
    sources: ["use-cases/skill-evolution.md"],
    summary:
      "Improve agent skills from real failures, measured and approved before agents use them",
    title: "Recipe: Skill Evolution",
  },
  {
    file: "references/recipes/codebase-stewardship.md",
    sources: ["use-cases/codebase-stewardship.md"],
    summary:
      "Watch dependency drift, dead code, and architecture decay and turn findings into tasks",
    title: "Recipe: Codebase Stewardship",
  },
  {
    file: "references/recipes/research-pipeline.md",
    sources: ["use-cases/research-pipeline.md"],
    summary:
      "Run recurring research that cites its sources and reports what changed since last time",
    title: "Recipe: Research Pipelines",
  },
  {
    file: "references/recipes/knowledge-maintenance.md",
    sources: ["use-cases/knowledge-maintenance.md"],
    summary:
      "Keep documentation, links, and team knowledge in step with the code",
    title: "Recipe: Knowledge Maintenance",
  },
];

const RECIPES = "references/recipes/";

export const INDEXED_REFERENCES: readonly KnowledgeFile[] = [
  ...GENERATED_REFERENCES.filter(({ file }) => !file.startsWith(RECIPES)),
  ...AUTHORED_REFERENCES,
];

export const INDEXED_RECIPES: readonly KnowledgeFile[] =
  GENERATED_REFERENCES.filter(({ file }) => file.startsWith(RECIPES));

export const SKILL_FILES: readonly string[] = [
  SKILL_FILE,
  ...INDEXED_REFERENCES,
  ...INDEXED_RECIPES,
].map(({ file }) => file);
