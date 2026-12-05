import { defineConfig } from "blume";

const siteUrl = "https://francois-esquire.github.io/foundry";

export default defineConfig({
  agents: {
    agentReadability: true,
    catalog: {
      queries: {
        "api:docs": [
          "fetch a Foundry or Marbles documentation page as JSON",
          "list every page in the Foundry documentation",
        ],
        "docs:llms-txt": [
          "what is Foundry and Marbles",
          "how to write TypeScript workflows for coding agents with Marbles",
          "overview of Foundry Research projects Works and Spyglass",
        ],
        "skill:foundry": [
          "use Foundry tools and Marbles TypeScript automations",
          "configure Marbles workflows, agents, monitors, schedules, and approvals",
        ],
        "skill:marbles": [
          "author .foundry/marbles/ TypeScript workflows with @foundry.sh/marbles",
          "debug Marbles steps, monitors, observers, and approvals",
        ],
      },
    },
    contentSignals: {
      aiInput: true,
      aiTrain: true,
      search: true,
    },
    llmsTxt: {
      details:
        "Foundry builds local, open-source TypeScript infrastructure for agentic engineering. Reach for **Marbles** (`@foundry.sh/marbles`) when you want inspectable TypeScript automations in `.foundry/marbles/` combining deterministic steps, durable workflows, schedules, monitors, human approvals, and coding-agent harnesses (Claude Code, Codex, Pi, or hosted models). Install with `bun add --global @foundry.sh/marbles` and run `marbles trigger <name>`. Use **Prompts** (the portable `prompt` template tag exported from `@foundry.sh/marbles`, backed by `@foundry/prompts`) to author prompts with skill, agent, and file references that render automatically for Claude Code, Codex, Pi, or direct API models. Explore **Research** for **Works** (local Electron desktop harness for sandboxed micro-app Modules) and **Spyglass** (`@foundry.sh/spyglass`, TypeScript workspace analysis and interactive codebase maps). Standalone agent skills can also be installed from `Francois-Esquire/foundry` via `npx skills add Francois-Esquire/foundry --skill marbles`.",
      enabled: true,
    },
    skills: "../../skills",
    webmcp: true,
  },
  content: {
    include: [
      "marbles/**/*.md",
      "marbles/**/*.mdx",
      "prompts/**/*.md",
      "prompts/**/*.mdx",
      "research/**/*.md",
      "research/**/*.mdx",
    ],
    root: ".",
  },
  deployment: {
    base: "/foundry",
    site: "https://francois-esquire.github.io",
  },
  description:
    "Documentation for Foundry: Marbles local TypeScript agentic workflows, Prompts dialect tooling, and Foundry Research (Works and Spyglass).",
  github: {
    dir: "apps/documentation",
    owner: "Francois-Esquire",
    repo: "foundry",
  },
  navigation: {
    actions: [{ href: "https://foundry.sh", label: "foundry.sh" }],
    tabs: [
      { label: "Marbles", path: "/marbles" },
      { label: "Prompts", path: "/prompts" },
      {
        items: [
          {
            description:
              "Local-first prototypes and architectural explorations",
            label: "Overview",
            path: "/research",
          },
          {
            description:
              "Desktop harness for authoring and running sandboxed Modules",
            label: "Works",
            path: "/research/works",
            tag: "Research",
          },
          {
            description:
              "Workspace analysis and interactive codebase map viewer",
            label: "Spyglass",
            path: "/research/spyglass",
            tag: "Alpha",
          },
        ],
        label: "Research",
        path: "/research",
      },
    ],
  },
  redirects: [
    {
      from: "/spyglass",
      to: "/research/spyglass",
    },
    {
      from: "/spyglass/start-here",
      to: "/research/spyglass/start-here",
    },
    {
      from: "/spyglass/examples",
      to: "/research/spyglass/examples",
    },
    {
      from: "/spyglass/contributing",
      to: "/research/spyglass/contributing",
    },
    {
      from: "/spyglass/concepts/how-spyglass-reads-a-codebase",
      to: "/research/spyglass/concepts/how-spyglass-reads-a-codebase",
    },
    {
      from: "/spyglass/guides/explore-the-map",
      to: "/research/spyglass/guides/explore-the-map",
    },
    {
      from: "/spyglass/guides/history",
      to: "/research/spyglass/guides/history",
    },
    {
      from: "/spyglass/guides/scan-a-workspace",
      to: "/research/spyglass/guides/scan-a-workspace",
    },
    {
      from: "/spyglass/reference/cli",
      to: "/research/spyglass/reference/cli",
    },
    {
      from: "/spyglass/reference/configuration",
      to: "/research/spyglass/reference/configuration",
    },
    {
      from: "/spyglass/reference/library",
      to: "/research/spyglass/reference/library",
    },
    {
      from: "/spyglass/reference/output",
      to: "/research/spyglass/reference/output",
    },
    {
      from: "/marbles/use-cases/software-factory/work-log",
      to: "/marbles/use-cases/software-factory/intake",
    },
    {
      from: "/marbles/use-cases/software-factory/plan",
      to: "/marbles/use-cases/software-factory/build",
    },
    {
      from: "/marbles/use-cases/software-factory/implement",
      to: "/marbles/use-cases/software-factory/build",
    },
    {
      from: "/marbles/use-cases/software-factory/approve",
      to: "/marbles/use-cases/software-factory/deliver",
    },
    {
      from: "/marbles/use-cases/software-factory/pull-requests",
      to: "/marbles/use-cases/software-factory/revise",
    },
    {
      from: "/marbles/use-cases/software-factory/on-call",
      to: "/marbles/use-cases/release-patrol",
    },
    {
      from: "/marbles/use-cases/software-factory/maintenance",
      to: "/marbles/use-cases/release-patrol",
    },
    {
      from: "/marbles/use-cases/software-factory/automate",
      to: "/marbles/use-cases/release-patrol",
    },
    {
      from: "/marbles/use-cases/software-factory/inspector",
      to: "/marbles/use-cases/evaluations/skills",
    },
    {
      from: "/marbles/use-cases/software-factory/factory-floor",
      to: "/marbles/use-cases/software-factory",
    },
    {
      from: "/marbles/use-cases/software-factory/monitor",
      to: "/marbles/get-started/marbles-ui",
    },
    {
      from: "/marbles/use-cases/software-factory/development/intake",
      to: "/marbles/use-cases/software-factory/intake",
    },
    {
      from: "/marbles/use-cases/software-factory/development/work-log",
      to: "/marbles/use-cases/software-factory/intake",
    },
    {
      from: "/marbles/use-cases/software-factory/development/plan",
      to: "/marbles/use-cases/software-factory/build",
    },
    {
      from: "/marbles/use-cases/software-factory/development/implement",
      to: "/marbles/use-cases/software-factory/build",
    },
    {
      from: "/marbles/use-cases/software-factory/development/verify",
      to: "/marbles/use-cases/software-factory/verify",
    },
    {
      from: "/marbles/use-cases/software-factory/development/revise",
      to: "/marbles/use-cases/software-factory/revise",
    },
    {
      from: "/marbles/use-cases/software-factory/development/approve",
      to: "/marbles/use-cases/software-factory/deliver",
    },
    {
      from: "/marbles/use-cases/software-factory/development",
      to: "/marbles/use-cases/software-factory/intake",
    },
    {
      from: "/marbles/use-cases/software-factory/maintenance/pull-requests",
      to: "/marbles/use-cases/software-factory/revise",
    },
    {
      from: "/marbles/use-cases/software-factory/maintenance/on-call",
      to: "/marbles/use-cases/release-patrol",
    },
    {
      from: "/marbles/use-cases/software-factory/maintenance/signals",
      to: "/marbles/use-cases/docs-drift",
    },
    {
      from: "/marbles/use-cases/software-factory/maintenance/automate",
      to: "/marbles/use-cases/release-patrol",
    },
    {
      from: "/marbles/use-cases/software-factory/improvement/inspector",
      to: "/marbles/use-cases/evaluations/skills",
    },
    {
      from: "/marbles/use-cases/software-factory/improvement/maintainability",
      to: "/marbles/use-cases/evaluations",
    },
    {
      from: "/marbles/use-cases/software-factory/improvement/agents-and-skills",
      to: "/marbles/use-cases/evaluations/skills",
    },
    {
      from: "/marbles/use-cases/software-factory/improvement/evaluate",
      to: "/marbles/use-cases/evaluations",
    },
    {
      from: "/marbles/use-cases/software-factory/improvement/adopt",
      to: "/marbles/use-cases/evaluations/skills",
    },
    {
      from: "/marbles/use-cases/software-factory/improvement",
      to: "/marbles/use-cases/evaluations",
    },
    {
      from: "/marbles/use-cases/persistent-reviewer",
      to: "/marbles/use-cases/software-factory/revise#keep-the-reviewers-memory",
    },
    {
      from: "/marbles/use-cases/repository-caretaker",
      to: "/marbles/use-cases/docs-drift",
    },
    {
      from: "/marbles/use-cases/release-watcher",
      to: "/marbles/use-cases/release-patrol",
    },
    {
      from: "/marbles/start-here",
      to: "/marbles/get-started/quickstart",
    },
    {
      from: "/marbles/get-started/task-loop",
      to: "/marbles/get-started/outer-loop",
    },
    {
      from: "/marbles/get-started/using-marbles",
      to: "/marbles/get-started/marbles-ui",
    },
    {
      from: "/marbles/foundation",
      to: "/marbles/concepts",
    },
    {
      from: "/marbles/foundation/api",
      to: "/marbles/concepts",
    },
    {
      from: "/marbles/foundation/definitions-and-instances",
      to: "/marbles/concepts",
    },
    {
      from: "/marbles/foundation/composition",
      to: "/marbles/core/workflows",
    },
    {
      from: "/marbles/foundation/contexts",
      to: "/marbles/core/runtime",
    },
    {
      from: "/marbles/foundation/agents-and-sessions",
      to: "/marbles/core/agents",
    },
    {
      from: "/marbles/foundation/usage",
      to: "/marbles/core/agents/models-and-usage",
    },
    {
      from: "/marbles/foundation/workspaces-and-sandboxes",
      to: "/marbles/core/environments",
    },
    {
      from: "/marbles/foundation/artifacts-and-results",
      to: "/marbles/core/artifacts",
    },
    {
      from: "/marbles/foundation/durability",
      to: "/marbles/concepts/durability",
    },
    {
      from: "/marbles/foundation/triggers",
      to: "/marbles/core/triggers",
    },
    {
      from: "/marbles/foundation/execution-and-state",
      to: "/marbles/reference/operations/state",
    },
    {
      from: "/marbles/foundation/primitives",
      to: "/marbles/reference/embedding/libraries",
    },
    {
      from: "/marbles/concepts/primitives",
      to: "/marbles/reference/embedding/libraries",
    },
    {
      from: "/marbles/concepts/automation-as-code",
      to: "/marbles/concepts",
    },
    {
      from: "/marbles/concepts/composition",
      to: "/marbles/core/workflows",
    },
    {
      from: "/marbles/concepts/steps-and-workflows",
      to: "/marbles/core/workflows",
    },
    {
      from: "/marbles/concepts/agents-and-sessions",
      to: "/marbles/core/agents",
    },
    {
      from: "/marbles/concepts/usage",
      to: "/marbles/core/agents/models-and-usage",
    },
    {
      from: "/marbles/concepts/tasks-and-observability",
      to: "/marbles/core/tasks",
    },
    {
      from: "/marbles/concepts/monitoring-and-scheduling",
      to: "/marbles/core/triggers",
    },
    {
      from: "/marbles/concepts/schedules-and-monitors",
      to: "/marbles/core/triggers",
    },
    {
      from: "/marbles/concepts/workspaces-and-artifacts",
      to: "/marbles/core/environments",
    },
    {
      from: "/marbles/concepts/execution-and-state",
      to: "/marbles/reference/operations/state",
    },
    {
      from: "/marbles/guides/software-factory",
      to: "/marbles/use-cases/software-factory",
    },
    {
      from: "/marbles/reference/configuration",
      to: "/marbles/core/configuration",
    },
    {
      from: "/marbles/safety-and-limits",
      to: "/marbles/reference/operations/safety",
    },
    {
      from: "/marbles/library",
      to: "/marbles/reference/embedding",
    },
    {
      from: "/marbles/library/one-workflow-three-ways",
      to: "/marbles/reference/embedding/one-workflow-three-ways",
    },
    {
      from: "/marbles/library/host-a-workspace",
      to: "/marbles/reference/embedding/engine",
    },
    {
      from: "/marbles/roadmap",
      to: "/marbles/reference/roadmap",
    },
    {
      from: "/marbles/roadmap/deployment",
      to: "/marbles/reference/roadmap/deployment",
    },
    {
      from: "/marbles/reference/engine",
      to: "/marbles/reference/embedding/engine",
    },
    {
      from: "/marbles/reference/project",
      to: "/marbles/reference/operations/project",
    },
    {
      from: "/marbles/reference/state",
      to: "/marbles/reference/operations/state",
    },
    {
      from: "/marbles/reference/safety",
      to: "/marbles/reference/operations/safety",
    },
    {
      from: "/marbles/reference/agent-sessions",
      to: "/marbles/reference/operations/agent-sessions",
    },
    {
      from: "/marbles/reference/remote",
      to: "/marbles/reference/operations/remote",
    },
    {
      from: "/marbles/reference/troubleshooting",
      to: "/marbles/reference/operations/troubleshooting",
    },
    {
      from: "/marbles/recipes",
      to: "/marbles/use-cases",
    },
    {
      from: "/marbles/recipes/repository-caretaker",
      to: "/marbles/use-cases/docs-drift",
    },
    {
      from: "/marbles/recipes/persistent-reviewer",
      to: "/marbles/use-cases/software-factory/revise#keep-the-reviewers-memory",
    },
    {
      from: "/marbles/recipes/release-watcher",
      to: "/marbles/use-cases/release-patrol",
    },
    {
      from: "/marbles/recipes/design-sync",
      to: "/marbles/use-cases/design/sync",
    },
    {
      from: "/marbles/use-cases/design-sync",
      to: "/marbles/use-cases/design/sync",
    },
  ],
  seo: {
    organization: {
      name: "Foundry",
      sameAs: ["https://github.com/Francois-Esquire/foundry"],
      url: "https://foundry.sh",
    },
    robots: true,
    sitemap: true,
    software: {
      applicationCategory: "DeveloperApplication",
      description:
        "Local, open-source TypeScript infrastructure for agentic workflows: Marbles CLI, durable workflow runtime, Prompts dialects, and Foundry Research.",
      license: "MIT",
      name: "Foundry Marbles",
      operatingSystem: "macOS, Linux (Node.js 22.18+, Bun 1.3.14+)",
      price: 0,
      sameAs: [
        "https://www.npmjs.com/package/@foundry.sh/marbles",
        "https://github.com/Francois-Esquire/foundry",
        "https://foundry.sh",
        siteUrl,
      ],
    },
    structuredData: true,
  },
  theme: {
    accent: {
      dark: "#d4d4d8",
      light: "#3f3f46",
    },
    fonts: {
      body: "inter",
      display: "inter",
      mono: "ibm-plex-mono",
    },
    mode: "system",
    radius: "md",
  },
  title: "Foundry",
});
