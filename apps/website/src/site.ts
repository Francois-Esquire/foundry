export const site = {
  description:
    "Open-source tools and primitives for building with AI. Piece together workflows with Marbles, write portable prompts, and explore Foundry Research.",
  docs: "https://francois-esquire.github.io/foundry/",
  repository: "https://github.com/Francois-Esquire/foundry",
};

export const products = [
  {
    description:
      "Write TypeScript workflows that run commands, call coding agents, and wait for your approval.",
    name: "Marbles",
    slug: "marbles",
  },
  {
    description:
      "Build small desktop apps, edit their source, and try each version in a sandbox.",
    name: "Works",
    slug: "works",
  },
  {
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

export const libraries = [
  {
    description: "Runs workflows and records step results.",
    path: "workflows",
  },
  {
    description: "Gives agents tools and keeps their conversations.",
    path: "agents",
  },
  {
    description: "Looks up providers and local models.",
    path: "models",
  },
  {
    description: "Gives a run access to files and Git worktrees.",
    path: "workspaces",
  },
  {
    description: "Keeps versions of each output.",
    path: "artifacts",
  },
  {
    description: "Runs commands and reads and writes files.",
    path: "sandbox",
  },
];
