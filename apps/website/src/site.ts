export const site = {
  description:
    "Open-source, local-first TypeScript tools for AI coding agents. Build durable workflows with Marbles, write portable prompts, and explore Research.",
  docs: "https://docs.foundry.sh/",
  repository: "https://github.com/Francois-Esquire/foundry",
};

export interface FaqItem {
  readonly answer: string;
  readonly question: string;
}

export const faqs: readonly FaqItem[] = [
  {
    answer:
      "Foundry is an MIT-licensed, local-first TypeScript toolkit for working with AI coding agents like Claude Code, Codex, Pi, and OpenCode. It is built as small, composable tools: Marbles for durable workflows, Prompts for portable cross-harness prompts, plus Works and Spyglass in Foundry Research.",
    question: "What is Foundry?",
  },
  {
    answer:
      "Yes. Foundry is open source under the MIT license on GitHub. You can install Marbles, Prompts, and Spyglass for free and run them locally with your own model providers or coding agent subscriptions.",
    question: "Is Foundry free and open source?",
  },
  {
    answer:
      "No. Marbles, Prompts, and Spyglass run locally on your machine and keep run history on disk in local SQLite. Your code is only sent to the model providers or coding harnesses you configure.",
    question: "Does Foundry send my code to a cloud service?",
  },
  {
    answer:
      "Marbles workflows are plain TypeScript files in .foundry/marbles/, backed by local SQLite durability instead of a hosted control plane. They combine deterministic shell commands with any coding harness — Claude Code, Codex, Pi, OpenCode, and more — so plain code runs the checks and the agent handles judgment, without vendor lock-in.",
    question: "How does Marbles compare to LangGraph, Temporal, or agent SDKs?",
  },
];

export const worksArt = {
  height: 640,
  src: "/art/sandbox.svg",
  width: 960,
} as const;

export const spyglassArt = {
  height: 640,
  src: "/art/spyglass.svg",
  width: 960,
} as const;

export const products = [
  {
    art: { height: 640, src: "/art/marbles.svg", width: 960 },
    description:
      "Write TypeScript workflows that run commands, call coding agents, and wait for your approval.",
    name: "Marbles",
    slug: "marbles",
  },
  {
    art: { height: 460, src: "/art/telephone.svg", width: 640 },
    description:
      "Write a portable prompt in TypeScript and use it across coding harnesses.",
    name: "Prompts",
    slug: "prompts",
  },
  {
    art: worksArt,
    description:
      "Build small desktop apps, edit their source, and try each version in a sandbox.",
    name: "Works",
    slug: "works",
  },
  {
    art: spyglassArt,
    description:
      "Explore a map of your codebase. Pick a file to see what it imports and what depends on it.",
    name: "Spyglass",
    slug: "spyglass",
  },
] as const;

export const navigation = [
  { href: "/marbles/", label: "Marbles" },
  { href: "/prompts/", label: "Prompts" },
  { href: "/field-notes/", label: "Field Notes" },
  { href: "/research/", label: "Research" },
] as const;

interface LibraryNote {
  description: string;
  guide?: string;
  path: string;
  title: string;
}

export const libraryNotes: LibraryNote[] = [
  {
    description:
      "Before you push, lint and tests can run alongside an agent reading your diff. A workflow runs steps in order or in parallel and keeps their typed results together.",
    guide: "core/workflows/composition",
    path: "workflows",
    title: "Put the steps in order.",
  },
  {
    description:
      "A nightly check is due at two. The scheduler works out when it should run next and what to do if the last check is still going.",
    guide: "core/triggers/schedules",
    path: "scheduling",
    title: "Keep an eye on the clock.",
  },
  {
    description:
      "Five reviews are ready and you have room for two. The queue holds the other three. A run waiting for approval gives up its spot until you answer.",
    guide: "core/configuration",
    path: "queue",
    title: "Give each run a turn.",
  },
  {
    description:
      "A review turns up a missing test. Make it a task that depends on the fix. The backlog shows when the task is ready to start.",
    guide: "core/tasks",
    path: "tasks",
    title: "Remember what’s left.",
  },
  {
    description:
      "Ask for a review, then ask why a particular line worries the reviewer. An agent session keeps the conversation together and gives the harness its tools and skills.",
    guide: "core/agents/sessions",
    path: "agents",
    title: "Ask a follow-up.",
  },
  {
    description:
      "Write a review request once. Prompts recognizes the skill, file, and agent names in the message and writes them in the dialect of the harness that will read it.",
    guide: "core/agents/prompts-and-skills",
    path: "prompts",
    title: "Speak their language.",
  },
  {
    description:
      "Which models can this reviewer use? The catalog brings together model names, capabilities, and prices from your configured providers.",
    guide: "core/agents/models-and-usage",
    path: "models",
    title: "Choose a model.",
  },
  {
    description:
      "Check how much of a provider’s weekly allowance remains before handing it a long review. Your workflow can use that reading to choose another account or harness.",
    guide: "core/agents/models-and-usage",
    path: "usage",
    title: "Check what’s left.",
  },
  {
    description:
      "A reviewer can have permission to read a file without permission to change it. Authorization checks each request against the permissions granted to the caller.",
    guide: "concepts/security",
    path: "authorization",
    title: "Decide who can do what.",
  },
  {
    description:
      "Give an agent a copy of your checkout to try a fix. A sandbox lets it run commands and edit the copy while you inspect the changes before bringing them back.",
    guide: "core/environments/sandboxes",
    path: "sandbox",
    title: "Try the fix in isolation.",
  },
  {
    description:
      "The first review produces a report. A second pass revises it. Keep both versions under one name so you can go back to the original.",
    guide: "core/artifacts",
    path: "artifacts",
    title: "Keep both drafts.",
  },
  {
    description:
      "Point a workflow at your project or give it a fresh Git worktree. The workspace tells each step where to read and write files.",
    guide: "core/environments/workspaces",
    path: "workspaces",
    title: "Find the right checkout.",
  },
  {
    description:
      "Several packages need to match file paths, generate IDs, and stop work on request. They share those small utilities here.",
    path: "lib",
    title: "Share the everyday tools.",
  },
  {
    description:
      "What counts as a model, a skill, or a reference to a file? Core defines the TypeScript types that let the other libraries agree on an answer.",
    path: "core",
    title: "Agree on the shape of things.",
  },
  {
    description:
      "Works uses Modules to run each app in its own sandbox. You can grant and revoke permission to start workflows or contact approved network destinations.",
    path: "modules",
    title: "Modules",
  },
];

export const libraries = [
  "workflows",
  "agents",
  "models",
  "workspaces",
  "artifacts",
  "sandbox",
].flatMap((path) => libraryNotes.filter((note) => note.path === path));
