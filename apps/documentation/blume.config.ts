import { assetPath, assetsIn } from "@foundry/assets/node";
import { promptGrammar, typescriptInjection } from "@foundry/prompts/grammar";
import { defineConfig } from "blume";
import { vercel } from "blume/deploy";
import javascript from "shiki/langs/javascript.mjs";
import jsx from "shiki/langs/jsx.mjs";
import tsx from "shiki/langs/tsx.mjs";
import typescript from "shiki/langs/typescript.mjs";

const inter = {
  name: "Inter",
  variants: [
    { src: assetPath("fonts/inter/inter-variable.woff2") },
    {
      src: assetPath("fonts/inter/inter-variable-italic.woff2"),
      style: "italic" as const,
    },
  ],
};

const siteUrl = "https://docs.foundry.sh";

export default defineConfig({
  agents: {
    agentReadability: true,
    catalog: {
      queries: {
        "api:docs": [
          "fetch a Foundry or Marbles documentation page as JSON",
          "list every page in the Foundry documentation",
          "get the Foundry documentation navigation tree",
        ],
        "docs:llms-txt": [
          "what can I run locally with Marbles",
          "how to write TypeScript workflows for coding agents with Marbles",
          "overview of Foundry Research projects Works and Spyglass",
        ],
        "mcp:foundry-docs": [
          "search Foundry Marbles, Prompts, Works, and Spyglass documentation via MCP",
          "fetch a Marbles workflow guide or API reference page as Markdown",
          "list documentation pages for Foundry coding agent tools",
        ],
        "skill:architecture": [
          "choose module boundaries, runtime seams, and data shapes in architecture.md",
          "document technical ownership and structures before writing specs",
        ],
        "skill:audit": [
          "run an independent adversarial review of an implementation or plan",
          "audit claimed verification proof across audit, suggest, and re-audit passes",
        ],
        "skill:documentation": [
          "write evidence-led package documentation, glossaries, and architecture guides",
          "document a bounded code slice directly from verified source files",
        ],
        "skill:foundry": [
          "write portable prompts with skill and file references across coding agents",
          "configure Marbles workflows, agents, monitors, schedules, and approvals",
          "find setup guides for Works and Spyglass in Foundry Research",
        ],
        "skill:implementation": [
          "implement an accepted specification in vertical behavior slices",
          "validate changes and prepare a structured review handoff",
        ],
        "skill:marbles": [
          "author .foundry/marbles/ TypeScript workflows with @foundry.sh/marbles",
          "debug Marbles steps, monitors, observers, and approvals",
        ],
        "skill:modeling": [
          "build a technology-neutral domain ontology and behavioral model in model.md",
          "map entities, invariants, and state transitions before choosing implementation",
        ],
        "skill:plan": [
          "turn accepted specifications into a sequenced implementation plan and step files",
          "break a feature spec into vertical, independently verifiable work units",
        ],
        "skill:prototype": [
          "design a bounded technical spike to test an uncertainty cheaply",
          "record empirical spike findings in prototype.md",
        ],
        "skill:requirements": [
          "capture and resolve natural-language requirements into requirements.md",
          "clarify scope, constraints, and non-goals before modeling",
        ],
        "skill:research": [
          "investigate a bounded factual or empirical codebase question with citations",
          "write traceable evidence into research.md",
        ],
        "skill:specification": [
          "define caller-first public contracts and observable acceptance criteria",
          "author specification.md and numbered spec files for a feature",
        ],
        "skill:test-discipline": [
          "write interface-level Vitest suites with clear test folder layout and helpers",
          "avoid brittle mock-heavy unit tests in favor of real-usage harnesses",
        ],
        "skill:vibe-check": [
          "pause long-running agent work to verify intent, progress, and assumptions",
          "surface open risks and next steps before continuing an implementation",
        ],
        "skill:visualization": [
          "render established architecture or findings as a self-contained HTML overview",
          "generate a clear Markdown diagram from verified project artifacts",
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
        "Write workflows in `.foundry/marbles/` with `@foundry.sh/marbles`. Run one with `marbles trigger <name>` or use the local daemon for schedules and file monitors. Marbles exports the `prompt` tag for skill, file, and agent references across providers. In Foundry Research, Works runs sandboxed desktop Modules from a checkout. `@foundry.sh/spyglass` scans TypeScript workspaces and opens a local map. Install the Marbles authoring skill with `npx skills add Francois-Esquire/foundry --skill marbles`.",
      enabled: true,
    },
    mcp: {
      enabled: true,
      instructions:
        "Search and read the Foundry documentation covering Marbles (local TypeScript workflows for coding agents), portable Prompts, and Foundry Research (Works and Spyglass).",
      name: "Foundry Docs",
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
  deployment: vercel({ site: siteUrl }),
  description:
    "Local TypeScript workflows with Marbles, portable prompts across coding agents, and Works and Spyglass in Foundry Research.",
  github: {
    dir: "apps/documentation",
    owner: "Francois-Esquire",
    repo: "foundry",
  },
  integrations: [
    {
      hooks: {
        "astro:config:setup": ({ updateConfig }) => {
          updateConfig({
            markdown: {
              shikiConfig: {
                // Shiki needs the host grammars when it registers an injection.
                langs: [
                  ...typescript,
                  ...tsx,
                  ...javascript,
                  ...jsx,
                  promptGrammar,
                  typescriptInjection,
                ],
              },
            },
          });
        },
        "astro:server:setup": async ({ server, logger }) => {
          const { prepareAssets, sources } = await import(
            "./scripts/prepare-brand"
          );
          server.watcher.add(sources);
          server.watcher.on("change", (file) => {
            if (sources.includes(file)) {
              prepareAssets(file).catch((error) => logger.error(String(error)));
            }
          });
        },
      },
      name: "foundry:shared-docs",
    },
  ],
  lastModified: "frontmatter",
  logo: "/foundry.svg",
  navigation: {
    actions: [{ href: "https://foundry.sh", label: "foundry.sh" }],
    tabs: [
      { label: "Marbles", path: "/marbles" },
      { label: "Prompts", path: "/prompts" },
      {
        items: [
          {
            description: "Run Works from source or install Spyglass from npm",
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
            tag: "npm",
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
      to: "/research/spyglass/try-it-out",
    },
    {
      from: "/research/spyglass/examples",
      to: "/research/spyglass/try-it-out",
    },
    {
      from: "/spyglass/contributing",
      to: "/research/spyglass/contributing",
    },
    {
      from: "/spyglass/concepts/how-spyglass-reads-a-codebase",
      to: "/research/spyglass/how-it-works",
    },
    {
      from: "/research/spyglass/concepts/how-spyglass-reads-a-codebase",
      to: "/research/spyglass/how-it-works",
    },
    {
      from: "/spyglass/guides/explore-the-map",
      to: "/research/spyglass/guides/explore-the-map",
    },
    {
      from: "/spyglass/guides/history",
      to: "/research/spyglass/guides/scan-a-workspace",
    },
    {
      from: "/research/spyglass/guides/history",
      to: "/research/spyglass/guides/scan-a-workspace",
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
    jsonLd: {
      author: { "@id": "https://foundry.sh/#organization" },
      organizationId: "https://foundry.sh/#organization",
    },
    og: {
      logo: "/og-logo.svg",
      palette: {
        accent: "#203e58",
        background: "#f4f1ea",
        border: "#d8d1c2",
        foreground: "#1c1a17",
        muted: "#544f48",
      },
      site: "docs.foundry.sh",
      titles: {
        "/": "Foundry Documentation",
      },
    },
    organization: {
      logo: "https://foundry.sh/foundry.png",
      name: "Foundry",
      sameAs: [
        "https://github.com/Francois-Esquire/foundry",
        "https://docs.foundry.sh",
      ],
      url: "https://foundry.sh",
    },
    robots: true,
    sitemap: true,
    software: {
      applicationCategory: "DeveloperApplication",
      description:
        "Marbles runs TypeScript workflows locally. Combine shell commands with coding agents, schedule runs, and pause a step for human approval.",
      license: "MIT",
      name: "Foundry Marbles",
      operatingSystem: "macOS, Linux",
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
      body: inter,
      display: inter,
      mono: {
        name: "IBM Plex Mono",
        variants: Object.values(assetsIn("fonts/ibm-plex"))
          .filter((file) => file.endsWith(".woff2"))
          .map((file) => ({ src: assetPath(file) })),
      },
    },
    mode: "system",
    radius: "md",
  },
  title: "Foundry",
});
